/**
 * NETHGRAM — точка входа (запуск: node server.js).
 * Сначала загружает данные из PostgreSQL (если задан DATABASE_URL), потом стартует сервер из app.js.
 */
// Локальный запуск: переменные из файла .env рядом с проектом (он в .gitignore, в репозиторий не попадает).
// На Render .env нет — там переменные задаются в панели Environment.
try {
  const envText = require('fs').readFileSync(require('path').join(__dirname, '..', '.env'), 'utf8');
  for (const line of envText.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch (e) { /* файла нет — ничего страшного */ }

const storage = require('./storage');

storage.loadAll()
  .then(data => { global.__NETHGRAM_DATA = data; require('./app.js'); })
  .catch(e => {
    // Не стартуем с пустым состоянием: иначе первое же сохранение затёрло бы базу.
    console.error('\n❌ Не удалось загрузить данные из базы:', e.message);
    console.error('   Проверь переменную DATABASE_URL и что база доступна. Сервер остановлен.\n');
    process.exit(1);
  });
