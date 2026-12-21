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
  const channelGifts = d.channelGifts || new Map(), channels = d.channels || new Map();
  const nftListings = d.nftListings || [], giftMarket = d.giftMarket || new Map(), tgCatalog = d.tgCatalog || {};
  if (!store.muted) store.muted = [];
  if (!store.daily) store.daily = {};
  if (!store.sig) store.sig = {};          // подпись пользователя к подаркам из бота
  if (!store.awaitSig) store.awaitSig = []; // кто сейчас вводит подпись
  const SIG_MAX = 255;
  const sigOf = uid => store.sig[uid] || '';
  const botGiftsOf = uid => (userGifts.get(uid) || []).filter(g => g.fromId === BOT_ID);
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
    const sg = sigOf(uid);
    kb.push([{ text:sg ? '✍️ Подпись: «' + (sg.length > 18 ? sg.slice(0, 18) + '…' : sg) + '»' : '✍️ Добавить подпись к подаркам', data:'sig' }]);
    kb.push([{ text:'📊 Статистика подарков', data:'stats' }]);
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
    kb.push([{ text:'📊 Статистика', data:'st:' + def.id }, { text:'‹ Все подарки', data:'menu' }]);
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
      const g = { giftId:def.id, giftName:def.name, giftPrice:def.price, fromId:BOT_ID, fromName:BOT_NAME, msg:sigOf(uid), ts:now + i };
      d.pushGiftUnique(list, g);
      d.safeSend(u && u.ws, { type:'gift_delivered', toId:uid, gift:g });
    }
    d.safeSend(u && u.ws, d.starsSyncMsg(uid));
    d.scheduleSave();
    say(uid, '✅ Куплено ' + n + ' × ' + def.name + ' за ' + fmt(total) + ' ⭐\nПодарки уже в вашем профиле.' + (sigOf(uid) ? '\nПодпись: «' + sigOf(uid) + '»' : ''),
      { kb:[[{ text:'Купить ещё', data:'g:' + def.id }, { text:'‹ Все подарки', data:'menu' }]], gbGift:def.id });
  }

  // ── Статистика подарков ──
  const pct = (a, b) => b ? (Math.round(a / b * 1000) / 10).toLocaleString('ru-RU') + '%' : '0%';
  /** Подарки, по которым есть что показать: продаются сейчас или уже были выпущены */
  function statGifts() {
    const held = new Set();
    const eat = g => { if (g && g.giftId) held.add(g.giftId); };
    for (const l of userGifts.values()) (l || []).forEach(eat);
    for (const l of channelGifts.values()) (l || []).forEach(eat);
    nftListings.forEach(l => eat(l.nft));
    return GIFT_DEFS.filter(g => !g.adminOnly && (!g.hidden || held.has(g.id)));
  }
  /** Все экземпляры подарка: у людей, у каналов и выставленные на маркет */
  function collect(id) {
    const items = [], owners = new Map();
    const add = (g, key, name) => {
      if (!g || g.giftId !== id) return;
      items.push(g);
      const o = owners.get(key) || { name, n:0, nft:0 };
      o.n++; if (g.isNft) o.nft++;
      owners.set(key, o);
    };
    for (const [uid, l] of userGifts) { const u = users.get(uid); for (const g of l || []) add(g, uid, u ? u.name : 'Удалённый аккаунт'); }
    for (const [cid, l] of channelGifts) { const c = channels.get(cid); for (const g of l || []) add(g, 'ch:' + cid, (c ? c.name : 'канал') + ' (канал)'); }
    for (const l of nftListings) { const u = users.get(l.sellerId); add(l.nft, l.sellerId, u ? u.name : (l.sellerName || '—')); }
    return { items, owners };
  }
  /** Распределение признака NFT: [[название, сколько выпущено, шанс в Telegram ‰ или null]] */
  function breakdown(id, nfts, kind) {
    const field = { m:'nftModelName', b:'nftGradientName', p:'nftPatternName' }[kind];
    const cnt = new Map();
    for (const g of nfts) { const k = g[field]; if (k) cnt.set(k, (cnt.get(k) || 0) + 1); }
    const cat = tgCatalog[id], list = cat ? (kind === 'm' ? cat.models : kind === 'b' ? cat.backdrops : cat.patterns) || [] : [];
    const chance = new Map(list.map(x => [x.n, x.r]));
    return [...cnt.entries()].map(([n, c]) => [n, c, chance.has(n) ? chance.get(n) : null])
      .sort((a, b) => b[1] - a[1] || (a[2] == null) - (b[2] == null) || (a[2] || 0) - (b[2] || 0));
  }
  const fmtLine = (nfts) => ([n, c, r]) => '• ' + n + ' — ' + c + ' (' + pct(c, nfts.length) + ')' + (r != null ? ' · шанс ' + (r / 10).toLocaleString('ru-RU') + '%' : '');

  function statsMenu(uid) {
    const list = statGifts().sort((a, b) => a.price - b.price);
    const kb = [];
    for (let i = 0; i < list.length; i += 2)
      kb.push(list.slice(i, i + 2).map(g => {
        const left = g.limited ? stockOf(g) : null;
        return { text:g.name + (g.limited ? ' · ' + fmt(left) + '/' + fmt(g.stock + ((d.restockExtra && d.restockExtra(g.id)) || 0)) : ''), data:'st:' + g.id };
      }));
    kb.push([{ text:'🏆 Самые редкие', data:'strare' }, { text:'‹ Все подарки', data:'menu' }]);
    say(uid, '📊 Статистика подарков\n\nПродажи и остаток, сколько улучшено до NFT, редкость моделей, фонов и узоров, крупнейшие владельцы и цены на бирже и маркете.\n\nВыберите подарок (на кнопке — остаток / тираж):', { kb });
  }

  function statCard(uid, def) {
    if (!def || def.adminOnly) return say(uid, 'Подарок не найден', { kb:[[{ text:'‹ Статистика', data:'stats' }]] });
    const extra = (d.restockExtra && d.restockExtra(def.id)) || 0;
    const total = def.limited ? def.stock + extra : null, left = def.limited ? stockOf(def) : null;
    const { items, owners } = collect(def.id);
    const nfts = items.filter(g => g.isNft);
    const L = ['📊 ' + def.name + ' — статистика', ''];
    if (def.limited) {
      L.push('Тираж: ' + fmt(total) + (extra ? ' (из них довыпущено ' + fmt(extra) + ')' : ''));
      L.push('Разошлось: ' + fmt(total - left) + ' (' + pct(total - left, total) + ') · осталось: ' + fmt(left));
    } else L.push('Тираж: без ограничения');
    L.push('Сейчас на руках: ' + fmt(items.length) + ' у ' + fmt(owners.size) + ' владельцев');
    L.push('Улучшено до NFT: ' + fmt(nfts.length) + (items.length ? ' (' + pct(nfts.length, items.length) + ')' : '') +
      (d.noUpgrade && d.noUpgrade(def.id) ? ' — улучшение пока недоступно' : ''));
    if (nfts.length) {
      for (const [k, title] of [['m', 'Модели'], ['b', 'Фоны'], ['p', 'Узоры']]) {
        const rows = breakdown(def.id, nfts, k);
        if (!rows.length) continue;
        L.push('', title + ' (выпущено' + (tgCatalog[def.id] ? ' · шанс выпадения' : '') + '):');
        rows.slice(0, 6).forEach(r => L.push(fmtLine(nfts)(r)));
        if (rows.length > 6) L.push('  …и ещё ' + (rows.length - 6));
      }
    }
    const top = [...owners.values()].sort((a, b) => b.n - a.n || b.nft - a.nft).slice(0, 5);
    if (top.length) {
      L.push('', 'Топ владельцев:');
      top.forEach((o, i) => L.push((i + 1) + '. ' + o.name + ' — ' + o.n + (o.nft ? ' (NFT: ' + o.nft + ')' : '')));
    }
    L.push('', 'Цены:', 'В магазине: ' + fmt(def.price) + ' ⭐');
    const gm = giftMarket.get(def.id);
    if (gm && gm.rate) {
      const ch = gm.prevRate ? (gm.rate - gm.prevRate) / gm.prevRate * 100 : 0;
      L.push('На бирже: ' + fmt(gm.rate) + ' ⭐' + (ch ? ' (' + (ch > 0 ? '+' : '') + ch.toFixed(1).replace('.', ',') + '%)' : '') +
        (gm.stock ? ' · в продаже ' + fmt(gm.stock) + ' шт.' : ''));
    }
    const lots = nftListings.filter(l => l.nft && l.nft.giftId === def.id).map(l => l.price);
    if (lots.length) L.push('NFT на маркете: ' + lots.length + ' лот(ов) · от ' + fmt(Math.min(...lots)) + ' ⭐ · в среднем ' + fmt(lots.reduce((a, b) => a + b, 0) / lots.length) + ' ⭐');
    else L.push('NFT на маркете: лотов нет');
    const kb = [];
    if (nfts.length) kb.push([{ text:'Модели', data:'sm:' + def.id + ':m' }, { text:'Фоны', data:'sm:' + def.id + ':b' }, { text:'Узоры', data:'sm:' + def.id + ':p' }]);
    const row = [{ text:'‹ Статистика', data:'stats' }];
    if (sellable().includes(def) && inShop(def)) row.unshift({ text:'Купить', data:'g:' + def.id });
    kb.push(row);
    say(uid, L.join('\n'), { kb, gbGift:def.id });
  }

  /** Полный список моделей / фонов / узоров выпущенных NFT */
  function statList(uid, def, kind) {
    if (!def || def.adminOnly) return statsMenu(uid);
    const nfts = collect(def.id).items.filter(g => g.isNft);
    const title = { m:'Модели', b:'Фоны', p:'Узоры' }[kind] || 'Модели';
    const rows = breakdown(def.id, nfts, kind in { m:1, b:1, p:1 } ? kind : 'm');
    const cat = tgCatalog[def.id], all = cat ? ({ m:cat.models, b:cat.backdrops, p:cat.patterns }[kind] || []) : [];
    const L = [title + ' NFT «' + def.name + '» — ' + nfts.length + ' шт.', ''];
    if (!rows.length) L.push('Пока нет ни одного NFT с этим признаком.');
    rows.slice(0, 60).forEach(r => L.push(fmtLine(nfts)(r)));
    if (rows.length > 60) L.push('…и ещё ' + (rows.length - 60));
    if (all.length) {
      const got = new Set(rows.map(r => r[0]));
      const missing = all.filter(x => !got.has(x.n)).sort((a, b) => a.r - b.r);
      L.push('', 'Ещё не выпадали: ' + missing.length + ' из ' + all.length);
      if (missing.length) L.push(missing.slice(0, 12).map(x => x.n + ' (' + (x.r / 10).toLocaleString('ru-RU') + '%)').join(', ') + (missing.length > 12 ? '…' : ''));
    }
    say(uid, L.join('\n'), { kb:[[{ text:'‹ ' + def.name, data:'st:' + def.id }, { text:'‹ Статистика', data:'stats' }]], gbGift:def.id });
  }

  /** Самые редкие выпущенные NFT: по шансу модели (Telegram), фона и узора */
  function statRare(uid) {
    const all = [];
    const eat = g => {
      if (!g || !g.isNft) return;
      const cat = tgCatalog[g.giftId];
      if (!cat) return;
      const find = (list, n) => { const x = (list || []).find(y => y.n === n); return x ? x.r / 1000 : 1; };
      const p = find(cat.models, g.nftModelName) * find(cat.backdrops, g.nftGradientName) * (g.nftPatternName ? find(cat.patterns, g.nftPatternName) : 1);
      all.push({ g, p });
    };
    for (const l of userGifts.values()) (l || []).forEach(eat);
    for (const l of channelGifts.values()) (l || []).forEach(eat);
    nftListings.forEach(l => eat(l.nft));
    all.sort((a, b) => a.p - b.p);
    const L = ['🏆 Самые редкие NFT (по шансу модели × фона × узора)', ''];
    if (!all.length) L.push('Пока нет NFT из коллекций Telegram.');
    all.slice(0, 10).forEach(({ g, p }, i) => L.push((i + 1) + '. ' + (g.giftName || g.giftId) + ' ' + (g.nftTag || '') + ' — ' +
      [g.nftModelName, g.nftGradientName, g.nftPatternName].filter(Boolean).join(' / ') + ' · 1 к ' + fmt(1 / p)));
    say(uid, L.join('\n'), { kb:[[{ text:'‹ Статистика', data:'stats' }]] });
  }

  /** Экран подписи */
  function sigScreen(uid) {
    if (!store.awaitSig.includes(uid)) store.awaitSig.push(uid);
    const cur = sigOf(uid), owned = botGiftsOf(uid).length;
    const kb = [];
    if (cur && owned) kb.push([{ text:'Подписать все купленные (' + owned + ')', data:'sigall', confirm:'Поставить подпись «' + cur + '» на все ' + owned + ' подарков из бота?' }]);
    if (cur) kb.push([{ text:'Убрать подпись', data:'sigdel' }]);
    kb.push([{ text:'‹ Все подарки', data:'menu' }]);
    say(uid, (cur ? 'Текущая подпись: «' + cur + '»\n\n' : '') +
      'Отправьте текст подписи одним сообщением (до ' + SIG_MAX + ' символов).\n' +
      'Она будет у всех подарков, которые вы купите через бота, — сразу у всей партии.', { kb });
  }
  function setSig(uid, text) {
    store.awaitSig = store.awaitSig.filter(x => x !== uid);
    text = String(text || '').replace(/\s+/g, ' ').trim().slice(0, SIG_MAX);
    if (!text) return sigScreen(uid);
    store.sig[uid] = text;
    d.scheduleSave();
    const owned = botGiftsOf(uid).length;
    const kb = [];
    if (owned) kb.push([{ text:'Подписать и купленные раньше (' + owned + ')', data:'sigall' }]);
    kb.push([{ text:'‹ Все подарки', data:'menu' }]);
    say(uid, '✍️ Подпись сохранена: «' + text + '»\nОна будет у всех подарков, которые вы купите через бота.', { kb });
  }
  function signAll(uid) {
    const sig = sigOf(uid), list = botGiftsOf(uid);
    if (!sig) return sigScreen(uid);
    list.forEach(g => { g.msg = sig; });
    d.scheduleSave();
    const u = users.get(uid);
    d.safeSend(u && u.ws, { type:'user_gifts', userId:uid, gifts:userGifts.get(uid) || [], ordered:!!(u && u.giftsOrdered) });
    say(uid, '✅ Подпись «' + sig + '» поставлена на ' + list.length + ' подарков.', { kb:[[{ text:'‹ Все подарки', data:'menu' }]] });
  }

  /** Нажатие кнопки под сообщением бота */
  function callback(uid, data) {
    data = String(data || '');
    if (data !== 'sig') store.awaitSig = store.awaitSig.filter(x => x !== uid);
    if (data === 'menu') return menu(uid);
    if (data === 'sig') return sigScreen(uid);
    if (data === 'stats') return statsMenu(uid);
    if (data === 'strare') return statRare(uid);
    if (data === 'sigall') return signAll(uid);
    if (data === 'sigdel') { delete store.sig[uid]; d.scheduleSave(); return say(uid, 'Подпись убрана. Новые подарки будут без подписи.', { kb:[[{ text:'‹ Все подарки', data:'menu' }]] }); }
    if (data === 'mute') {
      const i = store.muted.indexOf(uid);
      if (i === -1) store.muted.push(uid); else store.muted.splice(i, 1);
      d.scheduleSave();
      return say(uid, i === -1 ? '🔕 Уведомления о новых подарках выключены' : '🔔 Буду сообщать о новых подарках', { kb:[[{ text:'‹ Все подарки', data:'menu' }]] });
    }
    const [k, id, n] = data.split(':');
    if (k === 'g') return card(uid, defOf(id));
    if (k === 'b') return buy(uid, defOf(id), Number(n));
    if (k === 'st') return statCard(uid, defOf(id));
    if (k === 'sm') return statList(uid, defOf(id), n);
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
    /** Сообщение боту: /sign текст или ответ на «отправьте подпись» — сохранить подпись, иначе меню */
    onMessage(uid, text) {
      const s = String(text || '').trim();
      setTimeout(() => {
        const m = /^\/sign(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(s);
        if (m) return m[1] && m[1].trim() ? setSig(uid, m[1]) : sigScreen(uid);
        // /stats — статистика; /stats Plush Pepe — сразу карточка подарка
        const st = /^\/stats?(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(s);
        if (st) {
          store.awaitSig = store.awaitSig.filter(x => x !== uid);
          const q = String(st[1] || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
          if (!q) return statsMenu(uid);
          const def = statGifts().find(g => g.id.toLowerCase().replace(/[_-]/g, '') === q || g.name.toLowerCase().replace(/[\s_-]+/g, '') === q)
                   || statGifts().find(g => g.name.toLowerCase().replace(/[\s_-]+/g, '').includes(q));
          return def ? statCard(uid, def) : say(uid, 'Подарок «' + st[1].trim() + '» не найден', { kb:[[{ text:'📊 Все подарки', data:'stats' }]] });
        }
        if (store.awaitSig.includes(uid) && s && !s.startsWith('/') && !s.startsWith('{')) return setSig(uid, s);
        store.awaitSig = store.awaitSig.filter(x => x !== uid);
        menu(uid);
      }, 400);
    },
    handle(uid, msg) {
      if (!msg || msg.type !== 'gb_cb') return false;
      if (uid) callback(uid, msg.data);
      return true;
    },
    checkNewGifts,
  };
};
