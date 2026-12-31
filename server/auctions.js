/**
 * Аукционы подарков — как в Telegram.
 *
 * Лимитированный подарок продаётся раундами: один раунд — один подарок с номером (№1, №2, …).
 * Его получает самая большая ставка раунда. Остальные ставки сами переходят в следующий раунд.
 * Раундов столько же, сколько подарков. Ставку можно только повышать, звёзды списываются сразу. Если в последнюю минуту раунда ставка
 * попадает в число победителей, раунд продлевается (защита от «снайперов»). Кто так и не выиграл —
 * получает свои звёзды обратно после окончания аукциона.
 *
 * Хранилище: store.list = [auction], store.seeded = { key: true } (разовые аукционы, заведённые в коде).
 * auction = { id, giftId, giftName, total, rounds, roundMs, minBid, startAt, status, round, roundEndAt,
 *             left, bids: { uid: { amount, ts } }, winners: [{ uid, amount, round, num, ts }] }
 */
'use strict';

const SNIPE_MS = 60e3;          // ставка в последнюю минуту продлевает раунд до минуты
const MIN_STEP = 1;             // на сколько как минимум нужно повысить свою ставку
const KEEP_DONE_MS = 7 * 86400e3; // завершённые аукционы показываем ещё неделю
const MAX_BID = 1e9;

