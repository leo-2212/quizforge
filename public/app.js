/* ============================================================
   QuizForge — фронтенд: создание квиза, игра, результаты.
   Все данные пользователей вставляются через textContent (без HTML).
   ============================================================ */
'use strict';

/* ---------- Утилиты ---------- */
const $ = (sel) => document.querySelector(sel);

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

async function api(path, { method = 'GET', body, timeout = 150000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Превышено время ожидания сервера. Попробуйте ещё раз.');
    throw new Error('Нет соединения с сервером. Проверьте интернет и попробуйте ещё раз.');
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch { /* пустой ответ */ }
  if (!res.ok || !data || data.ok === false) {
    throw new Error((data && data.error) || `Ошибка сервера (${res.status})`);
  }
  return data;
}

function toast(message, type = 'info', ms = 4200) {
  const wrap = $('#toast-wrap');
  const el = h('div', { class: `toast ${type}` }, message);
  wrap.append(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 320);
  }, ms);
}

function confirmModal(text, okLabel = 'Выйти') {
  return new Promise((resolve) => {
    const overlay = $('#modal-overlay');
    $('#modal-text').textContent = text;
    $('#modal-ok').textContent = okLabel;
    overlay.hidden = false;
    const close = (val) => {
      overlay.hidden = true;
      $('#modal-ok').onclick = null;
      $('#modal-cancel').onclick = null;
      resolve(val);
    };
    $('#modal-ok').onclick = () => close(true);
    $('#modal-cancel').onclick = () => close(false);
    overlay.onclick = (e) => { if (e.target === overlay) close(false); };
  });
}

const LETTERS = ['А', 'Б', 'В', 'Г', 'Д', 'Е'];
const HUES = ['#ff6b81', '#4dabf7', '#51cf66', '#ffd43b', '#b197fc', '#ff922b', '#66d9e8', '#f783ac', '#69db7c', '#ffa8a8', '#9775fa', '#38d9a9'];
const pColor = (i) => HUES[i % HUES.length];

const DIFF_LABELS = {
  very_easy: 'Очень лёгкая',
  easy: 'Лёгкая',
  medium: 'Средняя',
  intermediate: 'Выше средней',
  hard: 'Сложная',
  very_hard: 'Очень сложная',
};

const PLAUS_LABELS = {
  low: 'Низкая',
  medium: 'Средняя',
  high: 'Высокая',
  max: 'Максимальная',
};

function showScreen(name) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  $(`#screen-${name}`).classList.add('active');
  const themed = name === 'quiz' || name === 'results';
  document.body.classList.toggle('themed', themed);
}

/* ============================================================
   ЭКРАН СОЗДАНИЯ
   ============================================================ */
let pCount = 2;
const pNames = ['', ''];

function renderParticipants() {
  $('#p-count').textContent = pCount;
  const wrap = $('#p-names');
  wrap.innerHTML = '';
  for (let i = 0; i < pCount; i++) {
    const color = pColor(i);
    const input = h('input', {
      type: 'text',
      maxlength: '24',
      placeholder: `Имя участника ${i + 1}`,
      value: pNames[i] || '',
      'aria-label': `Имя участника ${i + 1}`,
      oninput: (e) => { pNames[i] = e.target.value; },
    });
    wrap.append(h('div', { class: 'p-name-row' },
      h('span', { class: 'p-dot', style: `background:${color}; color:${color}` }),
      input,
    ));
  }
}

$('#p-minus').addEventListener('click', () => {
  if (pCount <= 1) { toast('Минимум один участник', 'error'); return; }
  pCount--;
  pNames.length = pCount;
  renderParticipants();
});
$('#p-plus').addEventListener('click', () => {
  if (pCount >= 16) { toast('Максимум 16 участников', 'error'); return; }
  pCount++;
  while (pNames.length < pCount) pNames.push('');
  renderParticipants();
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    $('#topic').value = chip.dataset.topic;
    $('#topic').focus();
  });
});

$('#format').addEventListener('change', (e) => {
  const open = e.target.value === 'open';
  $('#format-note').hidden = !open;
  $('#plausibility').disabled = open;
});

/* ---------- Микрофон ---------- */
const micBtn = $('#mic-btn');
const micStatus = $('#mic-status');
const topicEl = $('#topic');
const SpeechRecognitionCls = window.SpeechRecognition || window.webkitSpeechRecognition || null;

let recognition = null;
let listening = false;
let finalTranscript = '';
let baseText = '';
let asrRecorder = null;
let asrStream = null;

function setMicUI(active, statusText) {
  micBtn.classList.toggle('recording', active);
  micBtn.title = active ? 'Остановить запись' : 'Продиктовать описание голосом';
  micStatus.hidden = !active;
  if (active && statusText) micStatus.textContent = statusText;
}

