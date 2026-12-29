// QuizForge — валидация и нормализация данных, сгенерированных ИИ.

const ALLOWED_FONTS = [
  'Unbounded', 'Russo One', 'Montserrat', 'Inter', 'Rubik', 'Oswald',
  'Playfair Display', 'PT Serif', 'Merriweather', 'Nunito', 'Caveat', 'Comfortaa',
];
const ALLOWED_PARTICLES = ['float', 'stars', 'bubbles', 'none'];

// Уровни сложности (значение → подпись для промпта ИИ)
const DIFFICULTIES = {
  very_easy: 'очень лёгкая',
  easy: 'лёгкая',
  medium: 'средняя',
  intermediate: 'выше средней',
  hard: 'сложная',
  very_hard: 'очень сложная',
};

// Правдоподобность ответов (насколько дистракторы похожи на правильный)
const PLAUSIBILITY = {
  low: 'низкая',
  medium: 'средняя',
  high: 'высокая',
  max: 'максимальная',
};

// Аспекты обратной связи (значение → подпись)
const FEEDBACK_ASPECTS = {
  too_easy: 'Слишком легко',
  too_hard: 'Слишком сложно',
  unclear: 'Непонятные вопросы',
  factual_errors: 'Ошибки в фактах',
  boring: 'Было скучно',
  loved: 'Понравилось!',
};

class ValidationError extends Error {}

function isHex(v) {
  return typeof v === 'string' && /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.test(v.trim());
}

function hex(v, fallback) {
  if (isHex(v)) {
    let h = v.trim().slice(1);
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    return '#' + h.toLowerCase();
  }
  return fallback;
}

function surfaceColor(v, fallback) {
  if (typeof v === 'string' && /^rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*(,\s*[\d.]+\s*)?\)$/.test(v.trim())) return v.trim();
  return hex(v, fallback);
}

