/**
 * Пользовательские стикеры: создание из картинки, «Мои стикеры», сохранение чужих стикеров.
 * Картинка (webp/png, 512×512) хранится на сервере и отдаётся по /ustickers/<id>.webp,
 * в сообщении — только ссылка: { isSticker:true, ustk:<id>, stickerName }.
 */
const crypto = require('crypto');

const MAX_BYTES  = 160 * 1024;   // одна картинка
const MAX_PACK   = 200;          // стикеров в «Моих стикерах»
const MAX_OWN    = 300;          // создано одним человеком всего
const COOLDOWN   = 1500;         // мс между созданиями
const DATA_RE    = /^data:image\/(webp|png);base64,([A-Za-z0-9+/]+=*)$/;

module.exports = function createStickers(d) {
  const { users, store, packs } = d;   // store: Map id -> {id, owner, mime, data(base64), emoji, ts}; packs: Map uid -> [id]
  const lastCreate = new Map();
  const cleanEmoji = e => String(e || '').trim().slice(0, 16);
  const packOf = uid => packs.get(uid) || [];
  const view = id => { const s = store.get(id); return s ? { id, emoji:s.emoji || '', mine:false } : null; };
  const listMsg = uid => ({ type:'stickers_mine', stickers:packOf(uid).map(id => {
    const v = view(id); if (v) v.mine = store.get(id).owner === uid; return v; }).filter(Boolean) });

  function create(uid, msg, send) {
    const now = Date.now();
    if (now - (lastCreate.get(uid) || 0) < COOLDOWN) return send({ type:'sticker_error', text:'Слишком часто. Подождите секунду' });
    const m = DATA_RE.exec(String(msg.data || ''));
    if (!m) return send({ type:'sticker_error', text:'Нужна картинка PNG или WEBP' });
    const bytes = Math.floor(m[2].length * 3 / 4);
    if (bytes > MAX_BYTES) return send({ type:'sticker_error', text:'Картинка слишком большая' });
    const pack = packOf(uid);
    if (pack.length >= MAX_PACK) return send({ type:'sticker_error', text:'В «Моих стикерах» уже ' + MAX_PACK + ' — удалите лишние' });
    let own = 0; for (const s of store.values()) if (s.owner === uid) own++;
    if (own >= MAX_OWN) return send({ type:'sticker_error', text:'Достигнут лимит созданных стикеров' });
    lastCreate.set(uid, now);
    const id = 'u' + crypto.randomBytes(6).toString('hex');
    store.set(id, { id, owner:uid, mime:'image/' + m[1], data:m[2], emoji:cleanEmoji(msg.emoji), ts:now });
    packs.set(uid, [id, ...pack]);
    d.scheduleSave();
    send({ type:'sticker_created', id });
    send(listMsg(uid));
  }

  function add(uid, id, send) {
    if (!store.has(id)) return send({ type:'sticker_error', text:'Стикер не найден' });
    const pack = packOf(uid);
    if (pack.includes(id)) return send({ type:'sticker_added', id, already:true });
    if (pack.length >= MAX_PACK) return send({ type:'sticker_error', text:'В «Моих стикерах» уже ' + MAX_PACK + ' — удалите лишние' });
    packs.set(uid, [id, ...pack]);
    d.scheduleSave();
    send({ type:'sticker_added', id });
    send(listMsg(uid));
  }

  function remove(uid, id, send) {
    packs.set(uid, packOf(uid).filter(x => x !== id));
    d.scheduleSave();
    send(listMsg(uid));
  }

  return {
    handle(uid, msg, send) {
      const t = msg && msg.type;
      if (t !== 'stickers_get' && t !== 'sticker_create' && t !== 'sticker_add' && t !== 'sticker_remove') return false;
      if (!uid) return true;
      if (t === 'stickers_get') send(listMsg(uid));
      else if (t === 'sticker_create') create(uid, msg, send);
      else if (t === 'sticker_add') add(uid, String(msg.id || ''), send);
      else remove(uid, String(msg.id || ''), send);
      return true;
    },
    /** GET /ustickers/<id>.webp */
    serve(reqPath, res) {
      const m = /^\/ustickers\/(u[0-9a-f]{12})\.(?:webp|png)$/.exec(reqPath);
      if (!m) return false;
      const s = store.get(m[1]);
      if (!s) { res.writeHead(404); res.end('Not found'); return true; }
      res.writeHead(200, { 'Content-Type':s.mime || 'image/webp', 'Cache-Control':'public,max-age=31536000,immutable' });
      res.end(Buffer.from(s.data, 'base64'));
      return true;
    },
  };
};