async function startDictation() {
  if (SpeechRecognitionCls) {
    baseText = topicEl.value ? topicEl.value.replace(/\s*$/, ' ') : '';
    finalTranscript = '';
    recognition = new SpeechRecognitionCls();
    recognition.lang = 'ru-RU';
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (e) => {
      let interim = '';
      for (let i = 0; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalTranscript += r[0].transcript;
        else interim += r[0].transcript;
      }
      topicEl.value = (baseText + finalTranscript + interim).trimStart();
    };
    recognition.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        toast('Доступ к микрофону запрещён. Разрешите его в настройках браузера.', 'error');
        stopDictation();
      } else if (e.error === 'audio-capture') {
        toast('Микрофон не найден. Подключите микрофон и попробуйте снова.', 'error');
        stopDictation();
      }
      // no-speech / network — просто продолжаем или завершаем через onend
    };
    recognition.onend = () => {
      if (listening) {
        try { recognition.start(); } catch { /* уже запущено */ }
      } else {
        setMicUI(false);
      }
    };
    listening = true;
    try {
      recognition.start();
      setMicUI(true, 'Слушаю…');
    } catch {
      toast('Не удалось запустить распознавание речи', 'error');
      listening = false;
    }
    return;
  }

  // Fallback: запись аудио + серверное распознавание (Firefox и др.)
  try {
    asrStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    toast('Доступ к микрофону запрещён. Разрешите его в настройках браузера.', 'error');
    return;
  }
  const chunks = [];
  try {
    asrRecorder = new MediaRecorder(asrStream);
  } catch {
    toast('Запись звука не поддерживается этим браузером. Введите текст вручную.', 'error');
    asrStream.getTracks().forEach((t) => t.stop());
    return;
  }
  asrRecorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  asrRecorder.onstop = async () => {
    asrStream.getTracks().forEach((t) => t.stop());
    asrStream = null;
    setMicUI(false);
    setMicUI(true, 'Распознаём…');
    try {
      const blob = new Blob(chunks, { type: asrRecorder.mimeType || 'audio/webm' });
      const b64 = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
        fr.onerror = reject;
        fr.readAsDataURL(blob);
      });
      const data = await api('/api/asr', { method: 'POST', body: { audio: b64 }, timeout: 80000 });
      topicEl.value = (topicEl.value ? topicEl.value.replace(/\s*$/, ' ') : '') + data.text;
      toast('Речь распознана ✓', 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setMicUI(false);
      asrRecorder = null;
    }
  };
  asrRecorder.start();
  listening = true;
  setMicUI(true, 'Запись… идёт до 15 секунд');
  setTimeout(() => { if (listening && asrRecorder && asrRecorder.state === 'recording') stopDictation(); }, 15000);
}

function stopDictation() {
  listening = false;
  if (recognition) {
    try { recognition.stop(); } catch { /* noop */ }
    recognition = null;
  }
  if (asrRecorder && asrRecorder.state === 'recording') {
    try { asrRecorder.stop(); } catch { /* noop */ }
  } else if (asrStream) {
    asrStream.getTracks().forEach((t) => t.stop());
    asrStream = null;
    setMicUI(false);
  }
  if (!SpeechRecognitionCls) setMicUI(false);
  else setMicUI(false);
}

micBtn.addEventListener('click', () => {
  if (listening) stopDictation();
  else startDictation();
});

/* ---------- Создание квиза ---------- */
const LOAD_STEPS = [
  'Изучаем ваше описание…',
  'Придумываем вопросы…',
  'Готовим каверзные варианты ответов…',
  'Прячем правильные ответы…',
  'Подбираем палитру и стиль оформления…',
  'Финальные штрихи…',
];
let loadingTimer = null;

function startLoadingCycle() {
  let idx = 0;
  let progress = 8;
  $('#loading-status').textContent = LOAD_STEPS[0];
  $('#loading-fill').style.width = '8%';
  loadingTimer = setInterval(() => {
    idx = (idx + 1) % LOAD_STEPS.length;
    progress = Math.min(88, progress + 9);
    $('#loading-status').textContent = LOAD_STEPS[idx];
    $('#loading-fill').style.width = progress + '%';
  }, 2600);
}

function stopLoadingCycle() {
  if (loadingTimer) { clearInterval(loadingTimer); loadingTimer = null; }
}

function showCreateError(msg) {
  const box = $('#create-error');
  box.textContent = msg;
  box.hidden = false;
}