function luminance(hexColor) {
  const h = hexColor.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function clampInt(v, min, max, fallback) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function cleanEmojiList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (!s || s.length > 8) continue;
    if (/[\u0000-\u001f]/.test(s)) continue;
    out.push(s);
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeTheme(raw) {
  const FALLBACK = {
    name: 'default',
    colors: {
      bg1: '#0a0f1e', bg2: '#131a38', bg3: '#1c1340',
      primary: '#7c5cff', accent: '#22d3ee',
      text: '#ffffff', muted: 'rgba(255,255,255,0.62)',
      surface: 'rgba(255,255,255,0.08)',
      correct: '#37d67a', wrong: '#ff5c7a',
    },
    fontDisplay: 'Unbounded',
    fontBody: 'Montserrat',
    gradientAngle: 160,
    particles: 'float',
    emoji: ['✨', '⚡', '🎯'],
  };
  try {
    const t = raw && typeof raw === 'object' ? raw : {};
    const c = t.colors && typeof t.colors === 'object' ? t.colors : {};
    const colors = {
      bg1: hex(c.bg1, FALLBACK.colors.bg1),
      bg2: hex(c.bg2, FALLBACK.colors.bg2),
      bg3: hex(c.bg3, FALLBACK.colors.bg3),
      primary: hex(c.primary, FALLBACK.colors.primary),
      accent: hex(c.accent, FALLBACK.colors.accent),
      text: hex(c.text, FALLBACK.colors.text),
      muted: isHex(c.muted) ? hex(c.muted, FALLBACK.colors.muted) : surfaceColor(c.muted, FALLBACK.colors.muted),
      surface: surfaceColor(c.surface, FALLBACK.colors.surface),
      correct: hex(c.correct, FALLBACK.colors.correct),
      wrong: hex(c.wrong, FALLBACK.colors.wrong),
    };
    // Гарантия контраста текста
    if (Math.abs(luminance(colors.text) - luminance(colors.bg1)) < 0.18) {
      colors.text = '#ffffff';
      colors.muted = 'rgba(255,255,255,0.62)';
    }
    const theme = {
      name: typeof t.name === 'string' ? t.name.slice(0, 40) : FALLBACK.name,
      colors,
      fontDisplay: ALLOWED_FONTS.includes(t.fontDisplay) ? t.fontDisplay : FALLBACK.fontDisplay,
      fontBody: ALLOWED_FONTS.includes(t.fontBody) ? t.fontBody : FALLBACK.fontBody,
      gradientAngle: clampInt(t.gradientAngle, 80, 220, FALLBACK.gradientAngle),
      particles: ALLOWED_PARTICLES.includes(t.particles) ? t.particles : FALLBACK.particles,
      emoji: cleanEmojiList(t.emoji).length ? cleanEmojiList(t.emoji) : FALLBACK.emoji,
    };
    return theme;
  } catch {
    return FALLBACK;
  }
}

function normalizeText(v, maxLen) {
  if (typeof v !== 'string') return '';
  return v.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function normKey(s) {
  return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * Валидирует и нормализует сгенерированный ИИ квиз.
 * Возвращает { title, theme, questions (с ключами), publicQuiz }
 */
function normalizeQuiz(raw, params) {
  if (!raw || typeof raw !== 'object') throw new ValidationError('ИИ вернул некорректный ответ');
  if (typeof raw.error === 'string' && raw.error.trim()) {
    throw new ValidationError(`ИИ отклонил запрос: ${raw.error.trim().slice(0, 160)}`);
  }

  const title = normalizeText(raw.title, 90) || 'Квиз';
  const theme = normalizeTheme(raw.theme);
  const list = Array.isArray(raw.questions) ? raw.questions : [];

  const numQ = params.numQuestions || null;
  if (numQ && list.length !== numQ) {
    throw new ValidationError(`ИИ сгенерировал ${list.length} вопросов вместо ${numQ}`);
  }
  if (!numQ && (list.length < 1 || list.length > 30)) {
    throw new ValidationError(`Некорректное количество вопросов: ${list.length}`);
  }

  const choiceCount = params.openEnded ? null : (params.choiceCount || null);
  const seenQuestions = new Set();
  const questions = [];       // публичные (без ключей)
  const answerKey = [];       // ключи ответов

  for (const q of list) {
    if (!q || typeof q !== 'object') throw new ValidationError('Некорректный вопрос в ответе ИИ');
    const text = normalizeText(q.question, 600);
    if (text.length < 5) throw new ValidationError('Пустой вопрос в ответе ИИ');
    const key = normKey(text);
    if (key && seenQuestions.has(key)) throw new ValidationError('ИИ сгенерировал дублирующиеся вопросы');
    seenQuestions.add(key);

    if (params.openEnded) {
      const answer = normalizeText(q.answer, 400);
      if (!answer) throw new ValidationError('Открытый вопрос без эталонного ответа');
      const keywords = Array.isArray(q.keywords)
        ? q.keywords.map((k) => normalizeText(k, 100)).filter(Boolean).slice(0, 8)
        : [];
      const explanation = normalizeText(q.explanation, 400);
      questions.push({ question: text });
      answerKey.push({ answer, keywords, explanation });
    } else {
      let options = Array.isArray(q.options) ? q.options.map((o) => normalizeText(o, 220)) : [];
      options = options.filter(Boolean);
      if (choiceCount && options.length !== choiceCount) {
        throw new ValidationError(`Вопрос с ${options.length} вариантами вместо ${choiceCount}`);
      }
      if (!choiceCount && (options.length < 2 || options.length > 6)) {
        throw new ValidationError(`Некорректное число вариантов: ${options.length}`);
      }
      const uniq = new Set(options.map(normKey));
      if (uniq.size !== options.length) throw new ValidationError('Повторяющиеся варианты ответа в одном вопросе');
      const ci = Math.round(Number(q.correctIndex));
      if (!Number.isInteger(ci) || ci < 0 || ci >= options.length) {
        throw new ValidationError('Некорректный индекс правильного ответа');
      }
      const explanation = normalizeText(q.explanation, 400);
      questions.push({ question: text, options });
      answerKey.push({ correctIndex: ci, explanation });
    }
  }

  return {
    title,
    theme,
    mode: params.openEnded ? 'open' : 'choice',
    questions,
    answerKey,
  };
}

// ---------- Валидация ввода пользователя ----------

const WORD_NUMBERS = {
  'один': 1, 'одну': 1, 'два': 2, 'две': 2, 'двумя': 2, 'три': 3, 'тремя': 3,
  'четыре': 4, 'четырьмя': 4, 'пять': 5, 'пятью': 5,
  'шесть': 6, 'шестью': 6, 'семь': 7, 'восемь': 8, 'девять': 9, 'десять': 10,
  'одиннадцать': 11, 'двенадцать': 12, 'пятнадцать': 15, 'двадцать': 20,
};

// «5 вопросов», «с тремя вариантами ответа» и т.п. из описания
// Внимание: JS \b не работает с кириллицей — используем (?![а-я]) как границу слова.
function parseIntentsFromText(text) {
  const t = text.toLowerCase().replace(/ё/g, 'е');
  let numQuestions = null;
  let choiceCount = null;
  const QWORD = '(?:вопросами|вопросов|вопроса|вопрос)(?![а-я])';
  const OWORD = '(?:вариантами|вариантов|варианта|вариант)(?![а-я])';
  const NUMS = 'один|одну|два|две|двумя|три|тремя|четыре|четырьмя|пять|пятью|шесть|шестью|семь|восемь|девять|десять|одиннадцать|двенадцать|пятнадцать|двадцать';
  const ADJ = '(?:интересн[а-я]*|прост[а-я]*|сложн[а-я]*|забавн[а-я]*|весел[а-я]*|коротк[а-я]*|больш[а-я]*)';

  const digitQ = t.match(new RegExp('(\\d{1,2})\\s*' + QWORD));
  if (digitQ) numQuestions = Number(digitQ[1]);
  else {
    const wordQ = t.match(new RegExp('(?:^|[^а-я])' + ADJ + '?\\s*(' + NUMS + ')\\s+' + ADJ + '?\\s*' + QWORD));
    if (wordQ) numQuestions = WORD_NUMBERS[wordQ[1]];
  }
  const digitO = t.match(new RegExp('(\\d)\\s*' + OWORD));
  if (digitO) choiceCount = Number(digitO[1]);
  else {
    const wordO = t.match(new RegExp('(?:^|[^а-я])(?:с\\s+)?(' + NUMS + ')\\s+' + ADJ + '?\\s*' + OWORD));
    if (wordO) choiceCount = WORD_NUMBERS[wordO[1]];
  }
  return { numQuestions, choiceCount };
}

function validateGenerateInput(body) {
  const errors = [];
  const instructions = typeof body.instructions === 'string' ? body.instructions.trim().slice(0, 2000) : '';
  if (instructions.length < 3) errors.push('Опишите квиз (минимум 3 символа)');

  let participants = Array.isArray(body.participants) ? body.participants : [];
  const rawNames = participants.map((p) => (typeof p === 'string' ? p.trim().replace(/\s+/g, ' ') : ''));
  if (rawNames.some((n) => !n)) errors.push('Заполните имена всех участников');
  participants = rawNames.filter(Boolean).map((p) => p.slice(0, 24));
  if (participants.length < 1) errors.push('Нужен хотя бы один участник с именем');
  if (participants.length > 16) errors.push('Максимум 16 участников');
  const lower = participants.map((p) => p.toLowerCase());
  if (new Set(lower).size !== lower.length) errors.push('Имена участников должны быть уникальными');

  let numQuestions = null;
  if (body.numQuestions !== undefined && body.numQuestions !== null && body.numQuestions !== '') {
    numQuestions = Math.round(Number(body.numQuestions));
    if (!Number.isInteger(numQuestions) || numQuestions < 1 || numQuestions > 30) {
      errors.push('Количество вопросов: число от 1 до 30');
      numQuestions = null;
    }
  }

  let choiceCount = 4;
  if (!body.openEnded && body.choiceCount !== undefined && body.choiceCount !== null && body.choiceCount !== '') {
    choiceCount = Math.round(Number(body.choiceCount));
    if (!Number.isInteger(choiceCount) || choiceCount < 2 || choiceCount > 6) {
      errors.push('Количество вариантов: от 2 до 6');
      choiceCount = 4;
    }
  }

  const openEnded = Boolean(body.openEnded);

  const difficulty = DIFFICULTIES[body.difficulty] ? body.difficulty : 'medium';

  const plausibility = PLAUSIBILITY[body.plausibility] ? body.plausibility : 'medium';

  // Если пользователь не задал число вопросов/вариантов полем формы —
  // пробуем извлечь его из текста описания («...10 вопросов»)
  if (!numQuestions || (!openEnded && !body.choiceCount)) {
    const intents = parseIntentsFromText(instructions);
    if (!numQuestions && intents.numQuestions && intents.numQuestions >= 1 && intents.numQuestions <= 30) {
      numQuestions = intents.numQuestions;
    }
    if (!openEnded && (body.choiceCount === undefined || body.choiceCount === null || body.choiceCount === '') &&
        intents.choiceCount && intents.choiceCount >= 2 && intents.choiceCount <= 6) {
      choiceCount = intents.choiceCount;
    }
  }

  return {
    errors,
    params: {
      instructions,
      participants,
      participantsCount: participants.length,
      numQuestions,
      choiceCount: openEnded ? null : choiceCount,
      openEnded,
      difficulty,
      plausibility,
    },
  };
}

// ---------- Валидация обратной связи ----------

function validateFeedbackInput(body) {
  const errors = [];
  const rating = Math.round(Number(body && body.rating));
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    errors.push('Оценка должна быть от 1 до 5 звёзд');
  }
  const comment = typeof (body && body.comment) === 'string' ? body.comment.trim().slice(0, 500) : '';
  let aspects = Array.isArray(body && body.aspects) ? body.aspects : [];
  aspects = [...new Set(aspects.filter((a) => FEEDBACK_ASPECTS[a]))].slice(0, FEEDBACK_ASPECTS.length);
  return {
    errors,
    feedback: { rating, comment, aspects },
  };
}

module.exports = { normalizeQuiz, validateGenerateInput, validateFeedbackInput, ValidationError, DIFFICULTIES, FEEDBACK_ASPECTS, PLAUSIBILITY };