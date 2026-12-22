/**
 * «Шахта» (@mine, +2222) — кликер с дуэлями. Скрытый бот: открывается из каталога @bots или поиском.
 *
 * Кликер: кнопка «⛏ Копать» даёт монеты (🪙). За монеты — кирка (больше за удар), шахтёры (копают сами,
 * даже когда вы не в сети) и вагонетка (сколько часов шахтёры копят без вас). Монеты можно обменять на ⭐,
 * но не больше EX_DAILY ⭐ в сутки.
 *
 * Дуэли: двое ставят одинаково монет и 15 секунд жмут «Копать». Кто накопал больше — забирает банк.
 * Соперник — случайный (очередь по ставке) или друг: /duel @ник 500. Ничья — ставки возвращаются.
 *
 * Всё происходит в одном сообщении бота, которое обновляется на месте (bot_msg_update), чтобы чат не засорялся.
 * Хранилище (store): players { uid: {...} }, held { key: { uid, coins } } — монеты, которые стоят в дуэлях
 * (если сервер перезапустится посреди дуэли, они вернутся владельцам).
 */
'use strict';

const BOT_ID = 'bot_mine';
const BOT = {
  id: BOT_ID, name: 'Шахта', username: '@mine', phone: '+2222',
  desc: 'Кликер и дуэли: копайте монеты, улучшайте шахту, вызывайте друзей', type: 'bot',
  initials: '⛏', color: 'linear-gradient(135deg,#8d6e63,#ffb300)', online: true, status: 'бот',
};

const CRIT_CHANCE = 0.03, CRIT_MULT = 10;      // «💎 алмаз» — удар ×10
const CLICK_GAP_MS = 60;                       // чаще ~16 ударов в секунду не засчитываем (автокликеры)
const MINER_RATE = 0.1;                        // монет в секунду с одного шахтёра
const CART_MAX = 6;                            // вагонетка: 2 часа на уровень, максимум 12 часов
const EX_RATE = 500, EX_DAILY = 30;            // 500 🪙 = 1 ⭐, не больше 30 ⭐ в сутки
const DUEL_MS = 15e3, DUEL_COUNTDOWN = 3e3;
const DUEL_STAKES = [100, 1000, 10000];
const DUEL_MIN = 10, DUEL_MAX = 1e7;
const QUEUE_MS = 90e3, CHALLENGE_MS = 3 * 60e3;

const pickCost = l => Math.round(30 * Math.pow(1.55, l - 1));
const minerCost = n => Math.round(100 * Math.pow(1.45, n));
const cartCost = l => 500 * Math.pow(2, l - 1);
const cartHours = l => 2 * l;
const duelBonus = l => Math.min(0.3, (l - 1) * 0.02);   // кирка даёт в дуэли до +30% к каждому удару

