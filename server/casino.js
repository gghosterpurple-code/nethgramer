/**
 * Казино Nethgram: кейсы, «Ракета» (crash) и апгрейд подарков/NFT.
 * Играют на виртуальные звёзды, подарки и NFT. Всё решает сервер: клиент только показывает анимацию.
 *
 * Ценность предметов: обычный подарок — его цена в магазине, NFT — цена × NFT_MULT
 * (столько стоит купить подарок и улучшить его).
 * Преимущество казино заложено в параметрах ниже (RTP — сколько в среднем возвращается игроку).
 */
const crypto = require('crypto');

const NFT_MULT      = 1.15;   // NFT ценнее обычного подарка на стоимость улучшения
const CASE_RTP      = 0.90;   // кейсы в среднем возвращают 90% цены
const ROCKET_RTP    = 0.96;   // ракета: 4% преимущество казино
const ROCKET_K      = 0.12;   // скорость роста множителя: x2 за ~5.8 c, x10 за ~19 c
const ROCKET_MAX    = 100;    // выше ×100 ракета не летит
const ROCKET_LEAD   = 1200;   // мс обратного отсчёта перед стартом
const ROCKET_MIN    = 10, ROCKET_MAX_BET = 100000;
const UP_EDGE       = 0.92;   // апгрейд: шанс = 92% от честного
const UP_MAX_CHANCE = 0.80;
const UP_MIN_CHANCE = 0.01;
const UP_MIN_STARS  = 10, MAX_STAKE = 5000000;
// нельзя ставить, выиграть и получить в казино
const BANNED        = new Set(['durov_cap',
  // подарки 14.12.2026 — только магазин и бот Gifts
  'calendar', 'evil_eye', 'electric_skull', 'toy_bear', 'bonded_ring', 'nail_bracelet', 'heart_locket', 'perfume_bottle', 'redo', 'keycap',
  // 21.12.2026
  'teddy_bear', 'ion_gem',
  // 22.12.2026
  'new_year_snake',
  // 23.12.2026
  'snoop_cigar', 'hoarse_horse']);
const MAX_OPEN      = 10;     // сколько кейсов можно открыть за раз
const SOLD_MULT     = 300;    // подарок распродан в магазине — в казино он стоит в 300 раз дороже
const FEED_SIZE     = 15;
const MAX_TEMP_MIN  = 30 * 1440;   // /addcasino — не дольше 30 дней

