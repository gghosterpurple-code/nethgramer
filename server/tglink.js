/**
 * Привязка аккаунта Nethgram к Telegram-боту: коды входа приходят в Telegram.
 *
 * Включается переменной окружения TELEGRAM_BOT_TOKEN (токен от @BotFather).
 * Бот работает через long polling (getUpdates), публичный адрес/вебхук не нужен.
 *
 * Привязка: в настройках Nethgram → «Telegram» сервер выдаёт одноразовую ссылку
 * t.me/<бот>?start=<токен> (живёт 10 минут). Человек жмёт «Start» — бот получает
 * «/start <токен>» и запоминает chat_id у аккаунта (user.tgChatId).
 */
const crypto = require('crypto');

const LINK_TTL = 10 * 60 * 1000;
const CODE_COOLDOWN = 30 * 1000;   // не чаще одного кода в Telegram на номер за 30 с (защита от спама)

module.exports = function createTgLink(d) {
  const { users, scheduleSave, sendToUser } = d;
  const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const api = String(process.env.TELEGRAM_API || 'https://api.telegram.org').replace(/\/+$/, '');
  const linkTokens = new Map();   // token -> { uid, exp }
  const lastCode = new Map();     // uid -> ts
  const approvals = new Map();    // id -> { uid, exp, cb, chatId, msgId } — запросы «это вы входите?»
  let botName = '';
  let offset = 0;
  let stopped = false;

  const enabled = () => !!token && !!botName;

  async function call(method, params, timeoutMs) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs || 15000);
    try {
      const r = await fetch(api + '/bot' + token + '/' + method, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params || {}), signal: ctl.signal,
      });
      const j = await r.json().catch(() => null);
      return j && j.ok ? j.result : null;
    } catch (e) {
      return null;
    } finally {
      clearTimeout(t);
    }
  }
  const say = (chatId, text) => call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true });
  const esc = s => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  const accLabel = u => esc(u.name || 'аккаунт') + (u.username ? ' (@' + esc(u.username) + ')' : '');

  function status(u) {
    return { type: 'tg_link', enabled: enabled(), bot: botName, linked: !!(u && u.tgChatId), tgName: (u && u.tgName) || '' };
  }

  async function onCallback(q) {
    const m = /^(ok|no):([0-9a-f]{16})$/.exec(q.data || '');
    const rec = m && approvals.get(m[2]);
    const u = rec && users.get(rec.uid);
    // нажать может только владелец привязанного Telegram и только пока запрос живой
    if (!rec || !u || rec.exp < Date.now() || !q.from || q.from.id !== u.tgChatId) {
      await call('answerCallbackQuery', { callback_query_id: q.id, text: 'Запрос устарел' });
      if (q.message) call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
      return;
    }
    approvals.delete(m[2]);
    const ok = m[1] === 'ok';
    try { rec.cb(ok); } catch (e) { /* сокет уже закрыт */ }
    await call('answerCallbackQuery', { callback_query_id: q.id, text: ok ? 'Вход подтверждён' : 'Вход отклонён' });
    await call('editMessageText', { chat_id: rec.chatId, message_id: rec.msgId, parse_mode: 'HTML',
      text: ok ? '✅ Вход в Nethgram <b>' + accLabel(u) + '</b> подтверждён.'
               : '❌ Вход в Nethgram <b>' + accLabel(u) + '</b> отклонён.\n\nЕсли это были не вы — никому не сообщайте коды из этого чата.' });
  }

  async function onUpdate(upd) {
    if (upd.callback_query) return onCallback(upd.callback_query);
    const m = upd.message;
    if (!m || !m.chat || m.chat.type !== 'private' || typeof m.text !== 'string') return;
    const chatId = m.chat.id;
    const text = m.text.trim();
    const from = m.from || {};
    const tgName = from.username ? '@' + from.username : [from.first_name, from.last_name].filter(Boolean).join(' ').slice(0, 64);

    const start = /^\/start(?:@\w+)?(?:\s+([A-Za-z0-9_-]{8,64}))?$/.exec(text);
    if (start && start[1]) {
      const rec = linkTokens.get(start[1]);
      linkTokens.delete(start[1]);
      const u = rec && rec.exp > Date.now() ? users.get(rec.uid) : null;
      if (!u) { await say(chatId, 'Ссылка устарела. Откройте Nethgram → Настройки → Telegram и нажмите «Привязать» ещё раз.'); return; }
      u.tgChatId = chatId;
      u.tgName = tgName;
      scheduleSave();
      sendToUser(u.id, status(u));
      await say(chatId, '✅ Аккаунт Nethgram <b>' + accLabel(u) + '</b> привязан.\n\nТеперь коды входа будут приходить сюда. Никому их не сообщайте.\n\nОтвязать: /unlink');
      return;
    }
    if (/^\/unlink(?:@\w+)?$/.test(text)) {
      let n = 0;
      for (const u of users.values()) {
        if (u.tgChatId !== chatId) continue;
        delete u.tgChatId; delete u.tgName; n++;
        sendToUser(u.id, status(u));
      }
      if (n) scheduleSave();
      await say(chatId, n ? 'Аккаунт отвязан. Коды входа снова будут приходить в приложение.' : 'К этому Telegram не привязан ни один аккаунт.');
      return;
    }
    const mine = [...users.values()].filter(u => u.tgChatId === chatId);
    await say(chatId, mine.length
      ? 'Привязан аккаунт: <b>' + mine.map(accLabel).join(', ') + '</b>.\nСюда приходят коды входа в Nethgram.\n\nОтвязать: /unlink'
      : 'Это бот кодов входа Nethgram.\n\nЧтобы привязать аккаунт: откройте Nethgram → Настройки → <b>Telegram</b> → «Привязать».');
  }

  async function poll() {
    while (!stopped) {
      const res = await call('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, 60000);
      if (!res) { await new Promise(r => setTimeout(r, 5000)); continue; }
      for (const upd of res) {
        offset = Math.max(offset, upd.update_id + 1);
        try { await onUpdate(upd); } catch (e) { console.error('[tglink] update error:', e.message); }
      }
    }
  }

  async function start() {
    if (!token) { console.log('[tglink] TELEGRAM_BOT_TOKEN не задан — привязка Telegram выключена'); return; }
    for (let i = 0; i < 5 && !botName; i++) {
      const me = await call('getMe');
      if (me && me.username) botName = me.username;
      else await new Promise(r => setTimeout(r, 3000));
    }
    if (!botName) { console.error('[tglink] не удалось подключиться к боту — проверьте TELEGRAM_BOT_TOKEN'); return; }
    // вебхук мешает getUpdates — снимаем, если остался
    await call('deleteWebhook', { drop_pending_updates: false });
    call('setMyCommands', { commands: [
      { command: 'start', description: 'Какой аккаунт привязан' },
      { command: 'unlink', description: 'Отвязать аккаунт Nethgram' },
    ] });
    call('setMyDescription', { description: 'Бот кодов входа Nethgram. Привязка: Nethgram → Настройки → Telegram → «Привязать».' });
    console.log('[tglink] бот @' + botName + ' подключён');
    poll();
  }

  // чистим просроченные ссылки
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of linkTokens) if (v.exp < now) linkTokens.delete(k);
    for (const [k, v] of approvals) if (v.exp < now) {
      approvals.delete(k);
      call('editMessageText', { chat_id: v.chatId, message_id: v.msgId, text: 'Запрос на вход истёк.' });
    }
  }, 60000).unref();

  return {
    start,
    stop() { stopped = true; },
    enabled,
    /** У аккаунта привязан Telegram и бот работает */
    linked: u => enabled() && !!(u && u.tgChatId),
    /** Отправить код входа. true — ушёл в Telegram */
    async sendCode(u, code, force) {
      if (!enabled() || !u || !u.tgChatId) return false;
      const now = Date.now();
      if (!force && now - (lastCode.get(u.id) || 0) < CODE_COOLDOWN) return 'cooldown';
      lastCode.set(u.id, now);
      const ok = await say(u.tgChatId, 'Код входа в Nethgram: <b>' + esc(code) + '</b>\n\nНикому не сообщайте этот код, даже если человек представляется сотрудником Nethgram.\n\nПосле ввода кода здесь появится запрос на вход — подтвердите его. Если вы не входили, нажмите «Нет».');
      if (!ok) lastCode.delete(u.id);
      return !!ok;
    },
    botName: () => botName,
    /**
     * Спросить в Telegram «это вы входите?» с кнопками. cb(true|false) — когда человек нажал.
     * Возвращает true, если запрос дошёл до Telegram.
     */
    async askLogin(u, cb) {
      if (!enabled() || !u || !u.tgChatId) return false;
      for (const [k, v] of approvals) if (v.uid === u.id) {
        approvals.delete(k);
        call('editMessageText', { chat_id: v.chatId, message_id: v.msgId, text: 'Этот запрос заменён новым.' });
      }
      const id = crypto.randomBytes(8).toString('hex');
      const when = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      const res = await call('sendMessage', { chat_id: u.tgChatId, parse_mode: 'HTML',
        text: '🔐 <b>Вход в Nethgram</b>\n\nКто-то вводит код для аккаунта <b>' + accLabel(u) + '</b> (' + when + ' МСК).\n\nЭто вы?',
        reply_markup: { inline_keyboard: [[{ text: '✅ Да, это я', callback_data: 'ok:' + id }, { text: '❌ Нет', callback_data: 'no:' + id }]] } });
      if (!res || !res.message_id) return false;
      approvals.set(id, { uid: u.id, exp: Date.now() + 5 * 60 * 1000, cb, chatId: u.tgChatId, msgId: res.message_id });
      return true;
    },
    handle(uid, msg, send) {
      const t = msg && msg.type;
      if (t !== 'tg_link_status' && t !== 'tg_link_start' && t !== 'tg_unlink') return false;
      const u = uid && users.get(uid);
      if (!u) return true;
      if (t === 'tg_link_status') { send(status(u)); return true; }
      if (!enabled()) { send({ type: 'tg_link_error', text: 'Привязка Telegram пока не настроена на сервере' }); return true; }
      if (t === 'tg_link_start') {
        for (const [k, v] of linkTokens) if (v.uid === uid) linkTokens.delete(k);
        const tok = crypto.randomBytes(12).toString('hex');
        linkTokens.set(tok, { uid, exp: Date.now() + LINK_TTL });
        send({ type: 'tg_link_url', url: 'https://t.me/' + botName + '?start=' + tok, bot: botName });
        return true;
      }
      // tg_unlink
      const chatId = u.tgChatId;
      delete u.tgChatId; delete u.tgName;
      scheduleSave();
      send(status(u));
      if (chatId) say(chatId, 'Аккаунт Nethgram <b>' + accLabel(u) + '</b> отвязан. Коды входа сюда больше не придут.');
      return true;
    },
  };
};