module.exports = function createMineBot(d) {
  const { users, store } = d;
  if (!store.players || typeof store.players !== 'object') store.players = {};
  if (!store.held || typeof store.held !== 'object') store.held = {};

  const now = () => Date.now();
  const today = () => new Date().toISOString().slice(0, 10);
  const fmt = n => Math.floor(Number(n) || 0).toLocaleString('ru-RU');
  const nameOf = uid => { const u = users.get(uid); return (u && u.name) || 'Игрок'; };
  const online = uid => { const u = users.get(uid); return !!(u && d.isSocketOpen(u.ws)); };

  function P(uid) {
    let p = store.players[uid];
    if (!p) p = store.players[uid] = { coins: 0, total: 0, pick: 1, miners: 0, cart: 1, idleAt: now(), clicks: 0,
      wins: 0, losses: 0, duelWon: 0, exDay: '', exStars: 0, panel: null, view: 'main' };
    return p;
  }
  /** Шахтёры копают, пока вас нет: начисляем накопленное (не больше, чем влезает в вагонетку) */
  function collectIdle(p) {
    const t = now(), sec = Math.max(0, (t - (p.idleAt || t)) / 1000);
    p.idleAt = t;
    if (!p.miners) return 0;
    const got = Math.floor(Math.min(sec, cartHours(p.cart) * 3600) * p.miners * MINER_RATE + (p.idleFrac || 0));
    p.idleFrac = (Math.min(sec, cartHours(p.cart) * 3600) * p.miners * MINER_RATE + (p.idleFrac || 0)) % 1;
    p.coins += got; p.total += got;
    return got;
  }

  // ── Сообщения бота ──
  const chatKey = uid => d.chatKey(uid, BOT_ID);
  function findMsg(uid, mid) {
    const list = d.messages.get(chatKey(uid)) || [];
    for (let i = list.length - 1; i >= 0; i--) if (list[i].id === mid) return list[i];
    return null;
  }
  function say(uid, text, kb, extra) {
    const u = users.get(uid); if (!u) return null;
    const m = { ...d.botReply(BOT_ID, text), kb: kb || [], ...(extra || {}) };
    d.pushBotMsg(chatKey(uid), m);
    d.safeSend(u.ws, { type: 'message', chatWith: BOT_ID, message: { ...m, fromName: BOT.name, fromInitials: BOT.initials, fromColor: BOT.color } });
    d.scheduleSave();
    return m;
  }
  /** Обновить сообщение бота на месте; если его нет — прислать новое */
  function edit(uid, mid, text, kb) {
    const m = mid && findMsg(uid, mid);
    if (!m) return say(uid, text, kb);
    m.text = text; m.kb = kb || [];
    const u = users.get(uid);
    if (u) d.safeSend(u.ws, { type: 'bot_msg_update', chatId: BOT_ID, msgId: m.id, text: m.text, kb: m.kb });
    d.scheduleSave();
    return m;
  }

  // ── Экраны панели ──
  const btn = (text, data) => ({ text, data });
  function mainView(uid, note) {
    const p = P(uid);
    const rate = p.miners * MINER_RATE * 60;
    const text = '⛏ Шахта\n\n🪙 ' + fmt(p.coins) + ' монет\n\n' +
      '⛏ Кирка: ур. ' + p.pick + ' — +' + p.pick + ' за удар\n' +
      '👷 Шахтёры: ' + p.miners + (p.miners ? ' — +' + fmt(rate) + ' 🪙 в минуту' : '') + '\n' +
      '🛒 Вагонетка: копят без вас до ' + cartHours(p.cart) + ' ч\n' +
      '📦 Накопано за всё время: ' + fmt(p.total) +
      (note ? '\n\n' + note : '');
    const kb = [
      [btn('⛏ Копать', 'm:dig')],
      [btn('⬆️ Кирка ' + fmt(pickCost(p.pick)) + '🪙', 'm:pick'), btn('👷 Шахтёр ' + fmt(minerCost(p.miners)) + '🪙', 'm:miner')],
      [p.cart < CART_MAX ? btn('🛒 Вагонетка ' + fmt(cartCost(p.cart)) + '🪙', 'm:cart') : btn('🛒 Вагонетка: макс.', 'm:main'), btn('💱 В ⭐', 'm:ex')],
      [btn('⚔️ Дуэли', 'm:duels'), btn('🏆 Топ', 'm:top')],
    ];
    return { text, kb };
  }
  function exView(uid, note) {
    const p = P(uid);
    const used = p.exDay === today() ? p.exStars : 0, left = EX_DAILY - used;
    const can = Math.min(left, Math.floor(p.coins / EX_RATE));
    const text = '💱 Обмен монет на звёзды\n\n' + fmt(EX_RATE) + ' 🪙 = 1 ⭐\nСегодня можно получить ещё ' + left + ' из ' + EX_DAILY + ' ⭐.\n\n🪙 У вас: ' + fmt(p.coins) +
      (note ? '\n\n' + note : '');
    const row = [];
    if (can >= 1) row.push(btn('1 ⭐ · ' + fmt(EX_RATE) + ' 🪙', 'm:ex:1'));
    if (can >= 10) row.push(btn('10 ⭐ · ' + fmt(EX_RATE * 10) + ' 🪙', 'm:ex:10'));
    const kb = [];
    if (row.length) kb.push(row);
    if (can > 1 && can !== 10) kb.push([btn('Всё, что можно: ' + can + ' ⭐', 'm:ex:' + can)]);
    kb.push([btn('⬅️ Назад', 'm:main')]);
    return { text, kb };
  }
  function topView() {
    const all = Object.entries(store.players);
    const medal = i => ['🥇', '🥈', '🥉'][i] || (i + 1) + '.';
    const byTotal = all.filter(([, p]) => p.total > 0).sort((a, b) => b[1].total - a[1].total).slice(0, 10);
    const byWins = all.filter(([, p]) => p.wins > 0).sort((a, b) => b[1].wins - a[1].wins || b[1].duelWon - a[1].duelWon).slice(0, 5);
    const text = '🏆 Лучшие шахтёры\n\n' + (byTotal.length ? byTotal.map(([id, p], i) => medal(i) + ' ' + nameOf(id) + ' — ' + fmt(p.total) + ' 🪙').join('\n') : 'Пока никто ничего не накопал.') +
      '\n\n⚔️ Лучшие дуэлянты\n\n' + (byWins.length ? byWins.map(([id, p], i) => medal(i) + ' ' + nameOf(id) + ' — побед: ' + p.wins + ', +' + fmt(p.duelWon) + ' 🪙').join('\n') : 'Дуэлей ещё не было.');
    return { text, kb: [[btn('⬅️ Назад', 'm:main')]] };
  }
  function duelsView(uid, note) {
    const p = P(uid);
    const w = waiting.get(uid);
    if (w) return { text: '⚔️ Ищем соперника на ' + fmt(w.stake) + ' 🪙…\n\nКак только кто-то выберет такую же ставку, начнётся дуэль. Ждём до ' + Math.round(QUEUE_MS / 1000) + ' секунд.' + (note ? '\n\n' + note : ''),
      kb: [[btn('✖️ Отменить поиск', 'm:qcancel')]] };
    const lines = DUEL_STAKES.map(s => { const q = queueFor(s, uid); return q ? '• ' + fmt(s) + ' 🪙 — соперник уже ждёт!' : null; }).filter(Boolean);
    const text = '⚔️ Дуэли\n\nДвое ставят одинаково монет и ' + DUEL_MS / 1000 + ' секунд жмут «Копать». Кто накопал больше — забирает весь банк. ' +
      'Кирка даёт бонус к каждому удару (до +30%). Ничья — ставки возвращаются.\n\n' +
      'Вызвать друга: /duel @ник ставка\nНапример: /duel @durov 500\n\n' +
      '🪙 У вас: ' + fmt(p.coins) + '\n🏅 Побед: ' + p.wins + ' · поражений: ' + p.losses +
      (lines.length ? '\n\n' + lines.join('\n') : '') + (note ? '\n\n' + note : '');
    return { text, kb: [DUEL_STAKES.map(s => btn('🎲 ' + fmt(s) + ' 🪙', 'm:q:' + s)), [btn('⬅️ Назад', 'm:main')]] };
  }
  function viewFor(uid, view, note) {
    if (view === 'ex') return exView(uid, note);
    if (view === 'top') return topView();
    if (view === 'duels') return duelsView(uid, note);
    return mainView(uid, note);
  }
  /** Показать экран в сообщении mid (или в последней панели, или новым сообщением) */
  function show(uid, mid, view, note) {
    const p = P(uid);
    p.view = view || 'main';
    const v = viewFor(uid, p.view, note);
    const m = edit(uid, mid || p.panel, v.text, v.kb);
    if (m) p.panel = m.id;
  }
  function freshPanel(uid, note) {
    const p = P(uid);
    const idle = collectIdle(p);
    p.view = 'main';
    const v = mainView(uid, note || (idle ? '👷 Шахтёры накопали, пока вас не было: +' + fmt(idle) + ' 🪙' : ''));
    const m = say(uid, v.text, v.kb);
    if (m) p.panel = m.id;
  }

  // ── Кликер ──
  function dig(uid, mid) {
    const p = P(uid), t = now();
    if (t - (p.lastClick || 0) < CLICK_GAP_MS) return;
    p.lastClick = t;
    collectIdle(p);
    let got = p.pick, note = '';
    if (Math.random() < CRIT_CHANCE) { got *= CRIT_MULT; note = '💎 Алмаз! +' + fmt(got) + ' 🪙'; }
    else note = '⛏ +' + fmt(got) + ' 🪙';
    p.coins += got; p.total += got; p.clicks++;
    show(uid, mid, 'main', note);
  }
  function buy(uid, mid, what) {
    const p = P(uid);
    collectIdle(p);
    const cost = what === 'pick' ? pickCost(p.pick) : what === 'miner' ? minerCost(p.miners) : cartCost(p.cart);
    if (what === 'cart' && p.cart >= CART_MAX) return show(uid, mid, 'main', '🛒 Вагонетка уже самая большая.');
    if (p.coins < cost) return show(uid, mid, 'main', '❌ Не хватает ' + fmt(cost - p.coins) + ' 🪙');
    p.coins -= cost;
    if (what === 'pick') p.pick++; else if (what === 'miner') p.miners++; else p.cart++;
    show(uid, mid, 'main', what === 'pick' ? '✅ Кирка улучшена до ' + p.pick + ' уровня'
      : what === 'miner' ? '✅ Нанят шахтёр. Теперь их ' + p.miners
      : '✅ Вагонетка больше: шахтёры копят до ' + cartHours(p.cart) + ' ч');
  }
  function exchange(uid, mid, n) {
    const p = P(uid);
    collectIdle(p);
    if (p.exDay !== today()) { p.exDay = today(); p.exStars = 0; }
    n = Math.floor(Number(n) || 0);
    const can = Math.min(EX_DAILY - p.exStars, Math.floor(p.coins / EX_RATE));
    if (n < 1 || n > can) return show(uid, mid, 'ex', can < 1 ? (p.exStars >= EX_DAILY ? '⏳ Лимит на сегодня исчерпан — завтра снова.' : '❌ Нужно хотя бы ' + fmt(EX_RATE) + ' 🪙') : '❌ Сейчас можно обменять не больше ' + can + ' ⭐');
    p.coins -= n * EX_RATE; p.exStars += n;
    d.addStarsTo(uid, n);
    d.econFor(uid, 'got', 'game', n);
    const u = users.get(uid); if (u) d.safeSend(u.ws, d.starsSyncMsg(uid));
    show(uid, mid, 'ex', '✅ +' + n + ' ⭐ на баланс');
  }

  // ── Дуэли ──
  const waiting = new Map();   // uid -> { stake, ts, mid }
  const duels = new Map();     // id -> duel
  const challenges = new Map(); // id -> { id, from, to, stake, ts, fromMid, toMid }
  const inDuel = uid => { for (const x of duels.values()) if (!x.over && (x.a === uid || x.b === uid)) return x; return null; };

  function hold(key, uid, coins) { const p = P(uid); p.coins -= coins; store.held[key] = { uid, coins }; }
  function release(key, toUid) {
    const h = store.held[key]; if (!h) return 0;
    delete store.held[key];
    P(toUid || h.uid).coins += h.coins;
    return h.coins;
  }
  // сервер перезапустился — всё, что стояло в дуэлях, возвращаем
  for (const key of Object.keys(store.held)) release(key);

  function queueFor(stake, notUid) {
    for (const [uid, w] of waiting) if (w.stake === stake && uid !== notUid && online(uid)) return uid;
    return null;
  }
  function joinQueue(uid, mid, stake) {
    const p = P(uid);
    if (!DUEL_STAKES.includes(stake)) return show(uid, mid, 'duels');
    if (inDuel(uid)) return show(uid, mid, 'duels', '⚔️ Вы уже в дуэли.');
    if (waiting.has(uid)) return show(uid, mid, 'duels');
    collectIdle(p);
    if (p.coins < stake) return show(uid, mid, 'duels', '❌ Не хватает ' + fmt(stake - p.coins) + ' 🪙');
    const other = queueFor(stake, uid);
    if (other) {
      const w = waiting.get(other); waiting.delete(other);
      hold('q:' + uid, uid, stake);
      return startDuel(other, w.mid, uid, mid, stake, ['q:' + other, 'q:' + uid]);
    }
    hold('q:' + uid, uid, stake);
    waiting.set(uid, { stake, ts: now(), mid });
    show(uid, mid, 'duels');
  }
  function leaveQueue(uid, mid, note) {
    if (!waiting.has(uid)) return show(uid, mid, 'duels', note);
    waiting.delete(uid);
    release('q:' + uid);
    show(uid, mid, 'duels', note || 'Поиск отменён, монеты вернулись.');
  }

  function challenge(uid, text) {
    const m = String(text).match(/^\/duel(?:@\S+)?\s+(.*)$/i);
    const args = m ? m[1].trim().split(/\s+/) : [];
    const who = args.find(a => a.startsWith('@')), stake = Math.floor(Number(args.find(a => /^\d+$/.test(a))));
    if (!who || !stake) return freshDuels(uid, '⚠️ Напишите так: /duel @ник ставка — например /duel @durov 500');
    const target = d.findUser(who.replace(/^@+/, ''));
    if (!target) return freshDuels(uid, '❌ Пользователь ' + who + ' не найден.');
    if (target.id === uid) return freshDuels(uid, '🙂 Сам с собой не получится.');
    if (stake < DUEL_MIN || stake > DUEL_MAX) return freshDuels(uid, '❌ Ставка — от ' + DUEL_MIN + ' до ' + fmt(DUEL_MAX) + ' 🪙');
    if (inDuel(uid) || waiting.has(uid)) return freshDuels(uid, '⚔️ Сначала закончите текущую дуэль или поиск.');
    if ([...challenges.values()].some(c => c.from === uid)) return freshDuels(uid, '⏳ Вы уже ждёте ответа на вызов.');
    const p = P(uid); collectIdle(p);
    if (p.coins < stake) return freshDuels(uid, '❌ Не хватает ' + fmt(stake - p.coins) + ' 🪙');
    const id = d.genId();
    hold('c:' + id, uid, stake);
    const c = { id, from: uid, to: target.id, stake, ts: now() };
    challenges.set(id, c);
    const a = say(uid, '⚔️ Вызов отправлен: ' + nameOf(target.id) + ', ставка ' + fmt(stake) + ' 🪙.\nЖдём ответа до 3 минут. Монеты вернутся, если вызов не примут.',
      [[btn('✖️ Отменить вызов', 'm:cc:' + id)]]);
    const b = say(target.id, '⚔️ ' + nameOf(uid) + ' вызывает вас на дуэль!\n\nСтавка: ' + fmt(stake) + ' 🪙 с каждого. ' + DUEL_MS / 1000 + ' секунд — кто больше накопает, забирает ' + fmt(stake * 2) + ' 🪙.\n\n🪙 У вас: ' + fmt(P(target.id).coins),
      [[btn('✅ Принять', 'm:ca:' + id), btn('❌ Отказаться', 'm:cd:' + id)]]);
    c.fromMid = a && a.id; c.toMid = b && b.id;
    d.pushNotify(target.id, { id: (b && b.id) || id, chatId: BOT_ID, title: BOT.name, text: '⚔️ ' + nameOf(uid) + ' вызывает вас на дуэль на ' + fmt(stake) + ' 🪙', ts: now() });
  }
  function freshDuels(uid, note) { const p = P(uid); p.view = 'duels'; const v = duelsView(uid, note); const m = say(uid, v.text, v.kb); if (m) p.panel = m.id; }

  function closeChallenge(c, fromText, toText) {
    challenges.delete(c.id);
    if (fromText) edit(c.from, c.fromMid, fromText, []);
    if (toText) edit(c.to, c.toMid, toText, []);
  }
  function challengeAction(uid, mid, act, id) {
    const c = challenges.get(id);
    if (!c) return edit(uid, mid, '⚔️ Этот вызов уже неактуален.', []);
    if (act === 'cc' && uid === c.from) {
      release('c:' + id);
      return closeChallenge(c, '✖️ Вызов отменён, монеты вернулись.', '✖️ Вызов от ' + nameOf(c.from) + ' отменён.');
    }
    if (uid !== c.to) return;
    if (act === 'cd') {
      release('c:' + id);
      return closeChallenge(c, '❌ Вызов отклонён: ' + nameOf(c.to) + '. Монеты вернулись.', '❌ Вы отказались от дуэли.');
    }
    if (act === 'ca') {
      const p = P(uid); collectIdle(p);
      if (inDuel(uid) || inDuel(c.from)) return edit(uid, mid, '⚔️ Кто-то из вас уже в дуэли — попробуйте позже.', [[btn('✅ Принять', 'm:ca:' + id), btn('❌ Отказаться', 'm:cd:' + id)]]);
      if (p.coins < c.stake) return edit(uid, mid, '⚔️ ' + nameOf(c.from) + ' вызывает вас на дуэль на ' + fmt(c.stake) + ' 🪙.\n\n❌ Не хватает ' + fmt(c.stake - p.coins) + ' 🪙 — накопайте и примите вызов.',
        [[btn('✅ Принять', 'm:ca:' + id), btn('❌ Отказаться', 'm:cd:' + id)], [btn('⛏ Открыть шахту', 'm:panel')]]);
      if (waiting.has(uid)) leaveQueue(uid, null);
      if (waiting.has(c.from)) leaveQueue(c.from, null);
      challenges.delete(id);
      hold('c2:' + id, uid, c.stake);
      startDuel(c.from, c.fromMid, uid, mid, c.stake, ['c:' + id, 'c2:' + id]);
    }
  }

  function duelText(x, me) {
    const op = me === x.a ? x.b : x.a, t = now();
    const my = Math.floor(x.score[me]), his = Math.floor(x.score[op]);
    const head = '⚔️ Дуэль: вы против ' + nameOf(op) + '\nБанк: ' + fmt(x.stake * 2) + ' 🪙\n\n';
    if (t < x.startAt) return head + '⏳ Начало через ' + Math.ceil((x.startAt - t) / 1000) + '…\nГотовьтесь жать «Копать»!';
    if (!x.over) return head + '⛏ Вы: ' + fmt(my) + '\n⛏ ' + nameOf(op) + ': ' + fmt(his) + '\n\n⏱ Осталось ' + Math.max(0, Math.ceil((x.endAt - t) / 1000)) + ' с — жмите быстрее!';
    const res = my === his ? '🤝 Ничья! Ставки вернулись.' : my > his ? '🏆 Победа! +' + fmt(x.stake) + ' 🪙 (банк ' + fmt(x.stake * 2) + ' 🪙 ваш)' : '😔 Поражение. −' + fmt(x.stake) + ' 🪙';
    return head + 'Вы: ' + fmt(my) + ' · ' + nameOf(op) + ': ' + fmt(his) + '\n\n' + res;
  }
  function duelKb(x) {
    if (x.over) return [[btn('⚔️ Ещё дуэль', 'm:duels'), btn('⛏ В шахту', 'm:panel')]];
    if (now() < x.startAt) return [[btn('⏳ Ждём начала…', 'm:dd:' + x.id)]];
    return [[btn('⛏ КОПАТЬ!', 'm:dd:' + x.id)]];
  }
  function pushDuel(x) {
    for (const uid of [x.a, x.b]) {
      const m = edit(uid, x.mid[uid], duelText(x, uid), duelKb(x));
      if (m) x.mid[uid] = m.id;
    }
    x.pushedAt = now();
  }
  function startDuel(a, aMid, b, bMid, stake, heldKeys) {
    const id = d.genId(), t = now();
    const x = { id, a, b, stake, heldKeys, startAt: t + DUEL_COUNTDOWN, endAt: t + DUEL_COUNTDOWN + DUEL_MS,
      score: { [a]: 0, [b]: 0 }, last: { [a]: 0, [b]: 0 }, mid: { [a]: aMid, [b]: bMid }, over: false };
    duels.set(id, x);
    // у каждого — своё новое сообщение дуэли внизу чата (старые панели остаются как были)
    if (aMid) edit(a, aMid, '⚔️ Дуэль началась — она ниже 👇', []);
    if (bMid) edit(b, bMid, '⚔️ Дуэль началась — она ниже 👇', []);
    x.mid[a] = null; x.mid[b] = null;
    pushDuel(x);
    x.timer = setInterval(() => {
      if (now() >= x.endAt) return endDuel(x);
      if (now() - x.pushedAt >= 900) pushDuel(x);
    }, 250);
  }
  function duelClick(uid, id) {
    const x = duels.get(id);
    if (!x || x.over || (uid !== x.a && uid !== x.b)) return;
    const t = now();
    if (t < x.startAt || t >= x.endAt) return;
    if (t - x.last[uid] < CLICK_GAP_MS) return;
    x.last[uid] = t;
    x.score[uid] += 1 + duelBonus(P(uid).pick);
    if (t - x.pushedAt >= 300) pushDuel(x);
  }
  function endDuel(x) {
    if (x.over) return;
    x.over = true; clearInterval(x.timer);
    const sa = Math.floor(x.score[x.a]), sb = Math.floor(x.score[x.b]);
    if (sa === sb) for (const k of x.heldKeys) release(k);
    else {
      const win = sa > sb ? x.a : x.b, lose = win === x.a ? x.b : x.a;
      for (const k of x.heldKeys) release(k, win);
      const pw = P(win), pl = P(lose);
      pw.wins++; pw.duelWon += x.stake; pl.losses++;
    }
    pushDuel(x);
    d.scheduleSave();
    setTimeout(() => duels.delete(x.id), 60e3);
  }

  // очередь и вызовы с истёкшим сроком
  setInterval(() => {
    const t = now();
    for (const [uid, w] of waiting) if (t - w.ts > QUEUE_MS || !online(uid)) leaveQueue(uid, w.mid, '⌛ Соперник не нашёлся, монеты вернулись. Попробуйте ещё раз или вызовите друга.');
    for (const c of [...challenges.values()]) if (t - c.ts > CHALLENGE_MS) {
      release('c:' + c.id);
      closeChallenge(c, '⌛ Нет ответа на вызов: ' + nameOf(c.to) + '. Монеты вернулись.', '⌛ Вызов от ' + nameOf(c.from) + ' истёк.');
    }
  }, 5e3);

  function callback(uid, data, mid) {
    const s = String(data || '');
    if (s === 'm:dig') return dig(uid, mid);
    if (s === 'm:pick' || s === 'm:miner' || s === 'm:cart') return buy(uid, mid, s.slice(2));
    if (s === 'm:ex') { collectIdle(P(uid)); return show(uid, mid, 'ex'); }
    if (s.startsWith('m:ex:')) return exchange(uid, mid, s.slice(5));
    if (s === 'm:top') return show(uid, mid, 'top');
    if (s === 'm:duels') { if (inDuel(uid)) return; collectIdle(P(uid)); return show(uid, mid, 'duels'); }
    if (s.startsWith('m:q:')) return joinQueue(uid, mid, Number(s.slice(4)));
    if (s === 'm:qcancel') return leaveQueue(uid, mid);
    if (s.startsWith('m:dd:')) return duelClick(uid, s.slice(5));
    if (/^m:c[acd]:/.test(s)) return challengeAction(uid, mid, s.slice(2, 4), s.slice(5));
    if (s === 'm:panel') return freshPanel(uid);
    if (s === 'm:main') { collectIdle(P(uid)); return show(uid, mid, 'main'); }
    freshPanel(uid);
  }

  return {
    BOT_ID, BOT,
    matches(q) {
      const s = String(q || '').toLowerCase().replace(/^@+/, '').trim();
      if (!s) return false;
      const digits = s.replace(/[^0-9]/g, '');
      if (digits && /^[+\d\s()-]+$/.test(s)) return '2222'.startsWith(digits) && digits.length >= 2;
      return ('mine'.startsWith(s) && s.length >= 2) || ('шахта'.startsWith(s) && s.length >= 3);
    },
    hasChat(uid) { const l = d.messages.get(chatKey(uid)); return !!(l && l.length); },
    onMessage(uid, text) {
      const s = String(text || '').trim();
      setTimeout(() => {
        if (/^\/duel\b/i.test(s)) return challenge(uid, s);
        if (/^\/top\b/i.test(s)) { const v = topView(); return say(uid, v.text, v.kb); }
        if (/^\/duels\b/i.test(s)) return freshDuels(uid);
        freshPanel(uid);
      }, 250);
    },
    handle(uid, msg) {
      if (!msg || msg.type !== 'gb_cb' || msg.bot !== BOT_ID) return false;
      if (uid) callback(uid, msg.data, msg.mid ? String(msg.mid) : null);
      return true;
    },
  };
};