// Кейсы: содержимое. Вероятности подбираются автоматически так, чтобы средний выигрыш был CASE_RTP от цены
const CASE_DEFS = [
  { id:'drop', name:'Мелочь', price:10, color:'#8e8e93', items:[
    { kind:'stars', amount:2 }, { kind:'stars', amount:4 }, { kind:'stars', amount:8 }, { kind:'stars', amount:15 }, { kind:'stars', amount:40 },
    { kind:'gift', giftId:'candy_cane' },
    { kind:'nft', giftId:'candy_cane' } ] },
  { id:'starter', name:'Новичок', price:25, color:'#3390ec', items:[
    { kind:'stars', amount:5 }, { kind:'stars', amount:10 }, { kind:'stars', amount:20 }, { kind:'stars', amount:40 }, { kind:'stars', amount:100 },
    { kind:'gift', giftId:'candy_cane' }, { kind:'gift', giftId:'wine' }, { kind:'gift', giftId:'lollipop' },
    { kind:'nft', giftId:'candy_cane' }, { kind:'nft', giftId:'wine' } ] },
  { id:'sweet', name:'Сладкое', price:60, color:'#ff6b9a', items:[
    { kind:'stars', amount:10 }, { kind:'stars', amount:25 }, { kind:'stars', amount:60 }, { kind:'stars', amount:150 },
    { kind:'gift', giftId:'candy_cane' }, { kind:'gift', giftId:'lollipop' }, { kind:'gift', giftId:'cake' },
    { kind:'nft', giftId:'candy_cane' }, { kind:'nft', giftId:'cake' } ] },
  { id:'bar', name:'Бар', price:90, color:'#b5651d', items:[
    { kind:'stars', amount:15 }, { kind:'stars', amount:40 }, { kind:'stars', amount:100 }, { kind:'stars', amount:250 },
    { kind:'gift', giftId:'wine' }, { kind:'gift', giftId:'cigarette' },
    { kind:'nft', giftId:'wine' }, { kind:'nft', giftId:'cigarette' } ] },
  { id:'newyear', name:'Новый год', price:120, color:'#e0313b', items:[
    { kind:'stars', amount:20 }, { kind:'stars', amount:50 }, { kind:'stars', amount:150 }, { kind:'stars', amount:400 },
    { kind:'gift', giftId:'mittens' }, { kind:'gift', giftId:'candy_cane' }, { kind:'gift', giftId:'new_year_sock' }, { kind:'gift', giftId:'santa_hat' } ] },
  { id:'cats', name:'Котики', price:150, color:'#ff9f0a', items:[
    { kind:'stars', amount:30 }, { kind:'stars', amount:80 }, { kind:'stars', amount:200 }, { kind:'stars', amount:500 },
    { kind:'gift', giftId:'scared_cat' }, { kind:'gift', giftId:'heart' }, { kind:'gift', giftId:'spy_agaric' }, { kind:'gift', giftId:'cake' },
    { kind:'nft', giftId:'scared_cat' }, { kind:'nft', giftId:'spy_agaric' }, { kind:'nft', giftId:'cake' } ] },
  { id:'date', name:'Свидание', price:250, color:'#ff375f', items:[
    { kind:'stars', amount:50 }, { kind:'stars', amount:120 }, { kind:'stars', amount:300 }, { kind:'stars', amount:800 },
    { kind:'gift', giftId:'heart' }, { kind:'gift', giftId:'wine' }, { kind:'gift', giftId:'peach' }, { kind:'gift', giftId:'cake' },
    { kind:'nft', giftId:'wine' }, { kind:'nft', giftId:'cake' } ] },
  { id:'mystic', name:'Мистика', price:400, color:'#5e5ce6', items:[
    { kind:'stars', amount:80 }, { kind:'stars', amount:200 }, { kind:'stars', amount:500 }, { kind:'stars', amount:1200 },
    { kind:'gift', giftId:'spy_agaric' }, { kind:'gift', giftId:'astral_shard' }, { kind:'gift', giftId:'light_sword' }, { kind:'gift', giftId:'frog' },
    { kind:'nft', giftId:'spy_agaric' }, { kind:'nft', giftId:'astral_shard' } ] },
  { id:'pepe', name:'Пепе', price:800, color:'#34c759', items:[
    { kind:'stars', amount:200 }, { kind:'stars', amount:500 }, { kind:'stars', amount:1500 },
    { kind:'gift', giftId:'astral_shard' }, { kind:'gift', giftId:'frog' }, { kind:'gift', giftId:'light_sword' }, { kind:'gift', giftId:'plush_pepe' },
    { kind:'nft', giftId:'cake' }, { kind:'nft', giftId:'astral_shard' }, { kind:'nft', giftId:'plush_pepe' } ] },
  { id:'nftonly', name:'Только NFT', price:1200, color:'#30b0c7', items:[
    { kind:'nft', giftId:'candy_cane' }, { kind:'nft', giftId:'wine' }, { kind:'nft', giftId:'scared_cat' }, { kind:'nft', giftId:'spy_agaric' }, { kind:'nft', giftId:'cake' }, { kind:'nft', giftId:'astral_shard' }, { kind:'nft', giftId:'cigarette' }, { kind:'nft', giftId:'plush_pepe' }, { kind:'nft', giftId:'rolex_watch' } ] },
  { id:'lux', name:'Люкс', price:3000, color:'#af52de', items:[
    { kind:'stars', amount:800 }, { kind:'stars', amount:2000 }, { kind:'stars', amount:6000 },
    { kind:'gift', giftId:'cigarette' }, { kind:'gift', giftId:'rolex_watch' }, { kind:'gift', giftId:'peach' }, { kind:'gift', giftId:'signet_ring' },
    { kind:'nft', giftId:'cigarette' }, { kind:'nft', giftId:'rolex_watch' }, { kind:'nft', giftId:'plush_pepe' } ] },
  { id:'rare', name:'Раритет', price:4000, color:'#c9a227', items:[
    { kind:'stars', amount:1000 }, { kind:'stars', amount:3000 }, { kind:'stars', amount:10000 },
    { kind:'gift', giftId:'facepalm' }, { kind:'gift', giftId:'spy_agaric' }, { kind:'gift', giftId:'astral_shard' }, { kind:'gift', giftId:'signet_ring' },
    { kind:'nft', giftId:'spy_agaric' }, { kind:'nft', giftId:'astral_shard' } ] },
  { id:'oligarch', name:'Олигарх', price:8000, color:'#1c1c1e', items:[
    { kind:'stars', amount:2000 }, { kind:'stars', amount:5000 }, { kind:'stars', amount:20000 },
    { kind:'gift', giftId:'hat' }, { kind:'gift', giftId:'peach' }, { kind:'gift', giftId:'signet_ring' }, { kind:'gift', giftId:'plush_pepe' },
    { kind:'nft', giftId:'plush_pepe' }, { kind:'nft', giftId:'rolex_watch' } ] },
];

