// QuizForge — хранилище: PostgreSQL (на Render) или файловый fallback (локальная разработка).
// Единый интерфейс: init, saveQuiz, getQuiz, saveAnswer, getAnswers, deleteAnswers, saveFeedback, getRecentFeedback.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function newId() {
  // Короткий читаемый id для URL
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(10);
  let s = '';
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return s;
}

class FileStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'quizforge-data.json');
    this.data = { quizzes: {}, answers: {}, feedback: [] };
    this._timer = null;
  }

  async init() {
    fs.mkdirSync(this.dir, { recursive: true });
    try {
      const raw = fs.readFileSync(this.file, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.data = { quizzes: parsed.quizzes || {}, answers: parsed.answers || {}, feedback: parsed.feedback || [] };
      }
    } catch {
      // файла нет — начинаем с пустого хранилища
    }
  }

  _save() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      try {
        fs.writeFileSync(this.file, JSON.stringify(this.data));
      } catch (e) {
        console.error('FileStore save failed:', e.message);
      }
    }, 150);
  }

  async saveQuiz(quiz) {
    this.data.quizzes[quiz.id] = quiz;
    this._save();
  }

  async getQuiz(id) {
    return this.data.quizzes[id] || null;
  }

  async saveAnswer(quizId, participantIdx, questionIdx, answer, graded) {
    const bucket = this.data.answers[quizId] = this.data.answers[quizId] || {};
    const perQ = bucket[participantIdx] = bucket[participantIdx] || {};
    perQ[questionIdx] = { answer, graded: graded !== undefined ? graded : (perQ[questionIdx] ? perQ[questionIdx].graded : null), updated_at: new Date().toISOString() };
    this._save();
  }

  async getAnswers(quizId) {
    const bucket = this.data.answers[quizId] || {};
    const rows = [];
    for (const [p, perQ] of Object.entries(bucket)) {
      for (const [q, row] of Object.entries(perQ)) {
        rows.push({ participantIdx: Number(p), questionIdx: Number(q), answer: row.answer, graded: row.graded || null, updated_at: row.updated_at });
      }
    }
    return rows;
  }

  async deleteAnswers(quizId) {
    delete this.data.answers[quizId];
    this._save();
  }

  async saveFeedback(entry) {
    this.data.feedback.unshift(entry);
    if (this.data.feedback.length > 500) this.data.feedback.length = 500;
    this._save();
  }

  async getRecentFeedback(limit = 10) {
    return this.data.feedback.slice(0, limit);
  }
}

