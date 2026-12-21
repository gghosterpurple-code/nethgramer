/**
 * Фото из сообщений хранятся отдельно от переписки.
 *
 * Раньше картинка лежала прямо в тексте сообщения (data:image/...;base64) — вся переписка с фото
 * держалась в оперативной памяти и целиком переписывалась в строки при каждом сохранении.
 * На бесплатном Render (512 МБ) от этого сервер падал с «Out of memory».
 *
 * Теперь при отправке фото картинка уходит в таблицу nethgram_media (или папку DATA_DIR/media
 * без базы), а в сообщении остаётся короткая ссылка /media/<id>. Картинки отдаются по HTTP
 * и кэшируются браузером навсегда (id — хэш содержимого, одинаковые фото хранятся один раз).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIN_TEXT = 4000;                 // текст короче — точно без картинки, не разбираем
const MIMES = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
// видео — только для историй (загружаются через POST /media/upload, см. storeBuffer)
const VIDEO_MIMES = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };
const ALL_MIMES = { ...MIMES, ...VIDEO_MIMES };
const CACHE_MAX = 24 * 1024 * 1024;    // горячие картинки в памяти, не больше 24 МБ
const ID_RE = /^[a-f0-9]{32}$/;

module.exports = function createMedia({ storage, dataDir }) {
  const usesDb = storage.usesDb;
  const dir = path.join(dataDir, 'media');
  const pending = new Map();           // id -> { mime, buf } — ещё не записаны
  const cache = new Map();             // id -> { mime, buf } — LRU
  let cacheBytes = 0;
  let tableReady = null;
  let writing = null;

  function ensureTable() {
    if (!usesDb) { try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {} return Promise.resolve(); }
    if (!tableReady) tableReady = storage.getPool().query(`CREATE TABLE IF NOT EXISTS nethgram_media (
        id text PRIMARY KEY, mime text NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`)
      .catch(e => { tableReady = null; throw e; });
    return tableReady;
  }

  function remember(id, rec) {
    if (cache.has(id)) { cache.delete(id); cache.set(id, rec); return; }
    if (rec.buf.length > CACHE_MAX / 4) return;
    cache.set(id, rec); cacheBytes += rec.buf.length;
    for (const [k, v] of cache) { if (cacheBytes <= CACHE_MAX) break; cache.delete(k); cacheBytes -= v.buf.length; }
  }

  async function writeOne(id, rec) {
    await ensureTable();
    if (usesDb) {
      await storage.getPool().query('INSERT INTO nethgram_media (id, mime, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING', [id, rec.mime, rec.buf]);
    } else {
      const f = path.join(dir, id + '.' + (ALL_MIMES[rec.mime] || 'bin'));
      if (!fs.existsSync(f)) { fs.writeFileSync(f + '.tmp', rec.buf); fs.renameSync(f + '.tmp', f); }
    }
  }

  /** Записать всё, что ждёт записи (по одной картинке, чтобы не держать лишнего в памяти) */
  function flush() {
    if (writing) return writing;
    writing = (async () => {
      let fails = 0;
      while (pending.size && fails < 3) {
        const [id, rec] = pending.entries().next().value;
        try { await writeOne(id, rec); pending.delete(id); remember(id, rec); fails = 0; }
        catch (e) { fails++; console.error('[media] не удалось сохранить фото:', e.message); await new Promise(r => setTimeout(r, 2000 * fails)); }
      }
      if (pending.size) setTimeout(flush, 30000).unref();   // база недоступна — повторим позже
    })().finally(() => { writing = null; });
    return writing;
  }

  /**
   * Если в тексте сообщения фото в base64 — сохраняет его отдельно и возвращает текст со ссылкой.
   * Иначе возвращает текст без изменений.
   */
  /** data:image/...;base64 → сохранить отдельно и вернуть ссылку /media/<id>; null — если это не картинка */
  function storeDataUrl(dataUrl) {
    if (typeof dataUrl !== 'string') return null;
    const m = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(dataUrl);
    const mime = m && m[1].toLowerCase();
    if (!mime || !MIMES[mime]) return null;                 // svg и прочее не выносим
    const buf = Buffer.from(dataUrl.slice(m[0].length), 'base64');
    if (buf.length < 64) return null;
    const id = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 32);
    if (!cache.has(id) && !pending.has(id)) pending.set(id, { mime: mime === 'image/jpg' ? 'image/jpeg' : mime, buf });
    flush();
    return '/media/' + id;
  }

  /** Готовый файл (фото или видео истории) → сохранить и вернуть ссылку /media/<id>; null — если тип не подходит */
  function storeBuffer(buf, mime) {
    mime = String(mime || '').toLowerCase().split(';')[0].trim();
    if (mime === 'image/jpg') mime = 'image/jpeg';
    if (!ALL_MIMES[mime] || !Buffer.isBuffer(buf) || buf.length < 64) return null;
    const id = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 32);
    if (!cache.has(id) && !pending.has(id)) pending.set(id, { mime, buf });
    flush();
    return '/media/' + id;
  }

  function extractText(text) {
    if (typeof text !== 'string' || text.length < MIN_TEXT || text.charCodeAt(0) !== 123 || text.indexOf('"isPhoto"') === -1) return text;
    let d;
    try { d = JSON.parse(text); } catch (e) { return text; }
    if (!d || d.isPhoto !== true || typeof d.dataUrl !== 'string') return text;
    const url = storeDataUrl(d.dataUrl);
    if (!url) return text;
    d.dataUrl = url;
    return JSON.stringify(d);
  }

  async function load(id) {
    if (pending.has(id)) return pending.get(id);
    if (cache.has(id)) { const r = cache.get(id); remember(id, r); return r; }
    await ensureTable();
    let rec = null;
    if (usesDb) {
      const r = await storage.getPool().query('SELECT mime, data FROM nethgram_media WHERE id = $1', [id]);
      if (r.rows.length) rec = { mime: r.rows[0].mime, buf: r.rows[0].data };
    } else {
      for (const [mime, ext] of Object.entries(ALL_MIMES)) {
        const f = path.join(dir, id + '.' + ext);
        if (fs.existsSync(f)) { rec = { mime, buf: fs.readFileSync(f) }; break; }
      }
    }
    if (rec) remember(id, rec);
    return rec;
  }

  /** HTTP GET /media/<id> */
  async function serve(req, res, id) {
    if (!ID_RE.test(id)) { res.writeHead(404); res.end(); return; }
    try {
      const rec = await load(id);
      if (!rec) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
      if (req.headers['if-none-match'] === '"' + id + '"') { res.writeHead(304); res.end(); return; }
      const head = { 'Content-Type': rec.mime, ETag: '"' + id + '"', 'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff',
        'Access-Control-Allow-Origin': '*' };
      // видео в плеере просит файл кусками (Range) — без этого нельзя перематывать
      const rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (rg && (rg[1] || rg[2])) {
        const size = rec.buf.length;
        let a = rg[1] ? Number(rg[1]) : size - Number(rg[2]), b = rg[1] && rg[2] ? Number(rg[2]) : size - 1;
        a = Math.max(0, a); b = Math.min(size - 1, b);
        if (a > b) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); res.end(); return; }
        res.writeHead(206, { ...head, 'Content-Range': 'bytes ' + a + '-' + b + '/' + size, 'Content-Length': b - a + 1 });
        res.end(req.method === 'HEAD' ? undefined : rec.buf.subarray(a, b + 1));
        return;
      }
      res.writeHead(200, { ...head, 'Content-Length': rec.buf.length });
      res.end(req.method === 'HEAD' ? undefined : rec.buf);
    } catch (e) {
      console.error('[media] ошибка чтения:', e.message);
      res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('try later');
    }
  }

  /**
   * Разовый перенос старых фото из переписки. Идёт по одному сообщению и ждёт записи,
   * чтобы не раздувать память. onChange вызывается, когда что-то перенесено (сохранить переписку).
   */
  async function migrate(messages, onChange) {
    let moved = 0, bytes = 0;
    for (const list of messages.values()) {
      for (const m of list || []) {
        if (!m || typeof m.text !== 'string' || m.text.length < MIN_TEXT) continue;
        const before = m.text.length;
        const t = extractText(m.text);
        if (t === m.text) continue;
        await flush();
        if (pending.size) return console.error('[media] перенос фото прерван: база недоступна, продолжу после перезапуска'), moved && onChange();
        m.text = t; moved++; bytes += before - t.length;
        if (moved % 50 === 0) { onChange(); await new Promise(r => setTimeout(r, 200)); }
      }
    }
    if (moved) { console.log('[media] перенесено фото из переписки: ' + moved + ' (' + Math.round(bytes / 1048576) + ' МБ освобождено)'); onChange(); }
  }

  return { extractText, storeDataUrl, storeBuffer, isUrl: v => typeof v === 'string' && /^\/media\/[a-f0-9]{32}$/.test(v), serve, migrate, flush, stats: () => ({ pending: pending.size, cached: cache.size, cacheMB: Math.round(cacheBytes / 1048576) }) };
};