/** Случайное число [0, 1) из криптографического генератора */
const rnd = () => crypto.randomBytes(6).readUIntBE(0, 6) / 2 ** 48;

module.exports = function createCasino(d) {
  const { users, userGifts, GIFT_DEFS, NFT_MODELS_BY_GIFT, NFT_GRADIENTS, loans, giftStock, giftMarket } = d;
  const tgNftRoll = d.tgNftRoll || (() => null);
  const defOf = id => GIFT_DEFS.find(x => x.id === id);
  // Подарки, добавленные админом на время (/addcasino): giftId -> до какого момента. На это время запрет BANNED не действует
  const temp = d.store.temp;
  const tempUntil = id => (temp[id] > Date.now() ? temp[id] : 0);
  const alwaysIn = def => !!def && !def.hidden && !def.adminOnly && !BANNED.has(def.id);
  const playable = def => !!def && (alwaysIn(def) || (!def.adminOnly && tempUntil(def.id) > 0));    // можно выиграть
  const stakeable = def => def && def.price > 0 && (!BANNED.has(def.id) || tempUntil(def.id) > 0);  // можно поставить (любой, кроме BANNED)
  // распродан = лимитированный подарок, которого больше нет в магазине
  const soldOut = def => !!(def && def.limited && giftStock && !(giftStock.get(def.id) > 0));
  // Цена подарка — как на бирже VELO$IPE (текущий курс); распроданный в магазине — цена ×300;
  // подарки, которых нет на бирже (скрытые), — по цене магазина
  const rateOf = def => { const g = giftMarket && giftMarket.get(def.id); return g && g.rate > 0 ? g.rate : 0; };
  const baseValue = def => soldOut(def) ? Math.max(def.price * SOLD_MULT, rateOf(def)) : (rateOf(def) || def.price);
  const giftValue = (giftId, nft) => { const def = defOf(giftId); return def ? Math.round(baseValue(def) * (nft ? NFT_MULT : 1)) : 0; };
  const prizeValue = p => p.kind === 'stars' ? p.amount : giftValue(p.giftId, p.kind === 'nft');
  const itemValue = g => {
    const def = defOf(g.giftId);
    if (!stakeable(def)) return 0;
    return Math.round(baseValue(def) * (g.isNft ? NFT_MULT : 1));
  };
  const prizeView = p => {
    const v = { kind:p.kind, value:prizeValue(p) };
    if (p.kind === 'stars') v.amount = p.amount;
    else { v.giftId = p.giftId; v.name = (defOf(p.giftId) || {}).name || p.giftId; if (soldOut(defOf(p.giftId))) v.sold = true; if (tempUntil(p.giftId)) v.until = tempUntil(p.giftId); }
    return v;
  };

  // ── Кейсы: веса w = value^(−α); α подбираем бинарным поиском под нужный RTP ──
  // ценность распроданных подарков меняется — шансы пересчитываем, когда меняется набор распроданных
  /** Временный подарок кладём в 3 кейса, цена которых ближе всего к его ценности (и его NFT, если он улучшается) */
  function tempItemsByCase() {
    const out = {};
    for (const id of Object.keys(temp)) {
      const def = defOf(id);
      if (!def || !tempUntil(id) || !playable(def)) continue;
      const v = giftValue(id, false), far = c => Math.abs(Math.log(v / (c.price * 2)));
      CASE_DEFS.filter(c => !c.items.some(p => p.giftId === id) && (c.id !== 'nftonly' || NFT_MODELS_BY_GIFT[id])).sort((a, b) => far(a) - far(b)).slice(0, 3).forEach(c => {
        const list = out[c.id] = out[c.id] || [];
        if (c.id !== 'nftonly') list.push({ kind:'gift', giftId:id });
        if (NFT_MODELS_BY_GIFT[id]) list.push({ kind:'nft', giftId:id });
      });
    }
    return out;
  }
  function buildCase(c, extra) {
    const items = c.items.concat(extra || []).filter(p => p.kind === 'stars' || (playable(defOf(p.giftId)) && (p.kind !== 'nft' || NFT_MODELS_BY_GIFT[p.giftId])));
    const vals = items.map(prizeValue);
    const target = c.price * CASE_RTP;
    const ev = a => { let s = 0, w = 0; vals.forEach(v => { const x = Math.pow(v, -a); s += v * x; w += x; }); return s / w; };
    let lo = 0, hi = 20;
    for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2; if (ev(mid) > target) lo = mid; else hi = mid; }
    const ws = vals.map(v => Math.pow(v, -(lo + hi) / 2)), tot = ws.reduce((a, b) => a + b, 0);
    const probs = ws.map(w => w / tot);
    return { id:c.id, name:c.name, price:c.price, color:c.color, items, probs, rtp:ev((lo + hi) / 2) / c.price };
  }
  let caseCache = { sig:null, list:[] };
  function cases() {
    const sig = GIFT_DEFS.map(x => x.id + (soldOut(x) ? '!' : '') + Math.round(baseValue(x)) + (tempUntil(x.id) ? 't' : '')).join(',');
    if (sig !== caseCache.sig) { const extra = tempItemsByCase(); caseCache = { sig, list:CASE_DEFS.map(c => buildCase(c, extra[c.id])) }; }
    return caseCache.list;
  }

  const rockets = new Map();   // userId -> раунд ракеты
  const feed = [];             // последние крупные выигрыши всех игроков
  const myCrashes = new Map(); // userId -> последние точки взрыва

  // ── Вспомогательное ──
  const socketOf = uid => { const u = users.get(uid); return u && u.ws; };
  const push = (uid, obj) => d.safeSend(socketOf(uid), obj);
  const syncGifts = uid => push(uid, { type:'user_gifts', userId:uid, gifts:userGifts.get(uid) || [], ordered:!!(users.get(uid) || {}).giftsOrdered });
  const syncAll = uid => { push(uid, d.starsSyncMsg(uid)); syncGifts(uid); };
  const blocked = uid => loans.has(uid) ? 'Пока есть кредит, казино недоступно. Сначала погасите долг' : null;
  const nameOf = uid => (users.get(uid) || {}).name || 'Игрок';
  const addFeed = (uid, what, mult) => {
    feed.unshift({ name:nameOf(uid), what, mult:mult || null, ts:Date.now() });
    if (feed.length > FEED_SIZE) feed.length = FEED_SIZE;
  };

  /** Выдать приз: звёзды, подарок или новый NFT (модель и фон — случайные) */
  function grant(uid, p) {
    if (p.kind === 'stars') { d.addStarsTo(uid, p.amount); d.econFor(uid, 'got', 'casino', p.amount); return null; }
    const def = defOf(p.giftId), now = Date.now();
    let g = { giftId:def.id, giftName:def.name, giftPrice:def.price, fromId:'casino', fromName:'Казино', msg:'', ts:now };
    if (p.kind === 'nft') {
      const models = NFT_MODELS_BY_GIFT[def.id];
      const model = models[Math.floor(rnd() * models.length)];
      const gradient = NFT_GRADIENTS[Math.floor(rnd() * NFT_GRADIENTS.length)];
      // подарки из коллекций Telegram — с настоящими моделью, фоном и узором
      const look = tgNftRoll(def.id, rnd) || { nftModel:model.id, nftModelName:model.name, nftGradient:gradient.css, nftGradientName:gradient.name };
      const num = d.nextFreeNftNumber(def.id);
      g = { ...g, isNft:true, ...look,
            nftNumber:num, nftTag:'#' + def.name.replace(/[^a-zA-Z0-9]/g, '') + num,
            nftSerial:'NFT-' + now.toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase(),
            nftOwnerId:uid, nftTs:now };
    }
    if (!userGifts.has(uid)) userGifts.set(uid, []);
    d.pushGiftUnique(userGifts.get(uid), g);
    return g;
  }

  /** Забрать ставку предметом: подарок пропадает из профиля (и снимается, если был надет) */
  function takeItem(uid, giftTs) {
    const list = userGifts.get(uid) || [];
    const i = list.findIndex(g => String(g.ts) === String(giftTs));
    if (i === -1) return { err:'Подарок не найден' };
    const g = list[i], value = itemValue(g);
    if (!value) return { err:g.giftId === 'durov_cap' ? 'Durov Cap нельзя ставить в казино' : 'Этот подарок нельзя поставить' };
    list.splice(i, 1);
    d.unwearIfWorn(uid, g.ts);
    return { gift:g, value };
  }
  function returnItem(uid, g) {
    if (!userGifts.has(uid)) userGifts.set(uid, []);
    d.pushGiftUnique(userGifts.get(uid), g);
  }
  const itemLabel = g => (g.isNft ? 'NFT ' : '') + (g.giftName || g.giftId) + (g.nftTag ? ' ' + g.nftTag : '');
  const prizeLabel = p => p.kind === 'stars' ? p.amount.toLocaleString('ru-RU') + ' ⭐' : (p.kind === 'nft' ? 'NFT ' : '') + ((defOf(p.giftId) || {}).name || p.giftId);

  const tempList = () => Object.keys(temp).map(id => ({ def:defOf(id), until:tempUntil(id) })).filter(x => x.def && x.until).sort((a, b) => a.until - b.until);
  function stateView(uid) {
    const mine = (userGifts.get(uid) || []).map(g => ({ g, value:itemValue(g) })).filter(x => x.value > 0)
      .sort((a, b) => b.value - a.value).slice(0, 200)
      .map(({ g, value }) => ({ ts:g.ts, giftId:g.giftId, giftName:g.giftName, isNft:!!g.isNft, nftModel:g.nftModel || null,
                               nftGradient:g.nftGradient || null, nftPattern:g.nftPattern, nftPatternColor:g.nftPatternColor,
                               nftTag:g.nftTag || null, value, sold:soldOut(defOf(g.giftId)) || undefined }));
    const targets = [];
    GIFT_DEFS.filter(playable).forEach(def => {
      const sold = soldOut(def) || undefined;
      targets.push({ kind:'gift', giftId:def.id, name:def.name, value:giftValue(def.id, false), sold, until:tempUntil(def.id) || undefined });
      if (NFT_MODELS_BY_GIFT[def.id]) targets.push({ kind:'nft', giftId:def.id, name:def.name, value:giftValue(def.id, true), sold, until:tempUntil(def.id) || undefined });
    });
    targets.sort((a, b) => a.value - b.value);
    const r = rockets.get(uid);
    return {
      type:'casino_state', now:Date.now(),
      cases:cases().map(c => ({ id:c.id, name:c.name, price:c.price, color:c.color, rtp:Math.round(c.rtp * 1000) / 10,
                              items:c.items.map((p, i) => ({ ...prizeView(p), chance:c.probs[i] })) })),
      temp:tempList().map(x => ({ giftId:x.def.id, name:x.def.name, until:x.until })),
      targets, mine, feed, crashes:myCrashes.get(uid) || [],
      params:{ upEdge:UP_EDGE, upMax:UP_MAX_CHANCE, upMin:UP_MIN_CHANCE, upMinStars:UP_MIN_STARS, maxStake:MAX_STAKE,
               rocketK:ROCKET_K, rocketMin:ROCKET_MIN, rocketMaxBet:ROCKET_MAX_BET, rocketMax:ROCKET_MAX, nftMult:NFT_MULT, maxOpen:MAX_OPEN },
      rocket: r && !r.done ? { id:r.id, start:r.start, bet:r.value, auto:r.auto, item:r.gift ? itemLabel(r.gift) : null } : null,
      blocked:blocked(uid),
    };
  }

  // ── Ракета ──
  const multAt = ms => ms <= 0 ? 1 : Math.floor(Math.exp(ROCKET_K * ms / 1000) * 100) / 100;
  const msFor = m => Math.log(m) / ROCKET_K * 1000;
  function crashPoint() {
    const c = ROCKET_RTP / (1 - rnd());
    return c < 1.01 ? 1 : Math.min(ROCKET_MAX, Math.floor(c * 100) / 100);
  }
  function rocketEnd(uid, r, win, mult) {
    if (r.done) return;
    r.done = true;
    clearTimeout(r.crashTimer); clearTimeout(r.autoTimer);
    rockets.delete(uid);
    let payout = 0;
    if (win) {
      // Подарок при ставке конвертируется в звёзды по показанной цене казино.
      // Формула выплаты одинакова для подарка и ставки звёздами.
      payout = Math.floor(r.value * mult);
      if (payout > 0) { d.addStarsTo(uid, payout); d.econFor(uid, 'got', 'casino', payout); }
      if (mult >= 5) addFeed(uid, 'ракета · ' + (r.gift ? itemLabel(r.gift) : r.value.toLocaleString('ru-RU') + ' ⭐'), mult);
    }
    const hist = myCrashes.get(uid) || [];
    hist.unshift(r.crash); if (hist.length > 12) hist.length = 12; myCrashes.set(uid, hist);
    d.scheduleSave();
    push(uid, { type:'casino_rocket_end', id:r.id, win, mult, crash:r.crash, payout, item:r.gift ? itemLabel(r.gift) : null, lostTs:!win && r.gift ? r.gift.ts : null });
    syncAll(uid);
  }

  function rocketStart(uid, msg, send) {
    if (rockets.has(uid)) return send({ type:'casino_error', text:'Ракета уже летит' });
    const auto = Number(msg.auto) >= 1.01 ? Math.min(ROCKET_MAX, Math.floor(Number(msg.auto) * 100) / 100) : null;
    let value, gift = null;
    if (msg.stake === 'item') {
      const t = takeItem(uid, msg.giftTs);
      if (t.err) return send({ type:'casino_error', text:t.err });
      gift = t.gift; value = t.value;
    } else {
      value = Math.floor(Number(msg.amount));
      if (!(value >= ROCKET_MIN && value <= ROCKET_MAX_BET)) return send({ type:'casino_error', text:'Ставка: от ' + ROCKET_MIN + ' до ' + ROCKET_MAX_BET.toLocaleString('ru-RU') + ' ⭐' });
      if (!d.trySpendStars(uid, value, 'casino')) return send({ type:'casino_error', text:'Недостаточно звёзд' });
    }
    const r = { id:crypto.randomBytes(6).toString('hex'), value, gift, auto, crash:crashPoint(), start:Date.now() + ROCKET_LEAD, done:false };
    rockets.set(uid, r);
    r.crashTimer = setTimeout(() => rocketEnd(uid, r, false, r.crash), ROCKET_LEAD + msFor(r.crash));
    if (auto && auto < r.crash) r.autoTimer = setTimeout(() => rocketEnd(uid, r, true, auto), ROCKET_LEAD + msFor(auto));
    d.scheduleSave();
    send({ type:'casino_rocket_start', id:r.id, start:r.start, now:Date.now(), bet:value, auto, item:gift ? itemLabel(gift) : null, takenTs:gift ? gift.ts : null });
    syncAll(uid);
  }

  function rocketCashout(uid) {
    const r = rockets.get(uid);
    if (!r || r.done) return;
    const t = Date.now() - r.start;
    if (t < 0) return rocketEnd(uid, r, true, 1);   // до старта — ставка возвращается
    const m = multAt(t);
    if (m >= r.crash) return rocketEnd(uid, r, false, r.crash);
    rocketEnd(uid, r, true, m);
  }

  // ── Апгрейд ──
  function upgrade(uid, msg, send) {
    const to = msg.to || {};
    const def = defOf(to.giftId);
    if (def && !playable(def)) { send({ type:'casino_error', text:def.name + ' сейчас нет в казино' }); send(stateView(uid)); return; }
    if (!def || (to.kind !== 'gift' && to.kind !== 'nft') || (to.kind === 'nft' && !NFT_MODELS_BY_GIFT[def.id]))
      return send({ type:'casino_error', text:'Цель не найдена' });
    const target = { kind:to.kind, giftId:def.id }, vt = prizeValue(target);
    // считаем шанс до списания ставки
    let vin;
    if (msg.from && msg.from.kind === 'item') {
      const g = (userGifts.get(uid) || []).find(x => String(x.ts) === String(msg.from.giftTs));
      vin = g ? itemValue(g) : 0;
      if (!vin) return send({ type:'casino_error', text:g && g.giftId === 'durov_cap' ? 'Durov Cap нельзя ставить в казино' : 'Подарок нельзя поставить' });
    } else {
      vin = Math.floor(Number(msg.from && msg.from.amount));
      if (!(vin >= UP_MIN_STARS)) return send({ type:'casino_error', text:'Минимум ' + UP_MIN_STARS + ' ⭐' });
      if (vin > MAX_STAKE) return send({ type:'casino_error', text:'Слишком большая ставка' });
    }
    if (vt <= vin * 1.05) return send({ type:'casino_error', text:'Выберите цель дороже ставки' });
    const chance = Math.min(UP_MAX_CHANCE, UP_EDGE * vin / vt);
    if (chance < UP_MIN_CHANCE) return send({ type:'casino_error', text:'Шанс меньше 1% — выберите цель дешевле' });
    // курс подарка успел измениться, и шанс стал заметно ниже показанного — ставку не берём, показываем новый шанс
    if (Number(msg.chance) > 0 && chance < Number(msg.chance) - 0.005) {
      send({ type:'casino_error', text:'Цены изменились, шанс теперь ' + (chance * 100).toFixed(1) + '%. Нажмите ещё раз, если согласны' });
      send(stateView(uid));
      return;
    }
    let lost = null;
    if (msg.from.kind === 'item') {
      const t = takeItem(uid, msg.from.giftTs);
      if (t.err) return send({ type:'casino_error', text:t.err });
      lost = t.gift;
    } else if (!d.trySpendStars(uid, vin, 'casino')) return send({ type:'casino_error', text:'Недостаточно звёзд' });
    const roll = rnd(), win = roll < chance;
    const gift = win ? grant(uid, target) : null;
    if (win && vt / vin >= 3) addFeed(uid, 'апгрейд · ' + prizeLabel(target), Math.round(vt / vin * 10) / 10);
    d.scheduleSave();
    send({ type:'casino_upgrade_result', win, roll, chance, prize:prizeView(target), gift, lostTs:lost ? lost.ts : null });
    syncAll(uid);
  }

  // ── Кейсы ──
  function openCase(uid, msg, send) {
    const c = cases().find(x => x.id === msg.caseId);
    if (!c) return send({ type:'casino_error', text:'Кейс не найден' });
    const n = Math.max(1, Math.min(MAX_OPEN, Math.floor(Number(msg.count) || 1)));
    if (!d.trySpendStars(uid, c.price * n, 'casino')) return send({ type:'casino_error', text:'Недостаточно звёзд: нужно ' + (c.price * n).toLocaleString('ru-RU') + ' ⭐' });
    const results = [];
    for (let k = 0; k < n; k++) {
      let x = rnd(), idx = 0;
      while (idx < c.probs.length - 1 && x >= c.probs[idx]) { x -= c.probs[idx]; idx++; }
      const p = c.items[idx];
      const gift = grant(uid, p);
      if (prizeValue(p) >= c.price * 3) addFeed(uid, prizeLabel(p) + ' · «' + c.name + '»');
      results.push({ index:idx, prize:prizeView(p), gift });
    }
    d.scheduleSave();
    send({ type:'casino_case_result', caseId:c.id, count:n, results, prize:results[0].prize, gift:results[0].gift });
    syncAll(uid);
  }

  /** Обработать сообщение казино. Возвращает true, если сообщение было для казино. */
  function handle(uid, msg, send) {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('casino_')) return false;
    if (!uid) return true;
    if (msg.type === 'casino_get') { send(stateView(uid)); return true; }
    if (msg.type === 'casino_rocket_cashout') { rocketCashout(uid); return true; }
    const b = blocked(uid);
    if (b) { send({ type:'casino_error', text:b }); return true; }
    if (msg.type === 'casino_open_case') openCase(uid, msg, send);
    else if (msg.type === 'casino_rocket_start') rocketStart(uid, msg, send);
    else if (msg.type === 'casino_upgrade') upgrade(uid, msg, send);
    return true;
  }

  /** При остановке сервера идущие раунды ракеты возвращают ставку (иначе она пропала бы) */
  function refundAll() {
    for (const [uid, r] of rockets) {
      if (r.done) continue;
      r.done = true; clearTimeout(r.crashTimer); clearTimeout(r.autoTimer);
      if (r.gift) returnItem(uid, r.gift); else d.addStarsTo(uid, r.value);
    }
    rockets.clear();
  }

  // ── Временные подарки: команды админа /addcasino и /delcasino ──
  /** Открытое у игроков казино само запросит новый список */
  const notifyChanged = () => { for (const u of users.values()) if (u && u.ws) d.safeSend(u.ws, { type:'casino_changed' }); };
  const left = until => {
    const m = Math.max(1, Math.ceil((until - Date.now()) / 60e3)), dd = Math.floor(m / 1440), h = Math.floor(m % 1440 / 60), mm = m % 60;
    return [dd && dd + ' д', h && h + ' ч', mm && mm + ' мин'].filter(Boolean).join(' ');
  };
  function sweepTemp() {
    let gone = false;
    for (const id of Object.keys(temp)) if (!tempUntil(id)) { delete temp[id]; gone = true; }
    if (gone) { d.scheduleSave(); notifyChanged(); }
  }
  setInterval(sweepTemp, 5000).unref();

  function adminCommand(text, isAdmin) {
    const t = String(text || '').trim(), m = /^\/(addcasino|delcasino)(?:\s+([\s\S]*))?$/i.exec(t);
    if (!m) return null;
    if (!isAdmin) return { text:'🔒 Команда доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const now = tempList(), LIST = now.length ? '\n\nСейчас временно в казино:\n' + now.map(x => '• ' + x.def.name + ' — ещё ' + left(x.until)).join('\n') : '';
    const USAGE = '⚠️ Использование: /addcasino [подарок] [минут]\n\nПример: /addcasino new year snake 60 — на час добавить New Year Snake в казино.\n/delcasino [подарок] — убрать раньше срока' + LIST;
    const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const find = q => norm(q) && GIFT_DEFS.find(x => !x.adminOnly && (norm(x.id) === norm(q) || norm(x.name) === norm(q)));
    const parts = (m[2] || '').trim().split(/\s+/).filter(Boolean);
    if (/^del/i.test(m[1])) {
      const def = find(parts.join(' '));
      if (!def || !tempUntil(def.id)) return { text:'⚠️ Такого временного подарка в казино нет.' + (LIST || '\n\nСейчас временных подарков нет.') };
      delete temp[def.id];
      d.scheduleSave(); notifyChanged();
      return { text:'🛑 ' + def.name + (alwaysIn(def) ? ' больше не выпадает из дополнительных кейсов.' : ' убран из казино.') };
    }
    if (parts.length < 2 || !/^\d+$/.test(parts[parts.length - 1])) return { text:USAGE };
    const min = Number(parts.pop()), q = parts.join(' '), def = find(q);
    if (!def) return { text:'⚠️ Подарок «' + q + '» не найден.\n\n' + USAGE };
    if (min < 1 || min > MAX_TEMP_MIN) return { text:'⚠️ Время — от 1 до ' + MAX_TEMP_MIN.toLocaleString('ru-RU') + ' минут (30 дней).' };
    if (alwaysIn(def) && CASE_DEFS.some(c => c.items.some(p => p.giftId === def.id))) return { text:'ℹ️ ' + def.name + ' и так всегда есть в казино.' };
    const again = tempUntil(def.id) > 0;
    temp[def.id] = Date.now() + min * 60e3;
    d.scheduleSave(); notifyChanged();
    const inCases = cases().filter(c => c.items.some(p => p.giftId === def.id)).map(c => '«' + c.name + '»');
    console.log('🎰 /addcasino: ' + def.name + ' на ' + min + ' мин.');
    return { text:'🎰 ' + def.name + (again ? ': новый срок в казино — ' : ' добавлен в казино на ') + left(temp[def.id]) + '.\n\n' +
      '• Апгрейд: можно выиграть' + (NFT_MODELS_BY_GIFT[def.id] ? ' (и его NFT)' : '') + '\n• Кейсы: ' + inCases.join(', ') + '\n• Можно ставить в апгрейде и ракете\n' +
      '• Ценность: ' + giftValue(def.id, false).toLocaleString('ru-RU') + ' ⭐' + (soldOut(def) ? ' (распродан, ×' + SOLD_MULT + ')' : '') +
      '\n\nПотом уйдёт сам. Убрать раньше: /delcasino ' + def.id };
  }

  return { handle, refundAll, cases, adminCommand, _test:{ crashPoint, multAt } };
};
