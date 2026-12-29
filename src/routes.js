// QuizForge — HTTP API. Правильные ответы никогда не покидают сервер до момента раскрытия.

const express = require('express');
const ai = require('./ai');
const { normalizeQuiz, validateGenerateInput, validateFeedbackInput, ValidationError, FEEDBACK_ASPECTS } = require('./validate');
const { newId } = require('./db');

function mapAiError(res, err, context) {
  const msg = String(err && err.message || '');
  console.error(`AI error [${context}]:`, msg);
  if (err && err.code === 'AI_NOT_CONFIGURED') {
    return res.status(503).json({ ok: false, error: 'Сервис ИИ не настроен на сервере. Сообщите администратору.' });
  }
  if (msg === 'AI_TIMEOUT') {
    return res.status(504).json({ ok: false, error: 'ИИ отвечает слишком долго. Попробуйте ещё раз — обычно со второй попытки быстрее.' });
  }
  if (msg.startsWith('AI_HTTP_429')) {
    return res.status(429).json({ ok: false, error: 'ИИ сейчас перегружен запросами. Подождите минуту и попробуйте снова.' });
  }
  if (msg.startsWith('AI_HTTP_401') || msg.startsWith('AI_HTTP_403')) {
    return res.status(502).json({ ok: false, error: 'Сервер ИИ отклонил запрос (проблема с ключом). Сообщите администратору.' });
  }
  if (msg === 'AI_NO_JSON' || msg.includes('JSON')) {
    return res.status(502).json({ ok: false, error: 'ИИ вернул некорректный формат. Попробуйте сгенерировать квиз ещё раз.' });
  }
  return res.status(502).json({ ok: false, error: 'Сервис ИИ временно недоступен. Попробуйте ещё раз через минуту.' });
}

// ---------- Помощники ----------

function publicQuiz(quiz) {
  return {
    id: quiz.id,
    createdAt: quiz.createdAt,
    title: quiz.title,
    mode: quiz.mode,
    choiceCount: quiz.choiceCount,
    numQuestions: quiz.questions.length,
    participants: quiz.participants,
    difficulty: quiz.difficulty || 'medium',
    plausibility: quiz.plausibility || null,
    theme: quiz.theme,
    questions: quiz.questions, // без correctIndex/answer — ключи только в answerKey
    feedback: quiz.feedback || null, // отзыв, если уже оставлен
  };
}

function sameAnswer(a, b) {
  return JSON.stringify(a || {}) === JSON.stringify(b || {});
}

async function ensureGradedForQuestion(store, quiz, qIdx, rows) {
  if (quiz.mode !== 'open') return;
  const need = rows.filter((r) => r.questionIdx === qIdx && r.answer && !r.answer.skip && !r.graded);
  if (!need.length) return;

  const aiResults = await ai.gradeOpenAnswers(
    quiz.questions[qIdx].question,
    quiz.answerKey[qIdx].answer,
    quiz.answerKey[qIdx].keywords || [],
    need.map((r, i) => ({ i, name: quiz.participants[r.participantIdx] || 'Участник', answer: r.answer.text || '' })),
  );

  const byIndex = new Map();
  for (const item of aiResults) {
    const idx = Math.round(Number(item && item.i));
    if (Number.isInteger(idx) && idx >= 0 && idx < need.length && !byIndex.has(idx)) byIndex.set(idx, item);
  }
  for (let i = 0; i < need.length; i++) {
    const row = need[i];
    const item = byIndex.get(i);
    const graded = {
      correct: Boolean(item && item.correct),
      points: item && item.correct ? 1 : 0,
      comment: item && typeof item.comment === 'string' ? item.comment.slice(0, 140) : '',
    };
    row.graded = graded;
    await store.saveAnswer(quiz.id, row.participantIdx, qIdx, row.answer, graded);
  }
}

function mcGrade(quiz, qIdx, answer) {
  if (!answer || answer.skip) return null; // без ответа
  const correct = answer.choice === quiz.answerKey[qIdx].correctIndex;
  return { correct, points: correct ? 1 : 0, comment: '' };
}

function answerDisplay(quiz, qIdx, answer) {
  if (!answer || answer.skip) return '— без ответа';
  if (quiz.mode === 'choice') {
    const c = Number(answer.choice);
    return quiz.questions[qIdx].options[c] !== undefined ? quiz.questions[qIdx].options[c] : '—';
  }
  return String(answer.text || '');
}

// ---------- Роуты ----------