module.exports = function createAuctions(d) {
  const { users, userGifts, GIFT_DEFS, store, trySpendStars, addStarsTo, econFor, starsSyncMsg, botNotify,
          genId, safeSend, isSocketOpen, scheduleSave } = d;
  if (!Array.isArray(store.list)) store.list = [];
  if (!store.seeded || typeof store.seeded !== 'object') store.seeded = {};

  const now = () => Date.now();
  const fmt = n => Number(n).toLocaleString('ru-RU');
  const nameOf = uid => { const u = users.get(uid); return (u && u.name) || 'Пользователь'; };
  const defOf = id => GIFT_DEFS.find(x => x.id === id);
  const live = a => a.status === 'active' || a.status === 'scheduled';

  /** Ставки по убыванию: больше сумма — выше; при равной сумме выше тот, кто поставил раньше */
  function ranked(a) {
    return Object.entries(a.bids).map(([uid, b]) => ({ uid, amount:b.amount, ts:b.ts }))
      .sort((x, y) => y.amount - x.amount || x.ts - y.ts);
  }
  /** Сколько подарков разыгрывается в текущем раунде — всегда один, пока они не кончились */
  const perRound = a => (a.left > 0 ? 1 : 0);
  /** Раундов ровно столько, сколько подарков (старые аукционы с несколькими победителями за раунд приводим к этому) */
  function fixRounds(a) {
    if (!live(a)) return;
    const r = (a.status === 'active' ? a.round - 1 : 0) + a.left;
    if (a.rounds !== r) a.rounds = r;
  }
  /** Минимальная ставка, с которой сейчас попадаешь в победители раунда */
  function minToWin(a, list) {
    const k = perRound(a);
    if (!k) return null;
    list = list || ranked(a);
    return list.length < k ? a.minBid : Math.max(a.minBid, list[k - 1].amount + MIN_STEP);
  }

  function view(a, uid) {
    const list = ranked(a), k = perRound(a);
    const myIdx = uid ? list.findIndex(x => x.uid === uid) : -1;
    const mine = myIdx >= 0 ? list[myIdx] : null;
    return {
      id:a.id, giftId:a.giftId, giftName:a.giftName, total:a.total, left:a.left, rounds:a.rounds, round:a.round,
      roundMs:a.roundMs, roundEndAt:a.roundEndAt, nextNum:a.nextNum, startAt:a.startAt, endedAt:a.endedAt || null, status:a.status,
      minBid:a.minBid, perRound:k, minToWin:a.status === 'done' ? null : minToWin(a, list), bidders:list.length,
      top:list.slice(0, 20).map((x, i) => ({ place:i + 1, name:nameOf(x.uid), amount:x.amount, me:x.uid === uid, win:i < k })),
      myBid:mine ? mine.amount : 0, myPlace:mine ? myIdx + 1 : 0, myWinning:!!mine && myIdx < k,
      myWins:a.winners.filter(w => w.uid === uid).map(w => ({ num:w.num, amount:w.amount, round:w.round })),
      winners:a.winners.slice(-50).reverse().map(w => ({ name:nameOf(w.uid), amount:w.amount, round:w.round, num:w.num, me:w.uid === uid })),
    };
  }
  const visible = () => store.list.filter(a => live(a) || (a.endedAt && now() - a.endedAt < KEEP_DONE_MS));
  const listFor = uid => visible().map(a => view(a, uid));

  // Полный список ставок нужен только зрителям. Личные уведомления идут отдельно.
  let pushTimer = null;
  function pushAll() {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      for (const [uid, u] of users) if (u?.ws?.auctionOpen && isSocketOpen(u.ws)) safeSend(u.ws, { type:'auctions', list:listFor(uid) });
    }, 400);
  }
  function tell(uid, obj) { const u = users.get(uid); if (u && isSocketOpen(u.ws)) safeSend(u.ws, obj); }

  function create({ giftId, total, minBid, roundMin, startAt }) {
    const def = defOf(giftId);
    if (!def) throw new Error('Подарок не найден');
    const a = {
      id:genId(), giftId:def.id, giftName:def.name, total, left:total, rounds:total, roundMs:roundMin * 60e3, minBid,
      startAt:startAt || now(), status:'scheduled', round:0, roundEndAt:0, bids:{}, winners:[], nextNum:1,
    };
    store.list.push(a);
    tick();
    scheduleSave();
    pushAll();
    return a;
  }

  function start(a) {
    a.status = 'active'; a.round = 1; a.roundEndAt = a.startAt + a.roundMs;
    for (const [uid, u] of users) if (u && isSocketOpen(u.ws))
      safeSend(u.ws, { type:'auction_started', id:a.id, giftId:a.giftId, giftName:a.giftName, total:a.total, minBid:a.minBid });
  }

  function giveGift(a, w) {
    const ts = now() + (w.num || 0);
    const gift = { giftId:a.giftId, giftName:a.giftName, giftPrice:(defOf(a.giftId) || {}).price || a.minBid,
      fromId:'auction', fromName:'Аукцион Nethgram', msg:'', ts, auctionNum:w.num, auctionTotal:a.total, auctionPrice:w.amount };
    if (!userGifts.has(w.uid)) userGifts.set(w.uid, []);
    const list = userGifts.get(w.uid);
    while (list.some(x => String(x.ts) === String(gift.ts))) gift.ts++;
    list.push(gift);
    tell(w.uid, { type:'gift_delivered', toId:w.uid, gift });
    tell(w.uid, { type:'auction_won', id:a.id, giftId:a.giftId, giftName:a.giftName, num:w.num, amount:w.amount });
    botNotify(w.uid, '🔨 Вы выиграли аукцион: ' + a.giftName + ' №' + w.num + ' из ' + a.total + ' за ' + fmt(w.amount) + ' ⭐.\nПодарок уже в вашем профиле.');
  }

  function finish(a, why) {
    // кто не выиграл — получает ставку обратно
    for (const [uid, b] of Object.entries(a.bids)) {
      addStarsTo(uid, b.amount);
      econFor(uid, 'got', 'auction_refund', b.amount);
      tell(uid, starsSyncMsg(uid));
      botNotify(uid, '🔨 Аукцион «' + a.giftName + '» ' + (why === 'cancel' ? 'отменён' : 'завершён') +
        '. Ваша ставка ' + fmt(b.amount) + ' ⭐ не выиграла — звёзды вернулись на баланс.');
    }
    a.bids = {};
    a.status = 'done'; a.endedAt = now(); a.roundEndAt = 0;
    if (why === 'cancel') a.cancelled = true;
  }

  function endRound(a) {
    const k = perRound(a), list = ranked(a).slice(0, k);
    for (const x of list) {
      const w = { uid:x.uid, amount:x.amount, round:a.round, num:a.nextNum++, ts:now() };
      a.winners.push(w);
      delete a.bids[x.uid];
      a.left--;
      giveGift(a, w);
    }
    if (a.left <= 0) { finish(a, 'done'); return; }
    a.round++;
    fixRounds(a); // раунд без ставок подарок не забирает — раундов становится на один больше
    // следующий раунд — полной длины, даже если сервер проспал конец прошлого
    a.roundEndAt = Math.max(a.roundEndAt, now()) + a.roundMs;
  }

  function tick() {
    let changed = false;
    const t = now();
    for (const a of store.list) {
      fixRounds(a);
      if (a.status === 'scheduled' && t >= a.startAt) { start(a); changed = true; }
      // сервер мог спать — догоняем все пропущенные раунды
      let guard = 0;
      while (a.status === 'active' && t >= a.roundEndAt && guard++ < 1000) { endRound(a); changed = true; }
    }
    const before = store.list.length;
    store.list = store.list.filter(a => live(a) || !a.endedAt || t - a.endedAt < 60 * 86400e3);
    if (changed || store.list.length !== before) { scheduleSave(); pushAll(); }
  }
  setInterval(tick, 1000);

  function bid(uid, msg, send) {
    const a = store.list.find(x => x.id === String(msg.id || ''));
    if (!a || a.status !== 'active') { send({ type:'auction_error', text:'Аукцион уже закончился или ещё не начался' }); return; }
    if (now() >= a.roundEndAt) { tick(); send({ type:'auction_error', text:'Раунд только что закончился, попробуйте ещё раз' }); return; }
    const amount = Math.floor(Number(msg.amount));
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_BID) { send({ type:'auction_error', text:'Укажите ставку в звёздах' }); return; }
    const cur = a.bids[uid] ? a.bids[uid].amount : 0;
    if (amount < a.minBid) { send({ type:'auction_error', text:'Минимальная ставка — ' + fmt(a.minBid) + ' ⭐' }); return; }
    if (amount < cur + MIN_STEP) { send({ type:'auction_error', text:'Ставку можно только повысить: сейчас у вас ' + fmt(cur) + ' ⭐' }); return; }
    const diff = amount - cur;
    if (!trySpendStars(uid, diff, 'auction')) { send({ type:'auction_error', text:'Недостаточно звёзд: нужно ещё ' + fmt(diff) + ' ⭐' }); return; }
    const k = perRound(a);
    const wasTop = new Set(ranked(a).slice(0, k).map(x => x.uid));
    a.bids[uid] = { amount, ts:now() };
    const nowTop = ranked(a).slice(0, k);
    const topIds = new Set(nowTop.map(x => x.uid));
    // защита от снайперов: ставка в последнюю минуту, попавшая в победители, продлевает раунд
    if (topIds.has(uid) && a.roundEndAt - now() < SNIPE_MS) a.roundEndAt = now() + SNIPE_MS;
    // кого вытеснили из победителей — сообщаем
    for (const id of wasTop) if (!topIds.has(id) && id !== uid)
      tell(id, { type:'auction_outbid', id:a.id, giftName:a.giftName, minToWin:minToWin(a) });
    scheduleSave();
    send(starsSyncMsg(uid));
    send({ type:'auction_bid_ok', id:a.id, amount, place:ranked(a).findIndex(x => x.uid === uid) + 1, winning:topIds.has(uid) });
    pushAll();
  }

  function handle(uid, msg, send) {
    const t = msg && msg.type;
    if (t !== 'auction_list' && t !== 'auction_bid') return false;
    if (!uid) return true;
    if (t === 'auction_list') send({ type:'auctions', list:listFor(uid) });
    else bid(uid, msg, send);
    return true;
  }

  /** Команды админа в боте Nethgram: /auction, /auction_stop, /auctions */
  function adminCommand(text, isAdmin) {
    const t = String(text || '').trim();
    if (!/^\/auction(s|_stop)?(\s|$)/i.test(t)) return null;
    if (!isAdmin) return { text:'🔒 Команда доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const USAGE = '⚠️ Использование: /auction [подарок] [сколько штук] [мин. ставка] [минут на раунд]\n\n' +
      'Пример: /auction medal 10 4000 5 — 10 медалей с номерами №1–№10, ставки от 4000 ⭐. Каждые 5 минут один подарок получает самая большая ставка.\n' +
      'Минуты можно не писать: по умолчанию 5.\n\n' +
      '/auctions — список аукционов\n/auction_stop [подарок] — отменить аукцион и вернуть ставки';
    if (/^\/auctions$/i.test(t)) {
      const list = store.list.filter(live);
      if (!list.length) return { text:'🔨 Сейчас аукционов нет.\n\n' + USAGE };
      return { text:'🔨 Аукционы:\n' + list.map(a => '• ' + a.giftName + ' — ' + (a.status === 'scheduled' ? 'начнётся ' + new Date(a.startAt).toLocaleString('ru-RU')
        : 'раунд ' + a.round + '/' + a.rounds + ', осталось ' + a.left + ' из ' + a.total + ', ставок ' + Object.keys(a.bids).length)).join('\n') };
    }
    const parts = t.split(/\s+/).slice(1);
    const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const findDef = q => GIFT_DEFS.find(x => norm(x.id) === norm(q) || norm(x.name) === norm(q));
    if (/^\/auction_stop/i.test(t)) {
      const q = parts.join(' ');
      const a = store.list.find(x => live(x) && (x.id === q || (findDef(q) && x.giftId === findDef(q).id)));
      if (!a) return { text:'⚠️ Такого аукциона нет. /auctions — список.' };
      const nBids = Object.keys(a.bids).length;
      finish(a, 'cancel');
      scheduleSave(); pushAll();
      return { text:'🛑 Аукцион «' + a.giftName + '» отменён. Ставок возвращено: ' + nBids + '. Уже выданные подарки остались у победителей.' };
    }
    const nums = [];
    while (parts.length && /^\d+$/.test(parts[parts.length - 1])) nums.unshift(Number(parts.pop()));
    const def = findDef(parts.join(' '));
    if (!def || nums.length < 2) return { text:def ? USAGE : (parts.length ? '⚠️ Подарок «' + parts.join(' ') + '» не найден.\n\n' : '') + USAGE };
    const [total, minBid] = nums;
    // старый формат «… [раундов] [минут]» тоже понимаем: минуты — всегда последнее число
    const roundMin = nums.length > 2 ? nums[nums.length - 1] : 5;
    if (total < 1 || total > 1000 || minBid < 1 || minBid > MAX_BID || roundMin < 1 || roundMin > 7 * 1440)
      return { text:'⚠️ Проверьте числа: штук 1–1 000, минут на раунд 1–10 080.\n\n' + USAGE };
    if (store.list.some(x => live(x) && x.giftId === def.id)) return { text:'⚠️ Аукцион на ' + def.name + ' уже идёт. /auction_stop ' + def.id + ' — отменить.' };
    create({ giftId:def.id, total, minBid, roundMin });
    return { text:'🔨 Аукцион запущен: ' + def.name + ' №1–№' + total + ', ставки от ' + fmt(minBid) + ' ⭐. ' +
      'Каждые ' + roundMin + ' мин. один подарок получает самая большая ставка (' + total + ' ' + (total % 10 === 1 && total % 100 !== 11 ? 'раунд' : [2, 3, 4].includes(total % 10) && ![12, 13, 14].includes(total % 100) ? 'раунда' : 'раундов') + ').' };
  }

  /** Аукцион, который один раз заводится из кода при первом запуске (например, Medal) */
  function seedOnce(key, opts) {
    if (store.seeded[key]) return;
    store.seeded[key] = true;
    try { create(opts); console.log('🔨 Аукцион заведён: ' + key); } catch (e) { console.error('auction seed', key, e.message); }
    scheduleSave();
  }

  /** Разовая правка уже идущего аукциона (например, сменить длину раунда) — один раз на ключ */
  function migrateOnce(key, giftId, { roundMin }) {
    if (store.seeded[key]) return;
    store.seeded[key] = true;
    const ms = roundMin * 60e3;
    for (const a of store.list) if (live(a) && a.giftId === giftId) {
      a.roundMs = ms;
      if (a.status === 'active') a.roundEndAt = Math.min(a.roundEndAt, now() + ms);
      fixRounds(a);
    }
    scheduleSave(); pushAll();
  }

  return { handle, adminCommand, seedOnce, migrateOnce, listFor, tick };
};
