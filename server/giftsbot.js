/**
 * Gifts — официальный бот подарков Nethgram.
 * Покупка подарков из магазина оптом (не больше 30% тиража за раз и в сутки на человека)
 * и уведомления о новых подарках. Кнопки бота приходят в сообщении полем kb.
 */
const BOT_ID = 'bot_gifts', BOT_NAME = 'Gifts';
const BULK_SHARE = 0.30;                       // за раз — не больше 30% тиража
const QTY_STEPS = [1, 3, 5, 10, 15, 25, 50];   // кнопки количества
// Подарки, о которых бот расскажет при первом запуске (вышли вместе с ботом)
const LAUNCH_NEW = ['mittens', 'new_year_sock', 'santa_hat'];

module.exports = function createGiftsBot(d) {
  const { users, GIFT_DEFS, giftStock, userGifts, store } = d;
  if (!store.muted) store.muted = [];
  if (!store.daily) store.daily = {};
  const fmt = n => Math.round(n).toLocaleString('ru-RU');
  const defOf = id => GIFT_DEFS.find(g => g.id === id);
  const sellable = () => GIFT_DEFS.filter(g => !g.hidden && !g.adminOnly);
  const stockOf = def => def.limited ? Math.max(0, giftStock.get(def.id) || 0) : Infinity;
  const inShop = def => !d.globalSoldOut() && stockOf(def) > 0;
  const today = () => new Date().toISOString().slice(0, 10);
  const capOf = def => def.limited ? Math.max(1, Math.floor((def.stock || 0) * BULK_SHARE)) : 100;
  const boughtToday = (uid, id) => { const r = store.daily[uid]; return r && r.day === today() ? (r.n[id] || 0) : 0; };
  /** Сколько ещё можно купить за раз: 30% тиража, минус купленное сегодня, но не больше остатка */
  const maxNow = (uid, def) => Math.max(0, Math.min(capOf(def) - (d.noDailyLimit(uid) ? 0 : boughtToday(uid, def.id)), stockOf(def)));

  function say(uid, text, extra) {
    const u = users.get(uid); if (!u) return null;
    const m = { ...d.botReply(BOT_ID, text), ...extra };
    d.pushBotMsg(d.chatKey(uid, BOT_ID), m);
    d.safeSend(u.ws, { type:'message', chatWith:BOT_ID, message:m });
    return m;
  }

  function menu(uid) {
    const list = sellable().filter(inShop).sort((a, b) => a.price - b.price);
    const muted = store.muted.includes(uid);
    const kb = [];
    for (let i = 0; i < list.length; i += 2)
      kb.push(list.slice(i, i + 2).map(g => ({ text:g.name + ' · ' + fmt(g.price) + ' ⭐', data:'g:' + g.id })));
    kb.push([{ text:muted ? '🔕 Уведомления выключены' : '🔔 Уведомления о новинках', data:'mute' }]);
    say(uid, list.length
      ? 'Официальный бот подарков Nethgram.\n\nЗдесь можно купить подарки из магазина оптом — до 30% тиража за раз. Выберите подарок:'
      : 'Сейчас в магазине нет подарков. Я напишу, когда выйдет новый.', { kb });
  }

  function card(uid, def) {
    if (!def || !sellable().includes(def)) return say(uid, 'Подарок не найден', { kb:[[{ text:'‹ Все подарки', data:'menu' }]] });
    if (!inShop(def)) return say(uid, def.name + ' распродан', { kb:[[{ text:'‹ Все подарки', data:'menu' }]], gbGift:def.id });
    const max = maxNow(uid, def), cap = capOf(def);
    const steps = QTY_STEPS.filter(n => n < max);
    if (max > 0) steps.push(max);
    const kb = [];
    const btns = steps.map(n => ({ text:'×' + n + ' · ' + fmt(n * def.price) + ' ⭐', data:'b:' + def.id + ':' + n,
                                   confirm:'Купить ' + n + ' × ' + def.name + ' за ' + fmt(n * def.price) + ' ⭐?' }));
    for (let i = 0; i < btns.length; i += 2) kb.push(btns.slice(i, i + 2));
    kb.push([{ text:'‹ Все подарки', data:'menu' }]);
    const left = def.limited ? 'Осталось ' + fmt(stockOf(def)) + ' из ' + fmt(def.stock) : 'Без ограничения тиража';
    const limit = max > 0 ? 'За раз можно купить до ' + max + ' шт.' + (max < cap && def.limited && !d.noDailyLimit(uid) && boughtToday(uid, def.id) ? ' (сегодня уже куплено ' + boughtToday(uid, def.id) + ' из ' + cap + ')' : '')
                          : 'Сегодня лимит исчерпан: ' + cap + ' шт. (30% тиража). Приходите завтра';
    say(uid, def.name + ' — ' + fmt(def.price) + ' ⭐ за штуку\n' + left + '\n' + limit, { kb, gbGift:def.id });
  }

  function buy(uid, def, n) {
    if (!def || !sellable().includes(def)) return say(uid, 'Подарок не найден');
    if (!inShop(def)) return card(uid, def);
    const max = maxNow(uid, def);
    n = Math.floor(n);
    if (!(n >= 1)) return;
    if (n > max) return say(uid, max ? 'Можно купить не больше ' + max + ' шт. за раз' : 'Лимит на сегодня исчерпан', { kb:[[{ text:'‹ Назад', data:'g:' + def.id }]] });
    const total = n * def.price;
    if (!d.trySpendStars(uid, total, 'gift')) return say(uid, 'Недостаточно звёзд: нужно ' + fmt(total) + ' ⭐', { kb:[[{ text:'‹ Назад', data:'g:' + def.id }]] });
    if (def.limited) {
      const left = stockOf(def) - n;
      giftStock.set(def.id, left);
      d.broadcastAll(null, { type:'stock_update', giftId:def.id, stock:left });
    }
    const r = store.daily[uid] && store.daily[uid].day === today() ? store.daily[uid] : (store.daily[uid] = { day:today(), n:{} });
    r.n[def.id] = (r.n[def.id] || 0) + n;
    if (!userGifts.has(uid)) userGifts.set(uid, []);
    const list = userGifts.get(uid), u = users.get(uid), now = Date.now();
    for (let i = 0; i < n; i++) {
      const g = { giftId:def.id, giftName:def.name, giftPrice:def.price, fromId:BOT_ID, fromName:BOT_NAME, msg:'', ts:now + i };
      d.pushGiftUnique(list, g);
      d.safeSend(u && u.ws, { type:'gift_delivered', toId:uid, gift:g });
    }
    d.safeSend(u && u.ws, d.starsSyncMsg(uid));
    d.scheduleSave();
    say(uid, '✅ Куплено ' + n + ' × ' + def.name + ' за ' + fmt(total) + ' ⭐\nПодарки уже в вашем профиле.',
      { kb:[[{ text:'Купить ещё', data:'g:' + def.id }, { text:'‹ Все подарки', data:'menu' }]], gbGift:def.id });
  }

  /** Нажатие кнопки под сообщением бота */
  function callback(uid, data) {
    data = String(data || '');
    if (data === 'menu') return menu(uid);
    if (data === 'mute') {
      const i = store.muted.indexOf(uid);
      if (i === -1) store.muted.push(uid); else store.muted.splice(i, 1);
      d.scheduleSave();
      return say(uid, i === -1 ? '🔕 Уведомления о новых подарках выключены' : '🔔 Буду сообщать о новых подарках', { kb:[[{ text:'‹ Все подарки', data:'menu' }]] });
    }
    const [k, id, n] = data.split(':');
    if (k === 'g') return card(uid, defOf(id));
    if (k === 'b') return buy(uid, defOf(id), Number(n));
  }

  /** Новые подарки в магазине — сообщаем всем, кто не выключил уведомления */
  function checkNewGifts() {
    const ids = sellable().map(g => g.id);
    if (!Array.isArray(store.known)) store.known = ids.filter(id => !LAUNCH_NEW.includes(id));
    const fresh = sellable().filter(g => !store.known.includes(g.id));
    if (!fresh.length) return;
    store.known.push(...fresh.map(g => g.id));
    d.scheduleSave();
    const text = (fresh.length === 1 ? '🆕 Новый подарок в магазине: ' : '🆕 Новые подарки в магазине: ') +
      fresh.map(g => g.name + ' — ' + fmt(g.price) + ' ⭐' + (g.limited ? ', тираж ' + fmt(g.stock) : '')).join('\n') +
      '\n\nУспейте купить, пока не разобрали.';
    const kb = fresh.map(g => [{ text:'Купить ' + g.name, data:'g:' + g.id }]);
    for (const uid of users.keys()) {
      if (store.muted.includes(uid)) continue;
      const u = users.get(uid);
      const m = say(uid, text, { kb, gbGift:fresh[0].id });
      if (!m) continue;
      d.safeSend(u.ws, { type:'new_message_notify', fromId:BOT_ID, fromName:BOT_NAME, text:fresh.map(g => '🆕 ' + g.name).join(', ') });
      d.pushNotify(uid, { id:m.id, chatId:BOT_ID, title:BOT_NAME, text, ts:m.ts });
    }
  }

  return {
    BOT_ID,
    /** Сообщение пользователя боту: любое — показать меню */
    onMessage(uid, text) { setTimeout(() => menu(uid), 400); },
    handle(uid, msg) {
      if (!msg || msg.type !== 'gb_cb') return false;
      if (uid) callback(uid, msg.data);
      return true;
    },
    checkNewGifts,
  };
};