function routes(store) {
  const r = express.Router();

  // Простой лимитер генераций: 12 запросов в час с одного IP
  const genHits = new Map();
  function allowGenerate(ip) {
    const now = Date.now();
    const arr = (genHits.get(ip) || []).filter((t) => now - t < 3600000);
    if (arr.length >= 12) return false;
    arr.push(now);
    genHits.set(ip, arr);
    if (genHits.size > 5000) genHits.clear();
    return true;
  }

  // --- Создание квиза (генерация ИИ) ---
  r.post('/generate', async (req, res) => {
    if (!allowGenerate(req.ip || 'unknown')) {
      return res.status(429).json({ ok: false, error: 'Слишком много квизов с этого адреса. Подождите около часа или попробуйте позже.' });
    }
    const { errors, params } = validateGenerateInput(req.body || {});
    if (errors.length) return res.status(400).json({ ok: false, error: errors[0] });

    try {
      // «Обучение» ИИ: последние отзывы игроков попадают в промпт генерации
      let recentFeedback = [];
      try {
        recentFeedback = await store.getRecentFeedback(10);
      } catch (e) {
        console.error('feedback fetch failed (skip learning):', e.message);
      }
      const raw = await ai.generateQuiz({ ...params, feedback: recentFeedback });
      const norm = normalizeQuiz(raw, params);
      const quiz = {
        id: newId(),
        createdAt: new Date().toISOString(),
        instructions: params.instructions,
        participants: params.participants,
        title: norm.title,
        mode: norm.mode,
        choiceCount: params.openEnded ? null : (params.choiceCount || null),
        difficulty: params.difficulty,
        plausibility: params.openEnded ? null : params.plausibility,
        theme: norm.theme,
        questions: norm.questions,
        answerKey: norm.answerKey,
      };
      await store.saveQuiz(quiz);
      res.status(201).json({ ok: true, quiz: publicQuiz(quiz), answers: [] });
    } catch (err) {
      if (err instanceof ValidationError) {
        return res.status(502).json({ ok: false, error: `${err.message}. Попробуйте сгенерировать ещё раз.` });
      }
      mapAiError(res, err, 'generate');
    }
  });

  // --- Получение квиза (публичные данные + сохранённые ответы для возобновления) ---
  r.get('/quiz/:id', async (req, res) => {
    try {
      const quiz = await store.getQuiz(req.params.id);
      if (!quiz) return res.status(404).json({ ok: false, error: 'Квиз не найден. Возможно, он был удалён.' });
      const rows = await store.getAnswers(quiz.id);
      res.json({
        ok: true,
        quiz: publicQuiz(quiz),
        answers: rows.map((row) => ({
          participantIdx: row.participantIdx,
          questionIdx: row.questionIdx,
          ...(row.answer || {}),
          graded: row.graded ? { correct: row.graded.correct, points: row.graded.points, comment: row.graded.comment || '' } : null,
        })),
      });
    } catch (err) {
      console.error('get quiz failed:', err.message);
      res.status(500).json({ ok: false, error: 'Не удалось загрузить квиз' });
    }
  });

  // --- Сохранение ответа участника ---
  r.post('/quiz/:id/answer', async (req, res) => {
    try {
      const quiz = await store.getQuiz(req.params.id);
      if (!quiz) return res.status(404).json({ ok: false, error: 'Квиз не найден' });

      const b = req.body || {};
      const pIdx = Math.round(Number(b.participantIdx));
      const qIdx = Math.round(Number(b.questionIdx));
      if (!Number.isInteger(pIdx) || pIdx < 0 || pIdx >= quiz.participants.length) {
        return res.status(400).json({ ok: false, error: 'Некорректный участник' });
      }
      if (!Number.isInteger(qIdx) || qIdx < 0 || qIdx >= quiz.questions.length) {
        return res.status(400).json({ ok: false, error: 'Некорректный номер вопроса' });
      }

      let answer = null;
      if (b.skip === true) {
        answer = { skip: true };
      } else if (quiz.mode === 'choice') {
        const choice = Math.round(Number(b.choice));
        if (!Number.isInteger(choice) || choice < 0 || choice >= quiz.questions[qIdx].options.length) {
          return res.status(400).json({ ok: false, error: 'Некорректный вариант ответа' });
        }
        answer = { choice };
      } else {
        const text = typeof b.text === 'string' ? b.text.trim().slice(0, 300) : '';
        if (!text) return res.status(400).json({ ok: false, error: 'Введите ответ' });
        answer = { text };
      }

      // Если ответ меняют после проверки — сбрасываем оценку, чтобы переоценить честно
      const existing = (await store.getAnswers(quiz.id))
        .find((row) => row.participantIdx === pIdx && row.questionIdx === qIdx);
      const keepGraded = existing && existing.graded && sameAnswer(existing.answer, answer) ? existing.graded : null;

      await store.saveAnswer(quiz.id, pIdx, qIdx, answer, keepGraded);
      const rows = await store.getAnswers(quiz.id);
      const submitted = rows.filter((row) => row.questionIdx === qIdx).length;
      res.json({ ok: true, submitted, total: quiz.participants.length });
    } catch (err) {
      console.error('save answer failed:', err.message);
      res.status(500).json({ ok: false, error: 'Не удалось сохранить ответ. Попробуйте ещё раз.' });
    }
  });

  // --- Раскрытие правильного ответа (только когда ответили все) ---
  r.get('/quiz/:id/reveal/:qIdx', async (req, res) => {
    try {
      const quiz = await store.getQuiz(req.params.id);
      if (!quiz) return res.status(404).json({ ok: false, error: 'Квиз не найден' });
      const qIdx = Math.round(Number(req.params.qIdx));
      if (!Number.isInteger(qIdx) || qIdx < 0 || qIdx >= quiz.questions.length) {
        return res.status(400).json({ ok: false, error: 'Некорректный номер вопроса' });
      }

      const rows = await store.getAnswers(quiz.id);
      const submitted = new Set(rows.filter((row) => row.questionIdx === qIdx).map((row) => row.participantIdx));
      const waiting = quiz.participants.filter((_, idx) => !submitted.has(idx));
      if (waiting.length) {
        return res.status(409).json({ ok: false, waiting, error: `Ещё не ответили: ${waiting.join(', ')}` });
      }

      await ensureGradedForQuestion(store, quiz, qIdx, rows);

      const key = quiz.answerKey[qIdx];
      const results = quiz.participants.map((name, pIdx) => {
        const row = rows.find((x) => x.participantIdx === pIdx && x.questionIdx === qIdx);
        const answer = row ? row.answer : null;
        if (quiz.mode === 'choice') {
          const graded = mcGrade(quiz, qIdx, answer);
          return {
            participantIdx: pIdx,
            name,
            answerText: answerDisplay(quiz, qIdx, answer),
            unanswered: graded === null,
            correct: graded ? graded.correct : false,
            points: graded ? graded.points : 0,
            comment: key.explanation || '',
          };
        }
        const graded = answer && !answer.skip ? (row.graded || { correct: false, points: 0, comment: '' }) : null;
        return {
          participantIdx: pIdx,
          name,
          answerText: answerDisplay(quiz, qIdx, answer),
          unanswered: !answer || answer.skip,
          correct: graded ? graded.correct : false,
          points: graded ? graded.points : 0,
          comment: graded ? (graded.comment || '') : (key.explanation || ''),
        };
      });

      res.json({
        ok: true,
        mode: quiz.mode,
        correctIndex: quiz.mode === 'choice' ? key.correctIndex : null,
        correctText: quiz.mode === 'choice' ? quiz.questions[qIdx].options[key.correctIndex] : key.answer,
        explanation: key.explanation || '',
        results,
      });
    } catch (err) {
      if (String(err && err.message).startsWith('AI_')) return mapAiError(res, err, 'reveal');
      console.error('reveal failed:', err.message);
      res.status(500).json({ ok: false, error: 'Не удалось получить правильный ответ' });
    }
  });

  // --- Итоги ---
  r.get('/quiz/:id/results', async (req, res) => {
    try {
      const quiz = await store.getQuiz(req.params.id);
      if (!quiz) return res.status(404).json({ ok: false, error: 'Квиз не найден' });
      const rows = await store.getAnswers(quiz.id);
      const totalQ = quiz.questions.length;

      // проверяем открытые ответы по мере необходимости
      for (let qIdx = 0; qIdx < totalQ; qIdx++) {
        await ensureGradedForQuestion(store, quiz, qIdx, rows);
      }

      const stats = quiz.participants.map((name, pIdx) => ({ participantIdx: pIdx, name, score: 0, correct: 0, wrong: 0, unanswered: 0 }));
      const breakdown = [];
      for (let qIdx = 0; qIdx < totalQ; qIdx++) {
        const key = quiz.answerKey[qIdx];
        const per = [];
        for (const s of stats) {
          const row = rows.find((x) => x.participantIdx === s.participantIdx && x.questionIdx === qIdx);
          const answer = row ? row.answer : null;
          const graded = quiz.mode === 'choice'
            ? mcGrade(quiz, qIdx, answer)
            : (answer && !answer.skip ? (row && row.graded ? row.graded : { correct: false, points: 0, comment: '' }) : null);
          if (!graded) s.unanswered += 1;
          else if (graded.correct) s.correct += 1;
          else s.wrong += 1;
          s.score += graded ? graded.points : 0;
          per.push({
            participantIdx: s.participantIdx,
            name: s.name,
            answerText: answerDisplay(quiz, qIdx, answer),
            unanswered: !graded,
            correct: graded ? graded.correct : false,
            points: graded ? graded.points : 0,
            comment: graded ? (graded.comment || '') : '',
          });
        }
        breakdown.push({
          qIdx,
          question: quiz.questions[qIdx].question,
          options: quiz.mode === 'choice' ? quiz.questions[qIdx].options : null,
          correctText: quiz.mode === 'choice' ? quiz.questions[qIdx].options[key.correctIndex] : key.answer,
          explanation: key.explanation || '',
          perParticipant: per,
        });
      }

      const total = totalQ;
      for (const s of stats) {
        s.percent = total ? Math.round((s.score / total) * 100) : 0;
      }
      const sorted = [...stats].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'ru'));
      let lastScore = null;
      let lastRank = 0;
      const leaderboard = sorted.map((s, i) => {
        const rank = s.score === lastScore ? lastRank : i + 1;
        lastScore = s.score;
        lastRank = rank;
        return { ...s, rank };
      });
      const topScore = leaderboard.length ? leaderboard[0].score : 0;
      const winners = leaderboard.filter((s) => s.score === topScore && topScore > 0).map((s) => s.name);

      res.json({
        ok: true,
        results: {
          totalQuestions: totalQ,
          leaderboard,
          winners,
          tie: winners.length > 1,
          topScore,
          breakdown,
        },
      });
    } catch (err) {
      if (String(err && err.message).startsWith('AI_')) return mapAiError(res, err, 'results');
      console.error('results failed:', err.message);
      res.status(500).json({ ok: false, error: 'Не удалось собрать результаты' });
    }
  });

  // --- Играть снова (сброс ответов) ---
  r.post('/quiz/:id/reset', async (req, res) => {
    try {
      const quiz = await store.getQuiz(req.params.id);
      if (!quiz) return res.status(404).json({ ok: false, error: 'Квиз не найден' });
      await store.deleteAnswers(quiz.id);
      res.json({ ok: true });
    } catch (err) {
      console.error('reset failed:', err.message);
      res.status(500).json({ ok: false, error: 'Не удалось сбросить ответы' });
    }
  });

  // --- Обратная связь после квиза («обучение» ИИ) ---
  r.post('/quiz/:id/feedback', async (req, res) => {
    try {
      const quiz = await store.getQuiz(req.params.id);
      if (!quiz) return res.status(404).json({ ok: false, error: 'Квиз не найден' });

      const { errors, feedback } = validateFeedbackInput(req.body || {});
      if (errors.length) return res.status(400).json({ ok: false, error: errors[0] });

      const entry = {
        quizId: quiz.id,
        rating: feedback.rating,
        comment: feedback.comment,
        aspects: feedback.aspects,
        meta: {
          title: quiz.title || '',
          topic: String(quiz.instructions || '').slice(0, 200),
          mode: quiz.mode || 'choice',
          difficulty: quiz.difficulty || 'medium',
          plausibility: quiz.plausibility || null,
        },
        createdAt: new Date().toISOString(),
      };
      await store.saveFeedback(entry);

      // Помечаем квиз, чтобы форма не отправлялась повторно
      quiz.feedback = {
        rating: feedback.rating,
        comment: feedback.comment,
        aspects: feedback.aspects,
        aspectsLabels: feedback.aspects.map((a) => FEEDBACK_ASPECTS[a]),
        createdAt: entry.createdAt,
      };
      await store.saveQuiz(quiz);

      res.status(201).json({ ok: true, feedback: quiz.feedback });
    } catch (err) {
      console.error('save feedback failed:', err.message);
      res.status(500).json({ ok: false, error: 'Не удалось сохранить отзыв. Попробуйте ещё раз.' });
    }
  });

  // --- Распознавание речи (fallback для браузеров без Web Speech API) ---
  r.post('/asr', async (req, res) => {
    const audio = req.body && typeof req.body.audio === 'string' ? req.body.audio : '';
    if (!audio || audio.length > 8 * 1024 * 1024) {
      return res.status(400).json({ ok: false, error: 'Не удалось обработать запись. Попробуйте короче.' });
    }
    try {
      const text = await ai.speechToText(audio);
      res.json({ ok: true, text });
    } catch (err) {
      const msg = String(err && err.message || '');
      console.error('ASR error:', msg);
      if (msg === 'ASR_EMPTY') return res.status(422).json({ ok: false, error: 'Речь не распознана. Попробуйте говорить ближе к микрофону.' });
      res.status(502).json({ ok: false, error: 'Не удалось распознать речь. Попробуйте ещё раз или введите текст вручную.' });
    }
  });

  return r;
}

module.exports = routes;