$('#generate-btn').addEventListener('click', async () => {
  const btn = $('#generate-btn');
  const errorBox = $('#create-error');
  errorBox.hidden = true;

  const instructions = topicEl.value.trim();
  if (instructions.length < 3) {
    showCreateError('Опишите, о чём будет квиз — хотя бы пару слов. Например: «весёлая викторина про космос».');
    return;
  }
  const participants = [];
  for (let i = 0; i < pCount; i++) {
    const name = (pNames[i] || '').trim();
    if (!name) {
      showCreateError(`Введите имя участника ${i + 1}`);
      return;
    }
    participants.push(name);
  }
  const lowers = participants.map((p) => p.toLowerCase());
  if (new Set(lowers).size !== lowers.length) {
    showCreateError('Имена участников должны различаться');
    return;
  }
  const qCountRaw = $('#q-count').value.trim();
  let numQuestions = null;
  if (qCountRaw) {
    numQuestions = Number(qCountRaw);
    if (!Number.isInteger(numQuestions) || numQuestions < 1 || numQuestions > 30) {
      showCreateError('Количество вопросов — число от 1 до 30');
      return;
    }
  }
  const openEnded = $('#format').value === 'open';
  const choiceCount = openEnded ? null : Number($('#format').value);
  const difficulty = $('#difficulty').value || 'medium';
  const plausibility = $('#plausibility').value || 'medium';

  btn.disabled = true;
  showScreen('loading');
  startLoadingCycle();

  try {
    const data = await api('/api/generate', {
      method: 'POST',
      body: { instructions, participants, numQuestions, choiceCount, openEnded, difficulty, plausibility },
      timeout: 195000,
    });
    stopLoadingCycle();
    history.replaceState(null, '', `?quiz=${data.quiz.id}`);
    initQuiz(data.quiz, data.answers || []);
  } catch (err) {
    stopLoadingCycle();
    showScreen('create');
    showCreateError(err.message);
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

/* ============================================================
   ТЕМА КВИЗА
   ============================================================ */
function applyTheme(theme) {
  const r = document.documentElement.style;
  const c = theme.colors;
  r.setProperty('--t-bg1', c.bg1);
  r.setProperty('--t-bg2', c.bg2);
  r.setProperty('--t-bg3', c.bg3);
  r.setProperty('--t-primary', c.primary);
  r.setProperty('--t-accent', c.accent);
  r.setProperty('--t-text', c.text);
  r.setProperty('--t-muted', c.muted);
  r.setProperty('--t-surface', c.surface);
  r.setProperty('--t-correct', c.correct);
  r.setProperty('--t-wrong', c.wrong);
  r.setProperty('--t-angle', `${theme.gradientAngle}deg`);
  r.setProperty('--t-font-display', `'${theme.fontDisplay}', sans-serif`);
  r.setProperty('--t-font-body', `'${theme.fontBody}', sans-serif`);
  buildParticles(theme);
}

function buildParticles(theme) {
  const wrap = $('#particles');
  wrap.innerHTML = '';
  if (theme.particles === 'none' || !Array.isArray(theme.emoji) || !theme.emoji.length) return;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) return;
  const count = theme.particles === 'stars' ? 22 : 14;
  for (let i = 0; i < count; i++) {
    const size = 13 + Math.random() * 17;
    const el = h('span', { class: `particle${theme.particles === 'stars' ? ' stars' : ''}` }, theme.emoji[Math.floor(Math.random() * theme.emoji.length)]);
    el.style.left = `${Math.random() * 100}%`;
    el.style.fontSize = `${size}px`;
    el.style.setProperty('--p-sway', `${(Math.random() * 60 - 30).toFixed(0)}px`);
    el.style.setProperty('--p-opacity', (0.22 + Math.random() * 0.38).toFixed(2));
    const dur = (theme.particles === 'stars' ? 7 : 10) + Math.random() * 12;
    el.style.animationDuration = `${dur.toFixed(1)}s`;
    el.style.animationDelay = `${(-Math.random() * dur).toFixed(1)}s`;
    wrap.append(el);
  }
}

/* ============================================================
   ЭКРАН КВИЗА
   ============================================================ */
const state = {
  quiz: null,
  answers: {},   // pIdx -> qIdx -> {choice|text|skip}
  drafts: {},    // pIdx -> {choice|text} текущий черновик
  current: 0,
  revealed: false,
  revealing: false,
  revealData: null,
  revealTimer: null,
  cardRefs: {},
};

function submittedAnswer(pIdx, qIdx = state.current) {
  return (state.answers[pIdx] && state.answers[pIdx][qIdx]) || null;
}

function missingParticipants() {
  return state.quiz.participants
    .map((name, idx) => (submittedAnswer(idx) ? null : name))
    .filter(Boolean);
}

function initQuiz(quiz, answerRows) {
  clearTimeout(state.revealTimer);
  state.quiz = quiz;
  state.answers = {};
  for (const row of answerRows) {
    const p = row.participantIdx;
    const q = row.questionIdx;
    if (!state.answers[p]) state.answers[p] = {};
    const stored = {};
    if (row.skip) stored.skip = true;
    else if (row.choice !== undefined && row.choice !== null) stored.choice = Number(row.choice);
    else if (row.text) stored.text = String(row.text);
    if (Object.keys(stored).length) state.answers[p][q] = stored;
  }
  state.drafts = {};
  state.revealData = null;
  state.revealed = false;
  state.revealing = false;

  // Возобновление: первый вопрос, где ответили не все
  let start = 0;
  for (let qIdx = 0; qIdx < quiz.questions.length; qIdx++) {
    const cnt = quiz.participants.filter((_, p) => state.answers[p] && state.answers[p][qIdx]).length;
    if (cnt < quiz.participants.length) { start = qIdx; break; }
    if (qIdx === quiz.questions.length - 1) start = qIdx;
  }
  state.current = start;

  $('#quiz-title').textContent = quiz.title;
  const diffEl = $('#quiz-difficulty');
  diffEl.textContent = `Сложность: ${DIFF_LABELS[quiz.difficulty] || 'Средняя'}`;
  diffEl.hidden = false;
  const plausEl = $('#quiz-plausibility');
  if (quiz.mode === 'choice') {
    plausEl.textContent = `Правдоподобность: ${PLAUS_LABELS[quiz.plausibility] || 'Средняя'}`;
    plausEl.hidden = false;
  } else {
    plausEl.hidden = true;
  }
  applyTheme(quiz.theme);
  showScreen('quiz');
  renderQuestion();
}

function updateProgress() {
  const total = state.quiz.questions.length;
  const val = Math.round(((state.current + (state.revealed ? 1 : 0)) / total) * 100);
  $('#progress-fill').style.width = `${val}%`;
  $('#q-progress-text').textContent = `Вопрос ${state.current + 1} из ${total}`;
}

function renderQuestion() {
  clearTimeout(state.revealTimer);
  const q = state.quiz;
  const item = q.questions[state.current];
  state.revealed = false;
  state.revealing = false;
  state.revealData = null;
  state.drafts = {};

  updateProgress();

  // Карточка вопроса (пересоздаём для анимации входа)
  const oldCard = $('#question-card');
  const card = h('div', { class: 'question-card', id: 'question-card' },
    h('div', { class: 'q-number' }, `Вопрос ${state.current + 1}`),
    h('h2', { class: 'q-text' }, item.question),
  );
  if (q.mode === 'open') {
    card.append(h('div', { class: 'q-hint' }, '✍️ Открытый вопрос — каждый пишет свой ответ, ИИ проверит его по смыслу'));
  }
  oldCard.replaceWith(card);

  // Убираем возможный старый баннер раскрытия
  const oldBanner = $('.reveal-banner');
  if (oldBanner) oldBanner.remove();

  // Карточки участников
  const grid = $('#participants');
  grid.innerHTML = '';
  grid.scrollTop = 0;
  state.cardRefs = {};
  q.participants.forEach((name, pIdx) => {
    const el = buildCard(pIdx, name, true);
    grid.append(el);
    state.cardRefs[pIdx] = el;
  });

  updateNextBar();
}

function buildCard(pIdx, name, animate = false) {
  const q = state.quiz;
  const item = q.questions[state.current];
  const stored = submittedAnswer(pIdx);
  const revealed = state.revealed;
  const result = revealed && state.revealData
    ? state.revealData.results.find((r) => r.participantIdx === pIdx)
    : null;

  const card = h('div', { class: `p-card${stored ? ' answered' : ''}${stored || revealed ? ' locked' : ''}` });
  card.style.setProperty('--p-color', pColor(pIdx));
  if (!animate) card.style.animation = 'none';

  // Шапка
  const status = h('span', { class: 'p-status' });
  const head = h('div', { class: 'p-head' },
    h('div', { class: 'p-avatar' }, name.trim().charAt(0).toUpperCase() || '?'),
    h('div', { class: 'p-name' }, name),
    status,
  );
  card.append(head);

  let optBtns = [];
  let textarea = null;
  const foot = h('div', { class: 'p-foot' });

  if (q.mode === 'choice') {
    const options = h('div', { class: 'p-options' });
    item.options.forEach((opt, oi) => {
      const selected = revealed
        ? (result && Number(result.participantIdx) === pIdx && stored && stored.choice === oi)
        : (state.drafts[pIdx] && state.drafts[pIdx].choice === oi) || (stored && stored.choice === oi);
      let cls = 'opt-btn';
      if (revealed) {
        if (oi === state.revealData.correctIndex) cls += ' correct';
        else if (stored && stored.choice === oi) cls += ' wrong';
      } else if (selected) cls += ' selected';
      const btn = h('button', {
        type: 'button',
        class: cls,
        disabled: (stored || revealed) ? true : null,
        onclick: () => selectOption(pIdx, oi),
      },
        h('span', { class: 'opt-letter' }, LETTERS[oi] || oi + 1),
        h('span', { class: 'opt-text' }, opt),
      );
      optBtns.push(btn);
      options.append(btn);
    });
    card.append(options);
  } else {
    const ta = h('textarea', {
      placeholder: 'Ваш ответ…',
      maxlength: '300',
      disabled: (stored || revealed) ? true : null,
      oninput: (e) => {
        if (!state.drafts[pIdx]) state.drafts[pIdx] = {};
        state.drafts[pIdx].text = e.target.value;
        const ansBtn = foot.querySelector('.p-ans-btn');
        if (ansBtn) ansBtn.disabled = !e.target.value.trim();
      },
    });
    ta.value = (state.drafts[pIdx] && state.drafts[pIdx].text) || (stored && stored.text) || '';
    textarea = ta;
    card.append(h('div', { class: 'p-input' }, ta));
  }

  // Статус и подвал
  if (revealed && result) {
    if (result.unanswered) { status.className = 'p-status skip'; status.textContent = 'пропуск'; }
    else if (result.correct) { status.className = 'p-status right'; status.textContent = '✓ верно'; }
    else { status.className = 'p-status wrong'; status.textContent = '✗ мимо'; }

    const verdict = h('div', {
      class: `p-verdict ${result.correct ? 'ok' : 'bad'}`,
    },
      result.unanswered ? '— Без ответа' : (result.correct ? '✓ Верно! +1 очко' : '✗ Увы, неверно'),
      result.comment ? h('span', { class: 'v-comment' }, result.comment) : null,
    );
    foot.append(verdict);
  } else if (stored) {
    status.className = 'p-status done';
    status.textContent = '✓ готов';
    const label = q.mode === 'choice' && stored.choice !== undefined
      ? `Ваш ответ: ${LETTERS[stored.choice] || ''} — ${item.options[stored.choice] || ''}`
      : 'Ответ сохранён ✓';
    foot.append(h('div', { class: 'p-your-answer' }, h('b', {}, label)));
    foot.append(h('button', {
      class: 'p-edit-btn', type: 'button',
      onclick: () => unlockCard(pIdx),
    }, 'Изменить'));
  } else {
    status.className = 'p-status';
    status.textContent = '…думает';

    const ansBtn = h('button', {
      class: 'p-ans-btn', type: 'button',
      disabled: q.mode === 'choice'
        ? !(state.drafts[pIdx] && state.drafts[pIdx].choice != null)
        : !(state.drafts[pIdx] && state.drafts[pIdx].text && state.drafts[pIdx].text.trim()),
      onclick: () => submitAnswer(pIdx),
    }, 'Ответить');
    foot.append(ansBtn);
    foot.append(h('button', {
      class: 'p-skip-btn', type: 'button',
      onclick: () => skipAnswer(pIdx),
    }, 'Пропустить'));
  }

  card.append(foot);
  card._refs = { status, foot, optBtns, textarea };
  return card;
}

function selectOption(pIdx, oi) {
  if (submittedAnswer(pIdx) || state.revealed) return;
  if (!state.drafts[pIdx]) state.drafts[pIdx] = {};
  state.drafts[pIdx].choice = oi;
  const card = state.cardRefs[pIdx];
  card._refs.optBtns.forEach((btn, i) => btn.classList.toggle('selected', i === oi));
  const ansBtn = card._refs.foot.querySelector('.p-ans-btn');
  if (ansBtn) ansBtn.disabled = false;
}

async function submitAnswer(pIdx) {
  const q = state.quiz;
  const item = q.questions[state.current];
  let body;
  if (q.mode === 'choice') {
    const d = state.drafts[pIdx];
    if (!d || d.choice == null) return;
    body = { participantIdx: pIdx, questionIdx: state.current, choice: d.choice };
  } else {
    const ta = state.cardRefs[pIdx]._refs.textarea;
    const text = (ta && ta.value ? ta.value : '').trim();
    if (!text) { toast('Введите ответ', 'error', 2500); return; }
    body = { participantIdx: pIdx, questionIdx: state.current, text };
  }

  const card = state.cardRefs[pIdx];
  const btn = card._refs.foot.querySelector('.p-ans-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Сохранение…'; }

  try {
    await api(`/api/quiz/${q.id}/answer`, { method: 'POST', body });
    const stored = {};
    if (body.choice !== undefined) stored.choice = body.choice;
    else stored.text = body.text;
    if (!state.answers[pIdx]) state.answers[pIdx] = {};
    state.answers[pIdx][state.current] = stored;
    const fresh = buildCard(pIdx, q.participants[pIdx]);
    card.replaceWith(fresh);
    state.cardRefs[pIdx] = fresh;
    afterAnswerChange();
  } catch (err) {
    toast(err.message, 'error');
    if (btn) { btn.disabled = false; btn.textContent = 'Ответить'; }
  }
}

async function skipAnswer(pIdx) {
  const q = state.quiz;
  const card = state.cardRefs[pIdx];
  const btn = card._refs.foot.querySelector('.p-skip-btn');
  if (btn) btn.disabled = true;
  try {
    await api(`/api/quiz/${q.id}/answer`, { method: 'POST', body: { participantIdx: pIdx, questionIdx: state.current, skip: true } });
    if (!state.answers[pIdx]) state.answers[pIdx] = {};
    state.answers[pIdx][state.current] = { skip: true };
    const fresh = buildCard(pIdx, q.participants[pIdx]);
    card.replaceWith(fresh);
    state.cardRefs[pIdx] = fresh;
    afterAnswerChange();
  } catch (err) {
    toast(err.message, 'error');
    if (btn) btn.disabled = false;
  }
}

function unlockCard(pIdx) {
  const q = state.quiz;
  const stored = submittedAnswer(pIdx);
  if (!stored || state.revealed) return;
  // переносим сохранённый ответ в черновик для редактирования
  state.drafts[pIdx] = { ...stored };
  delete state.answers[pIdx][state.current];
  const card = state.cardRefs[pIdx];
  const fresh = buildCard(pIdx, q.participants[pIdx]);
  card.replaceWith(fresh);
  state.cardRefs[pIdx] = fresh;
  updateNextBar();
}

function afterAnswerChange() {
  const missing = missingParticipants();
  if (!missing.length && !state.revealed && !state.revealing) {
    clearTimeout(state.revealTimer);
    state.revealTimer = setTimeout(() => revealQuestion(), 800);
  }
  updateNextBar();
}

function updateNextBar() {
  const q = state.quiz;
  if (!q) return;
  const btn = $('#next-btn');
  const note = $('#waiting-note');
  btn.classList.remove('grading');

  if (state.revealed) {
    btn.disabled = false;
    btn.textContent = state.current < q.questions.length - 1 ? 'Следующий вопрос →' : 'К результатам 🏆';
    note.textContent = '';
  } else if (state.revealing) {
    btn.disabled = true;
    btn.classList.add('grading');
    btn.textContent = q.mode === 'open' ? '🤖 ИИ проверяет ответы…' : 'Открываем правильный ответ…';
    note.textContent = '';
  } else {
    const missing = missingParticipants();
    if (!missing.length) {
      btn.disabled = false;
      btn.textContent = 'Показать правильный ответ';
    } else if (missing.length === q.participants.length) {
      btn.disabled = true;
      btn.textContent = 'Ответьте все участники';
      note.textContent = q.mode === 'choice'
        ? 'Каждый участник выбирает свой вариант и нажимает «Ответить»'
        : 'Каждый участник пишет свой ответ и нажимает «Ответить»';
    } else {
      btn.disabled = true;
      btn.textContent = missing.length === 1
        ? `Ждём: ${missing[0]}`
        : `Ответили ${q.participants.length - missing.length} из ${q.participants.length}`;
      note.textContent = '';
    }
  }
}

async function revealQuestion() {
  const q = state.quiz;
  if (state.revealed || state.revealing) return;
  const missing = missingParticipants();
  if (missing.length) {
    toast(`Ещё не ответили: ${missing.join(', ')}`, 'error');
    return;
  }
  state.revealing = true;
  updateNextBar();
  try {
    const data = await api(`/api/quiz/${q.id}/reveal/${state.current}`);
    state.revealData = data;
    state.revealed = true;
    state.revealing = false;

    // Баннер с правильным ответом
    const zone = $('.question-zone');
    const oldBanner = $('.reveal-banner');
    if (oldBanner) oldBanner.remove();
    const banner = h('div', { class: 'reveal-banner' },
      h('b', {}, '✅ Правильный ответ: '),
      data.correctText,
      data.explanation ? h('span', {}, ` — ${data.explanation}`) : null,
    );
    zone.append(banner);

    // Обновляем карточки участников
    q.participants.forEach((name, pIdx) => {
      const fresh = buildCard(pIdx, name);
      const old = state.cardRefs[pIdx];
      if (old) old.replaceWith(fresh);
      state.cardRefs[pIdx] = fresh;
    });

    updateProgress();
    updateNextBar();
  } catch (err) {
    state.revealing = false;
    toast(err.message, 'error');
    updateNextBar();
  }
}

$('#next-btn').addEventListener('click', () => {
  if (state.revealing) return;
  if (!state.revealed) { revealQuestion(); return; }
  if (state.current < state.quiz.questions.length - 1) {
    state.current++;
    renderQuestion();
  } else {
    showResults();
  }
});

$('#exit-btn').addEventListener('click', async () => {
  const ok = await confirmModal('Выйти из квиза? Ответы уже сохранены, но продолжить этот квиз будет нельзя.', 'Выйти');
  if (ok) {
    clearTimeout(state.revealTimer);
    state.quiz = null;
    history.replaceState(null, '', location.pathname);
    showScreen('create');
  }
});

/* ============================================================
   ЭКРАН РЕЗУЛЬТАТОВ
   ============================================================ */
async function showResults() {
  showScreen('results');
  const banner = $('#winner-banner');
  banner.textContent = 'Считаем очки…';
  $('#podium').innerHTML = '';
  $('#leaderboard').innerHTML = '';
  $('#breakdown').innerHTML = '';

  let data;
  try {
    data = await api(`/api/quiz/${state.quiz.id}/results`, { timeout: 160000 });
  } catch (err) {
    toast(err.message, 'error');
    banner.textContent = 'Не удалось загрузить результаты';
    return;
  }
  const res = data.results;
  updateProgress(); // 100%

  // Баннер победителя
  if (!res.winners.length) {
    banner.textContent = '🤝 Ничья — очков никто не набрал!';
  } else if (res.tie) {
    banner.textContent = `🏆 Победители: ${res.winners.join(' и ')}!`;
  } else {
    banner.textContent = `🏆 Победитель: ${res.winners[0]}!`;
  }

  // Подиум (2-1-3)
  const podium = $('#podium');
  podium.innerHTML = '';
  const top = res.leaderboard.slice(0, 3);
  const order = [1, 0, 2].filter((i) => top[i]);
  order.forEach((i) => {
    const p = top[i];
    const placeCls = p.rank === 1 ? 'first' : p.rank === 2 ? 'second' : 'third';
    const medal = p.rank === 1 ? '🥇' : p.rank === 2 ? '🥈' : p.rank === 3 ? '🥉' : `${p.rank}`;
    podium.append(h('div', { class: `pod ${placeCls}`, style: `animation-delay:${0.1 * (2 - order.indexOf(i))}s` },
      h('div', { class: 'pod-medal' }, medal),
      h('div', { class: 'pod-name' }, p.name),
      h('div', { class: 'pod-score' }, `${p.score} из ${res.totalQuestions}`),
      h('div', { class: 'pod-place' }, `${p.rank} МЕСТО`),
    ));
  });

  // Таблица
  const lb = $('#leaderboard');
  res.leaderboard.forEach((p, i) => {
    lb.append(h('div', { class: `lb-row${p.rank === 1 && res.winners.length ? ' winner-row' : ''}`, style: `animation-delay:${0.06 * i}s` },
      h('div', { class: `lb-rank${p.rank <= 3 ? ` r${p.rank}` : ''}` }, p.rank),
      h('div', { class: 'lb-info' },
        h('div', { class: 'lb-name' }, p.name),
        h('div', { class: 'lb-stats' }, `✓ ${p.correct} верно · ✗ ${p.wrong} мимо · — ${p.unanswered} без ответа · ${p.percent}%`),
        h('div', { class: 'lb-bar-wrap' }, h('div', { class: 'lb-bar', style: `width:${p.percent}%` })),
      ),
      h('div', { class: 'lb-score' }, `${p.score} `, h('small', {}, `из ${res.totalQuestions}`)),
    ));
  });

  // Разбор
  const bd = $('#breakdown');
  res.breakdown.forEach((item) => {
    const body = h('div', { class: 'bd-body' },
      h('div', { class: 'bd-correct' },
        `Правильный ответ: ${item.correctText}`,
        item.explanation ? h('span', { class: 'bd-exp' }, item.explanation) : null,
      ),
    );
    item.perParticipant.forEach((pp) => {
      const cls = pp.unanswered ? 'none' : pp.correct ? 'ok' : 'bad';
      const icon = pp.unanswered ? '—' : pp.correct ? '✓' : '✗';
      body.append(h('div', { class: `bd-answer ${cls}` },
        h('span', { class: 'bd-verdict' }, icon),
        h('span', { class: 'bd-who' }, pp.name),
        h('span', { class: 'bd-what' }, pp.answerText),
        pp.comment ? h('span', { class: 'bd-comment' }, `· ${pp.comment}`) : null,
      ));
    });
    bd.append(h('details', { class: 'bd-item' },
      h('summary', {},
        h('span', { class: 'bd-num' }, item.qIdx + 1),
        h('span', {}, item.question),
        h('span', { class: 'bd-chevron' }, '▼'),
      ),
      body,
    ));
  });

  if (res.winners.length) confettiBurst();
  setupFeedback();
}

/* ---------- Обратная связь после квиза ---------- */
let fbRating = 0;

function setupFeedback() {
  const q = state.quiz;
  fbRating = 0;
  const stars = document.querySelectorAll('.fb-star');
  const chips = document.querySelectorAll('.fb-chip');
  const comment = $('#fb-comment');
  const submit = $('#fb-submit');
  const done = $('#fb-done');
  const sub = document.querySelector('.feedback-sub');

  stars.forEach((b) => b.classList.remove('active'));
  chips.forEach((b) => b.classList.remove('active'));
  comment.value = '';
  submit.disabled = false;
  comment.disabled = false;

  if (q && q.feedback) {
    // отзыв уже оставлен — показываем состояние «спасибо»
    stars.forEach((b) => b.hidden = true);
    chips.forEach((b) => b.hidden = true);
    comment.hidden = true;
    submit.hidden = true;
    sub.hidden = true;
    const labels = (q.feedback.aspectsLabels && q.feedback.aspectsLabels.length)
      ? ` (${q.feedback.aspectsLabels.join(', ')})` : '';
    done.textContent = `✨ Спасибо за оценку ${q.feedback.rating}/5${labels}! ИИ учтёт ваш отзыв в следующих квизах`;
    done.hidden = false;
    return;
  }
  stars.forEach((b) => b.hidden = false);
  chips.forEach((b) => b.hidden = false);
  comment.hidden = false;
  submit.hidden = false;
  sub.hidden = false;
  done.hidden = true;
  done.textContent = '✨ Спасибо! ИИ учтёт ваш отзыв в следующих квизах';
}

document.querySelectorAll('.fb-star').forEach((btn) => {
  btn.addEventListener('click', () => {
    fbRating = Number(btn.dataset.value);
    document.querySelectorAll('.fb-star').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.value) <= fbRating);
    });
  });
});

