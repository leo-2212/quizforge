// QuizForge — клиент AI (OpenAI-совместимый шлюз; поддерживает ключевые провайдеры,
// например Z.ai/GLM, и бесплатные безключевые, например Pollinations).
// Все ключи живут только на сервере и передаются через переменные окружения.

const { DIFFICULTIES } = require('./validate');

const DEFAULT_BASE_URL = 'https://text.pollinations.ai';
const DEFAULT_CHAT_URL = 'https://text.pollinations.ai/openai';
const DEFAULT_MODEL = 'openai';

function aiConfig() {
  return {
    baseUrl: (process.env.AI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    chatUrl: process.env.AI_CHAT_URL || process.env.AI_CHAT_ENDPOINT || '',
    apiKey: process.env.AI_API_KEY || '',
    token: process.env.AI_TOKEN || '',
    chatId: process.env.AI_CHAT_ID || '',
    userId: process.env.AI_USER_ID || '',
    model: process.env.AI_MODEL || DEFAULT_MODEL,
  };
}

function aiHeaders(c) {
  const h = { 'Content-Type': 'application/json' };
  if (c.apiKey) {
    h.Authorization = `Bearer ${c.apiKey}`;
    h['X-Z-AI-From'] = 'Z';
    if (c.chatId) h['X-Chat-Id'] = c.chatId;
    if (c.userId) h['X-User-Id'] = c.userId;
    if (c.token) h['X-Token'] = c.token;
  }
  return h;
}

async function chat(messages, { temperature = 0.8, timeoutMs = 170000 } = {}) {
  const c = aiConfig();
  if (!c.apiKey && !c.chatUrl && !c.baseUrl) {
    const e = new Error('AI не настроен: задайте AI_API_KEY или AI_CHAT_URL');
    e.code = 'AI_NOT_CONFIGURED';
    throw e;
  }
  const url = c.chatUrl || `${c.baseUrl}/chat/completions`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: aiHeaders(c),
      body: JSON.stringify({
        model: c.model,
        messages,
        temperature,
        thinking: { type: 'disabled' },
        stream: false,
      }),
    });
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 400);
      throw new Error(`AI_HTTP_${res.status}: ${body}`);
    }
    const data = await res.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('AI_EMPTY_RESPONSE');
    return content;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('AI_TIMEOUT');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Достаёт первый JSON-объект из ответа модели (устойчиво к ```json-обёрткам).
function extractJson(text) {
  let t = String(text).trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('AI_NO_JSON');
  return JSON.parse(t.slice(start, end + 1));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------- Генерация квиза ----------

const FONT_LIST = [
  'Unbounded', 'Russo One', 'Montserrat', 'Inter', 'Rubik', 'Oswald',
  'Playfair Display', 'PT Serif', 'Merriweather', 'Nunito', 'Caveat', 'Comfortaa',
];

const DIFFICULTY_GUIDE = {
  very_easy: 'самые известные факты, которые знает каждый; простые формулировки; неправильные варианты очевидно далеки от правильного',
  easy: 'общеизвестные факты; простые вопросы; варианты правдоподобные, но различимые',
  medium: 'классическая викторина для широкой аудитории; смесь простых и средних вопросов',
  intermediate: 'для тех, кто интересуется темой; не самые очевидные факты; варианты близки по смыслу',
  hard: 'сложные и малоизвестные факты; каверзные вопросы; варианты почти неотличимы по формату',
  very_hard: 'уровень экспертов: редкие факты, точные даты, детали и детали деталей; варианты максимально похожи друг на друга',
};

function DIFFICULTY_GUIDE_KEY(p) {
  return DIFFICULTIES[p.difficulty] || 'средняя';
}

function buildFeedbackBlock(feedback) {
  if (!Array.isArray(feedback) || !feedback.length) return '';
  const lines = feedback.slice(0, 10).map((f) => {
    const aspects = (f.aspects || []).map((a) => `«${a}»`).join(', ');
    const comment = f.comment ? ` — «${f.comment}»` : '';
    return `- Оценка ${f.rating}/5, квиз «${f.title}» (тема: ${f.topic}): ${aspects || 'без аспектов'}${comment}`;
  });
  return [
    'Обратная связь игроков по прошлым квизам (ОБЯЗАТЕЛЬНО учтите при создании нового):',
    ...lines,
    'Инструкция по учёту: если игроки писали «слишком легко/сложно» — точно отрегулируйте сложность; если «ошибки в фактах» — перепроверьте каждый факт; если «непонятные вопросы» — формулируйте однозначно и самодостаточно; если «было скучно» — делайте вопросы разнообразнее и живее; если «понравилось» — сохраните удачный стиль.',
  ].join('\n');
}

function buildGenerateMessages(p) {
  const nQ = p.numQuestions ? `${p.numQuestions}` : 'на ваше усмотрение (8–12, в зависимости от темы)';
  const format = p.openEnded
    ? 'ОТКРЫТЫЕ ВОПРОСЫ (свободный ответ, без вариантов): каждый вопрос содержит поле "answer" — эталонный краткий ответ, и массив "keywords" — допустимые формулировки/синонимы.'
    : `варианты ответа: РОВНО ${p.choiceCount || 4} варианта у КАЖДОГО вопроса (поле "options") и ровно один правильный (поле "correctIndex", 0-based).`;

  const system = [
    'Ты — движок генерации квизов «QuizForge». Ты придумываешь викторины на любую тему по описанию пользователя и проектируешь для них уникальное визуальное оформление.',
    '',
    'Верни СТРОГО один JSON-объект без markdown-обёрток и пояснений, строго по схеме:',
    '{',
    '  "title": "короткое яркое название квиза (до 60 символов)",',
    '  "theme": {',
    '    "name": "короткий слаг на английском: space, history, football, science, geography, music, animals, food, movies, art, it, fantasy и т.п.",',
    '    "colors": { "bg1": "#hex тёмный основной фон", "bg2": "#hex", "bg3": "#hex", "primary": "#hex главный акцент", "accent": "#hex второй акцент/свечение", "text": "#hex читаемый на bg1", "muted": "#hex приглушённый текст", "surface": "rgba(255,255,255,0.08) или hex", "correct": "#hex цвет верного ответа", "wrong": "#hex цвет неверного ответа" },',
    `    "fontDisplay": "шрифт заголовков из списка: ${FONT_LIST.join(', ')}",`,
    `    "fontBody": "шрифт основного текста из списка: ${FONT_LIST.join(', ')}",`,
    '    "gradientAngle": "целое число 100–180",',
    '    "particles": "float | stars | bubbles | none",',
    '    "emoji": ["3–6 эмодзи, отражающих тему"]',
    '  },',
    '  "questions": [',
    '    // для вариантов ответа:',
    '    { "question": "текст вопроса", "options": ["...", "..."], "correctIndex": 0, "explanation": "короткое пояснение (1 предложение)" },',
    '    // для открытых вопросов:',
    '    { "question": "текст вопроса", "answer": "эталонный краткий ответ", "keywords": ["допустимые формулировки"], "explanation": "короткое пояснение" }',
    '  ]',
    '}',
    '',
    'Правила:',
    '1. Язык названия, вопросов, вариантов, пояснений и эталонных ответов = язык описания пользователя (если не попросили другой). НИКОГДА не смешивайте языки: все варианты ответа и пояснения обязаны быть на том же языке, что и вопрос (имена собственные и устоявшиеся термины — исключение).',
    `2. Вопросов ровно столько, сколько указано в параметрах ниже: ${nQ}. ВАЖНО: если в параметрах «на ваше усмотрение», но в описании пользователя указано число вопросов (например «10 вопросов» или «3 вопроса») — следуйте описанию пользователя.`,
    `3. Формат ответов: ${format} Если в параметрах не задано число вариантов, но в описании указано (например «с 3 вариантами ответа») — следуйте описанию пользователя.`,
    `4. Сложность: строго «${DIFFICULTY_GUIDE_KEY(p)}». ${DIFFICULTY_GUIDE[p.difficulty] || DIFFICULTY_GUIDE.medium} Если пользователь в описании попросил иную сложность — следуйте описанию.`,
    '5. Ровно один правильный вариант на вопрос с вариантами; он должен быть фактически верным.',
    '6. Неправильные варианты — правдоподобные, однотипные по формату и длине, без абсурдных «шутников», не пересекаются по смыслу с правильным.',
    '7. Вопросы уникальны и не дублируют друг друга; разные аспекты темы.',
    '8. Фактическая точность — приоритет. Не выдумывай несуществующие факты, цифры, даты и имена.',
    '9. Темы оформления подбирай креативно под тему квиза: палитра должна быть тёмной/насыщенной (bg — тёмные), text — контрастным к bg1.',
    '10. Оформляй числа, даты и имена аккуратно; вопросы должны быть самодостаточными без вариантов.',
    '11. Если описание неприемлемо (нелегальное, опасное, 18+), верни {"error": "краткая причина"} вместо квиза.',
  ].join('\n');

  const user = [
    'Описание квиза от пользователя:',
    `«${p.instructions}»`,
    '',
    'Параметры:',
    `- Участников: ${p.participantsCount}`,
    `- Вопросов: ${nQ}`,
    `- Формат: ${p.openEnded ? 'открытые вопросы (свободный ответ)' : `${p.choiceCount || 4} вариантов ответа у каждого вопроса`}`,
    `- Сложность: ${DIFFICULTY_GUIDE_KEY(p)}`,
    '',
    buildFeedbackBlock(p.feedback),
  ].filter(Boolean).join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

async function generateQuiz(params) {
  const messages = buildGenerateMessages(params);
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const raw = await chat(messages, { temperature: attempt === 1 ? 0.85 : 0.6 });
      return extractJson(raw);
    } catch (err) {
      lastErr = err;
      if (String(err.message).startsWith('AI_')) throw err; // инфраструктурные ошибки — не ретраим парсинг
      await sleep(400);
    }
  }
  throw lastErr;
}

// ---------- Проверка открытых ответов ----------

async function gradeOpenAnswers(question, reference, keywords, answers) {
  // answers: [{ i, name, answer }]
  const system = [
    'Ты — беспристрастный проверяющий открытых ответов в квизе.',
    'Тебе дают вопрос, эталонный ответ и список ответов участников (JSON).',
    'Оцени КАЖДЫЙ ответ по СМЫСЛУ, а не по точным словам: синонимы, другой порядок слов, склонения, мелкие опечатки — не ошибка.',
    'Числа, даты, имена и факты должны совпадать по смыслу с эталоном. Пустой, нерелевантный или бессвязный ответ — incorrect (correct=false).',
    'Верни СТРОГО JSON без пояснений: {"results":[{"i":<индекс участника>,"correct":<true|false>,"comment":"до 70 символов, кратко почему"}]}',
    'Для каждого участника ровно один элемент, порядок любой.',
  ].join('\n');
  const user = JSON.stringify({
    question,
    reference,
    keywords: keywords || [],
    answers,
  }, null, 1);

  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const raw = await chat(
        [{ role: 'system', content: system }, { role: 'user', content: user }],
        { temperature: 0.2, timeoutMs: 90000 },
      );
      const parsed = extractJson(raw);
      if (!parsed || !Array.isArray(parsed.results)) throw new Error('BAD_GRADE_JSON');
      return parsed.results;
    } catch (err) {
      lastErr = err;
      if (String(err.message).startsWith('AI_')) throw err;
      await sleep(300);
    }
  }
  throw lastErr;
}

// ---------- Распознавание речи (fallback для браузеров без Web Speech API) ----------

async function speechToText(fileBase64) {
  const c = aiConfig();
  if (!c.apiKey) {
    const e = new Error('AI не настроен: не задана переменная окружения AI_API_KEY');
    e.code = 'AI_NOT_CONFIGURED';
    throw e;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(`${c.baseUrl}/audio/asr`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: aiHeaders(c),
      body: JSON.stringify({ file_base64: fileBase64 }),
    });
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 300);
      throw new Error(`ASR_HTTP_${res.status}: ${body}`);
    }
    const data = await res.json();
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    if (!text) throw new Error('ASR_EMPTY');
    return text;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('ASR_TIMEOUT');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { generateQuiz, gradeOpenAnswers, speechToText, aiConfig };