// SQLite через встроенный node:sqlite (DATABASE_URL=file:...) — без внешних зависимостей.
class SqliteStore {
  constructor(fileUrl) {
    const p = String(fileUrl).replace(/^file:\/\//i, '').replace(/^file:/i, '');
    this.path = p && p !== '/' ? p : '/tmp/quizforge.db';
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    this.db = new DatabaseSync(this.path);
  }

  async init() {
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS quizzes (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS answers (
        quiz_id TEXT NOT NULL,
        participant_idx INTEGER NOT NULL,
        question_idx INTEGER NOT NULL,
        answer TEXT NOT NULL,
        graded TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (quiz_id, participant_idx, question_idx)
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        quiz_id TEXT NOT NULL,
        rating INTEGER NOT NULL,
        comment TEXT,
        aspects TEXT,
        meta TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }

  async saveQuiz(quiz) {
    this.db.prepare('INSERT INTO quizzes (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
      .run(quiz.id, JSON.stringify(quiz));
  }

  async getQuiz(id) {
    const row = this.db.prepare('SELECT data FROM quizzes WHERE id = ?').get(id);
    return row ? JSON.parse(row.data) : null;
  }

  async saveAnswer(quizId, participantIdx, questionIdx, answer, graded) {
    this.db.prepare(`
      INSERT INTO answers (quiz_id, participant_idx, question_idx, answer, graded)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(quiz_id, participant_idx, question_idx)
      DO UPDATE SET answer = excluded.answer, graded = excluded.graded, updated_at = datetime('now')
    `).run(quizId, participantIdx, questionIdx, JSON.stringify(answer), graded ? JSON.stringify(graded) : null);
  }

  async getAnswers(quizId) {
    const rows = this.db.prepare('SELECT participant_idx, question_idx, answer, graded, updated_at FROM answers WHERE quiz_id = ? ORDER BY participant_idx, question_idx').all(quizId);
    return rows.map((r) => ({
      participantIdx: r.participant_idx,
      questionIdx: r.question_idx,
      answer: JSON.parse(r.answer),
      graded: r.graded ? JSON.parse(r.graded) : null,
      updated_at: r.updated_at,
    }));
  }

  async deleteAnswers(quizId) {
    this.db.prepare('DELETE FROM answers WHERE quiz_id = ?').run(quizId);
  }

  async saveFeedback(entry) {
    this.db.prepare(
      'INSERT INTO feedback (quiz_id, rating, comment, aspects, meta) VALUES (?, ?, ?, ?, ?)',
    ).run(
      entry.quizId,
      entry.rating,
      entry.comment || '',
      JSON.stringify(entry.aspects || []),
      JSON.stringify(entry.meta || {}),
    );
  }

  async getRecentFeedback(limit = 10) {
    const rows = this.db.prepare('SELECT quiz_id, rating, comment, aspects, meta, created_at FROM feedback ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map((r) => ({
      quizId: r.quiz_id,
      rating: r.rating,
      comment: r.comment || '',
      aspects: r.aspects ? JSON.parse(r.aspects) : [],
      meta: r.meta ? JSON.parse(r.meta) : {},
      createdAt: r.created_at,
    }));
  }
}

class PgStore {
  constructor(connectionString) {
    const { Pool } = require('pg');
    const needsSsl = !/localhost|127\.0\.0\.1/.test(connectionString);
    this.pool = new Pool({
      connectionString,
      max: 5,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    });
  }

  async init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS quizzes (
        id TEXT PRIMARY KEY,
        data JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS answers (
        quiz_id TEXT NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
        participant_idx INT NOT NULL,
        question_idx INT NOT NULL,
        answer JSONB NOT NULL,
        graded JSONB,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (quiz_id, participant_idx, question_idx)
      );
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS feedback (
        id SERIAL PRIMARY KEY,
        quiz_id TEXT NOT NULL,
        rating INT NOT NULL,
        comment TEXT,
        aspects JSONB,
        meta JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
  }

  async saveQuiz(quiz) {
    await this.pool.query(
      `INSERT INTO quizzes (id, data) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
      [quiz.id, JSON.stringify(quiz)],
    );
  }

  async getQuiz(id) {
    const { rows } = await this.pool.query('SELECT data FROM quizzes WHERE id = $1', [id]);
    return rows.length ? rows[0].data : null;
  }

  async saveAnswer(quizId, participantIdx, questionIdx, answer, graded) {
    await this.pool.query(
      `INSERT INTO answers (quiz_id, participant_idx, question_idx, answer, graded)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (quiz_id, participant_idx, question_idx)
       DO UPDATE SET answer = EXCLUDED.answer,
                     graded = EXCLUDED.graded,
                     updated_at = now()`,
      [quizId, participantIdx, questionIdx, JSON.stringify(answer), graded ? JSON.stringify(graded) : null],
    );
  }

  async getAnswers(quizId) {
    const { rows } = await this.pool.query(
      'SELECT participant_idx, question_idx, answer, graded, updated_at FROM answers WHERE quiz_id = $1 ORDER BY participant_idx, question_idx',
      [quizId],
    );
    return rows.map((r) => ({
      participantIdx: r.participant_idx,
      questionIdx: r.question_idx,
      answer: r.answer,
      graded: r.graded || null,
      updated_at: r.updated_at,
    }));
  }

  async deleteAnswers(quizId) {
    await this.pool.query('DELETE FROM answers WHERE quiz_id = $1', [quizId]);
  }

  async saveFeedback(entry) {
    await this.pool.query(
      `INSERT INTO feedback (quiz_id, rating, comment, aspects, meta)
       VALUES ($1, $2, $3, $4, $5)`,
      [entry.quizId, entry.rating, entry.comment || '', JSON.stringify(entry.aspects || []), JSON.stringify(entry.meta || {})],
    );
  }

  async getRecentFeedback(limit = 10) {
    const { rows } = await this.pool.query(
      'SELECT quiz_id, rating, comment, aspects, meta, created_at FROM feedback ORDER BY created_at DESC, id DESC LIMIT $1',
      [limit],
    );
    return rows.map((r) => ({
      quizId: r.quiz_id,
      rating: r.rating,
      comment: r.comment || '',
      aspects: r.aspects || [],
      meta: r.meta || {},
      createdAt: r.created_at,
    }));
  }
}

async function initStore() {
  const url = process.env.DATABASE_URL;
  if (url && /^postgres(ql)?:\/\//i.test(url)) {
    const store = new PgStore(url);
    await store.init();
    console.log('Storage: PostgreSQL');
    return store;
  }
  if (url && /^file:/i.test(url)) {
    const store = new SqliteStore(url);
    await store.init();
    console.log(`Storage: SQLite (${store.path})`);
    return store;
  }
  const store = new FileStore(path.join(__dirname, '..', 'data'));
  await store.init();
  console.log('Storage: локальный файл (DATABASE_URL не задан)');
  return store;
}

module.exports = { initStore, newId };
