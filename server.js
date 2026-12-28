// QuizForge — сервер: Express + API + статика фронтенда.
const path = require('path');
const express = require('express');
const { initStore } = require('./src/db');
const routes = require('./src/routes');

async function main() {
  const store = await initStore();
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '8mb' }));

  app.get('/healthz', (req, res) => res.json({ ok: true, service: 'quizforge' }));

  app.use(express.static(path.join(__dirname, 'public')));
  app.use('/api', routes(store));
  app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Эндпоинт не найден' }));

  // Централизованная обработка ошибок (в т.ч. некорректный JSON в запросе)
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ ok: false, error: 'Некорректный запрос' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ ok: false, error: 'Слишком большой запрос' });
    }
    console.error('Unhandled error:', err && err.message);
    res.status(500).json({ ok: false, error: 'Внутренняя ошибка сервера' });
  });

  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`QuizForge запущен на порту ${port}`));
}

main().catch((e) => {
  console.error('Не удалось запустить сервер:', e);
  process.exit(1);
});