document.querySelectorAll('.fb-chip').forEach((btn) => {
  btn.addEventListener('click', () => btn.classList.toggle('active'));
});

$('#fb-submit').addEventListener('click', async () => {
  if (!fbRating) {
    toast('Поставьте звёзды — от 1 до 5', 'error', 2500);
    return;
  }
  const submit = $('#fb-submit');
  submit.disabled = true;
  try {
    const aspects = [...document.querySelectorAll('.fb-chip.active')].map((b) => b.dataset.aspect);
    const data = await api(`/api/quiz/${state.quiz.id}/feedback`, {
      method: 'POST',
      body: { rating: fbRating, aspects, comment: $('#fb-comment').value },
    });
    state.quiz.feedback = data.feedback;
    setupFeedback();
  } catch (err) {
    toast(err.message, 'error');
    submit.disabled = false;
  }
});

$('#again-btn').addEventListener('click', async () => {
  const btn = $('#again-btn');
  btn.disabled = true;
  try {
    await api(`/api/quiz/${state.quiz.id}/reset`, { method: 'POST' });
    initQuiz(state.quiz, []);
    toast('Новый раунд! Ответы сброшены', 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

$('#new-btn').addEventListener('click', () => {
  state.quiz = null;
  history.replaceState(null, '', location.pathname);
  showScreen('create');
});

/* ---------- Конфетти ---------- */
function confettiBurst() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const canvas = $('#confetti');
  const ctx = canvas.getContext('2d');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = window.innerWidth * dpr;
  canvas.height = window.innerHeight * dpr;
  ctx.scale(dpr, dpr);

  const colors = ['#ffd700', '#ff6b81', '#4dabf7', '#51cf66', '#b197fc', '#ff922b', '#22d3ee'];
  const pieces = [];
  const spawn = (n, y0) => {
    for (let i = 0; i < n; i++) {
      pieces.push({
        x: Math.random() * window.innerWidth,
        y: y0 - Math.random() * window.innerHeight * 0.3,
        vx: (Math.random() - 0.5) * 3.2,
        vy: 2 + Math.random() * 3.4,
        w: 6 + Math.random() * 7,
        h: 9 + Math.random() * 9,
        rot: Math.random() * Math.PI,
        vr: (Math.random() - 0.5) * 0.22,
        color: colors[Math.floor(Math.random() * colors.length)],
      });
    }
  };
  spawn(110, -20);
  setTimeout(() => spawn(90, -10), 900);

  const t0 = performance.now();
  function frame(t) {
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    for (const p of pieces) {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.045;
      p.rot += p.vr;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }
    const alive = pieces.filter((p) => p.y < window.innerHeight + 30);
    if (alive.length && t - t0 < 7000) {
      pieces.length = 0;
      pieces.push(...alive);
      requestAnimationFrame(frame);
    } else {
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    }
  }
  requestAnimationFrame(frame);
}

/* ============================================================
   ИНИЦИАЛИЗАЦИЯ
   ============================================================ */
renderParticipants();
$('#format-note').hidden = true;

(async function init() {
  const params = new URLSearchParams(location.search);
  const quizId = params.get('quiz');
  if (quizId) {
    try {
      const data = await api(`/api/quiz/${quizId}`);
      initQuiz(data.quiz, data.answers || []);
      return;
    } catch (err) {
      toast('Не удалось открыть квиз по ссылке — создайте новый', 'error');
      history.replaceState(null, '', location.pathname);
    }
  }
})();
