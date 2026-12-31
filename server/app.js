/**
 * NETHGRAM SERVER — full featured
 * Pure Node.js, no external dependencies
 */

const http = require('http');
const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const storage = require('./storage');
const { sendJson, historyPage } = require('./sync');
const { starTap } = require('./taps');

const PORT      = process.env.PORT || 3000;
// Пароль администратора задаётся только через переменную окружения.
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '').trim();
// Официальный канал новостей: все новые пользователи подписываются автоматически.
// Секрет для выдачи прав публикации задаётся только через переменную окружения.
const NEWS_CHANNEL_ID = 'neth_news';
const NEWS_CHANNEL_USERNAME = 'neth';
const NEWS_POSTER_COMMAND = String(process.env.NEWS_POSTER_COMMAND || '').trim();
const DATA_FILE  = storage.DATA_FILE;                       // data/data.json (локальный режим без БД)
const CLIENT_DIR = path.join(storage.ROOT_DIR, 'client');   // фронтенд
const STATIC_DIR = path.join(storage.ROOT_DIR, 'static');   // картинки, подарки, стикеры

// ── STATE ──
const users          = new Map();
const messages       = new Map();
const channels       = new Map();
const profileViews   = new Map(); // соединение -> открытый профиль
const pendingCodes   = new Map();
// ── ОБЛАЧНЫЙ ПАРОЛЬ ──
const tgApproved = new Map();       // цифры номера -> до какого времени действует подтверждение входа в Telegram
const verifiedPhones = new Map();   // цифры номера -> до какого времени действует подтверждённый код
const pwdAttempts    = new Map();   // цифры номера -> { n, lockUntil }
const CLOUD_PWD_MIN = 4, CLOUD_PWD_MAX = 128;
const CODE_VALID_MS = 10 * 60 * 1000, PWD_MAX_TRIES = 5, PWD_LOCK_MS = 5 * 60 * 1000;
// восстановление аккаунта через администратора: id аккаунта -> { code, exp, tries, sentAt }
const restoreCodes = new Map();
const RESTORE_VALID_MS = 30 * 60 * 1000, RESTORE_MAX_TRIES = 5, RESTORE_COOLDOWN_MS = 60 * 1000;
function hashCloudPwd(pwd, saltHex) {
  return crypto.scryptSync(String(pwd), Buffer.from(saltHex, 'hex'), 32).toString('hex');
}
function makeCloudPwd(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: hashCloudPwd(pwd, salt) };
}
function checkCloudPwd(u, pwd) {
  if (!u || !u.cloudPwd || typeof pwd !== 'string') return false;
  try {
    const a = Buffer.from(hashCloudPwd(pwd, u.cloudPwd.salt), 'hex');
    const b = Buffer.from(u.cloudPwd.hash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { return false; }
}
function validCloudPwd(pwd) {
  return typeof pwd === 'string' && pwd.length >= CLOUD_PWD_MIN && pwd.length <= CLOUD_PWD_MAX;
}
function sha256hex(x) { return crypto.createHash('sha256').update(String(x)).digest('hex'); }
function issueToken(u) {
  const tok = crypto.randomBytes(24).toString('hex');
  u.tokens = (u.tokens || []).concat(sha256hex(tok)).slice(-10);
  return tok;
}
function checkToken(u, tok) {
  return !!(u && typeof tok === 'string' && tok && (u.tokens || []).includes(sha256hex(tok)));
}
const giftStock      = new Map();
const userGifts      = new Map();
const nftCounters    = new Map();
const fakeMembers    = new Map();
const userStars      = new Map();
const dailyRewards   = new Map();   // userId -> время последней ежедневной награды
let tapStars = 0; // общий счётчик отдельно от больших графиков velosipe, чтобы не пересылать их при каждом начислении
const UNLIMITED_STARS = 999999999;   // баланс-метка режима /unlimited
const GIFT_SELL_RATE = 0.6;          // продажа подарка: 60% от цены (то же число в client.html)
// Лимит покупок: не больше GIFT_DAY_LIMIT подарков одного вида в сутки на человека (магазин + биржа)
const GIFT_DAY_LIMIT = 12;
const giftBuysToday  = new Map();   // userId -> {day, n:{giftId:count}}
// Настройка лимита из админки (/giftlimit): off — снят для всех, max — число в день, users — у кого снят лично
const giftLimitCfg = { off:false, max:GIFT_DAY_LIMIT, users:[] };
const giftLimitOff = uid => giftLimitCfg.off || nethgramAdminUsers.has(uid) || giftLimitCfg.users.includes(uid);
function giftBoughtToday(uid, giftId) {
  const r = giftBuysToday.get(uid);
  return r && r.day === dayKeyNow() ? (r.n[giftId] || 0) : 0;
}
/** Проверить лимит. Возвращает текст ошибки или null. Админы бота лимита не имеют. */
function giftLimitError(uid, def) {
  if (giftLimitOff(uid)) return null;
  const used = giftBoughtToday(uid, def.id), max = giftLimitCfg.max;
  return used >= max ? `Лимит: не больше ${max} «${def.name}» в день. Попробуйте завтра` : null;
}
function countGiftBuy(uid, giftId) {
  const day = dayKeyNow();
  let r = giftBuysToday.get(uid);
  if (!r || r.day !== day) { r = { day, n:{} }; giftBuysToday.set(uid, r); }
  r.n[giftId] = (r.n[giftId] || 0) + 1;
}
function dayKeyNow() { const d = new Date(); return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate(); }
const DAILY_REWARD = 50, DAILY_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const premiumUsernames = new Map();
const premiumUsers = new Set(); // у кого есть Nethgram Premium (выдаёт администратор: /premium @юзернейм)
const PROFILE_BG_IDS = new Set(['aurora','sunset','ocean','forest','candy','midnight','lava','mint','gold','rose','cosmic','carbon']);
const giveaways = new Map();       // giveawayId -> {id, channelId, prize, winnersCount, endDateStr, endDate, creatorId, participants:Set, ended, winners, msgId}
const nethgramAdminUsers = new Set();
const superUsers       = new Set(); // set by /setDev console command
const adminAuthLogs    = [];        // log of all /l auth events
let   aLogsActive      = false;     // /alogs real-time mode
const channelGifts   = new Map(); // channelId -> [{giftId, giftName, giftPrice, fromId, fromName, ts}]
const storyStore     = new Map(); // storyId -> история (server/stories.js)
const boostStore     = { list:[] }; // бусты каналов (server/boosts.js)
const casinoStore    = { temp:{} };           // подарки, временно добавленные в казино (/addcasino)
const auctionStore   = { list:[], seeded:{} }; // аукционы подарков (server/auctions.js)
const uploadTickets  = new Map(); // одноразовый пропуск на загрузку фото/видео истории -> { uid, exp }
let   globalSoldOut  = false;

// ── GIFT DEFINITIONS ──
const GIFT_DEFS = [
  { id:'candy_cane',  name:'Candy Cane',  price:15,    stock:50,   limited:true  },
  { id:'wine',        name:'Wine',        price:50,    stock:45,   limited:true  },
  { id:'lollipop',    name:'Lollipop',    price:75,    stock:100,  limited:true  },
  { id:'scared_cat',  name:'Scared Cat',  price:100,   stock:50,   limited:true  },
  { id:'heart',       name:'Heart',       price:175,   stock:45,   limited:true },
  { id:'spy_agaric',  name:'Spy Agaric',  price:200,   stock:10,   limited:true  },
  { id:'cake',        name:'Cake',        price:500,   stock:30,    limited:true  },
  { id:'astral_shard',name:'Crystal Ball',price:555,   stock:15,  limited:true  },
  { id:'plush_pepe',  name:'Plush Pepe',  price:2000,  stock:50,   limited:true  },
  { id:'duck',        name:'Duck',        price:7000,  stock:50,    limited:true, hidden:true },
  { id:'durov_cap',   name:'Durov Cap',   price:10000, stock:100,   limited:true },
  { id:'lime',        name:'Lime',        price:1000000, stock:15,  limited:true, hidden:true },
  { id:'zombie',      name:'Zombie',      price:9999999, stock:100, limited:true, hidden:true },
  { id:'facepalm',    name:'Facepalm',    price:3000,    stock:5,   limited:true  },
  { id:'medal',       name:'Medal',       price:4000,    stock:66,  limited:true, hidden:true },
  { id:'peach',       name:'Peach',       price:5000,    stock:35,  limited:true  },
  { id:'rolex_watch', name:'Watch',       price:2500,    stock:40,  limited:true  },
  { id:'signet_ring', name:'Signet Ring', price:10000,   stock:10,  limited:true  },
  { id:'cigarette',   name:'Cigarette',   price:1500,    stock:25,  limited:true  },
  { id:'light_sword', name:'Light Sword', price:1000,    stock:50,  limited:true  },
  { id:'frog',        name:'Frog',        price:750,     stock:30,  limited:true  },
  { id:'hat',         name:'Hat',         price:5000,    stock:75,  limited:true  },
  { id:'mittens',       name:'Mittens',        price:25,  stock:30, limited:true },
  { id:'new_year_sock', name:'New Year Sock',  price:200, stock:30, limited:true },
  { id:'santa_hat',     name:'Santa Hat',      price:500, stock:30, limited:true },
  { id:'calendar',       name:'Calendar',       price:350,   stock:20, limited:true },
  { id:'evil_eye',       name:'Evil Eye',       price:750,   stock:10, limited:true },
  { id:'electric_skull', name:'Electric Skull', price:2000,  stock:20, limited:true },
  { id:'toy_bear',       name:'Toy Bear',       price:3000,  stock:20, limited:true },
  { id:'bonded_ring',    name:'Bonded Ring',    price:10000, stock:10, limited:true },
  { id:'nail_bracelet',  name:'Nail Bracelet',  price:10000, stock:10, limited:true },
  { id:'heart_locket',   name:'Heart Locket',   price:15000, stock:7,  limited:true },
  { id:'perfume_bottle', name:'Perfume Bottle', price:25000, stock:5,  limited:true },
  { id:'redo',           name:'Redo',           price:5000,  stock:10, limited:true },
  { id:'keycap',         name:'Keycap',         price:1500,  stock:20, limited:true },
  { id:'teddy_bear',     name:'Teddy Bear',     price:15,    stock:5,  limited:true },
  { id:'ion_gem',        name:'Ion Gem',        price:500,   stock:8,  limited:true },   // 21.12.2026: улучшение есть, в казино нет
  { id:'new_year_snake', name:'New Year Snake', price:10,    stock:1,  limited:true },
  // 23.12.2026: улучшения из коллекций Telegram, в казино — только через /addcasino
  { id:'snoop_cigar',    name:'Snoop Cigar',    price:1000,  stock:20, limited:true },
  { id:'hoarse_horse',   name:'Hoarse Horse',   price:500,   stock:20, limited:true },
  { id:'test_gift_1', name:'Test Gift 1', price:10,    stock:5,     limited:true,  adminOnly:true },
  { id:'test_gift_2', name:'Test Gift 2', price:15,    stock:10,    limited:true,  adminOnly:true },
  { id:'test_nft',    name:'Test NFT',    price:1500,  stock:50,    limited:true,  adminOnly:true },
  { id:'test_nft_1',  name:'Test NFT 1',  price:7777,  stock:5,     limited:true,  adminOnly:true },
  { id:'Shard_test',  name:'Shard test',  price:999,   stock:25,    limited:true,  adminOnly:true },
  { id:'Test_flower', name:'Flower test', price:1200,  stock:25,    limited:true,  adminOnly:true },
];

const GIFT_PRICES = {};
const GIFT_NAMES  = {};
GIFT_DEFS.forEach(g => {
  GIFT_PRICES[g.id] = g.price;
  GIFT_NAMES[g.id]  = g.name;
  // limited:false — подарок без тиража (в магазине показывается как ∞)
  giftStock.set(g.id, g.limited ? g.stock : null);
});

// ── NFT MODELS ──
const NFT_MODELS_BY_GIFT = {
  scared_cat: [
    {id:'cat_nukem',name:'Cat Nukem'},{id:'cat2o',name:'Cat2O'},{id:'chilli_wisk',name:'Chilli Wisk'},
    {id:'creeper',name:'Creeper'},{id:'nyan_cat',name:'Nyan Cat'},{id:'pepe_paws',name:'Pepe Paws'},
    {id:'puss_in_boots',name:'Puss in Boots'},{id:'vapurr',name:'Vapurr'},{id:'voodoo',name:'Voodoo'},
    {id:'yolkster',name:'Yolkster'},
  ],
  wine: [
    {id:'margentia_mix',name:'Margentia Mix'},{id:'green_glitter',name:'Green Glitter'},
    {id:'galaxy',name:'Galaxy'},{id:'color_theory',name:'Color Theory'},{id:'indigo',name:'Indigo'},
    {id:'grinch',name:'Grinch'},{id:'earl_grey',name:'Earl Grey'},{id:'telegram_wine',name:'@Nethgram'},
    {id:'gin_gemini',name:'Gin Gemini'},
  ],
  candy_cane: [
    {id:'new_layer',name:'New Layer'},{id:'golden_jelly',name:'Golden Jelly'},
    {id:'nightmare',name:'Nightmare'},{id:'lime_twist',name:'Lime Twist'},{id:'weasley',name:'Weasley'},
    {id:'phoenix',name:'Phoenix'},{id:'bronzy',name:'Bronzy'},{id:'goldium',name:'Goldium'},
  ],
  astral_shard: [
    {id:'crash_test',name:'Crash Test'},{id:'fatal_error',name:'Fatal Error'},
    {id:'ghosted',name:'Ghosted'},{id:'peridot',name:'Peridot'},{id:'pink_chess',name:'Pink Chess'},
    {id:'poor_kitty',name:'Poor Kitty'},{id:'rainbow',name:'Rainbow'},
  ],
  plush_pepe: [
    {id:'aqua_plush',name:'Aqua Plush'},{id:'barcelona',name:'Barcelona'},{id:'gucci_leap',name:'Gucci Leap'},
    {id:'kung_fu_pepe',name:'Kung Fu Pepe'},{id:'marble',name:'Marble'},{id:'pepe_la_rana',name:'Pepe La Rana'},
    {id:'raphael',name:'Raphael'},{id:'red_pepple',name:'Red Pepple'},{id:'sketchy',name:'Sketchy'},
    {id:'spectrum',name:'Spectrum'},
  ],
  rolex_watch: [
    {id:'agent_007',name:'007'},{id:'blue_daytona',name:'Blue Daytona'},{id:'memory_flash',name:'Memory Flash'},
    {id:'patriot',name:'Patriot'},{id:'pot_of_gold',name:'Pot of Gold'},{id:'topgun',name:'Top Gun'},
    {id:'delorean',name:'DeLorean'},{id:'the_original',name:'The Original'},
  ],
  cigarette: [
    {id:'pickle_rick',name:'Pickle Rick'},{id:'black_plume',name:'Black Plume'},{id:'el_classico',name:'El Classico'},
    {id:'far_out',name:'Far Out'},{id:'jazz_cigarette',name:'Jazz Cigarette'},{id:'psychonaut',name:'Psychonaut'},
    {id:'red_devil',name:'Red Devil'},{id:'spectral_smoke',name:'Spectral Smoke'},
  ],
  cake: [
    {id:'noir_night',name:'Noir Night'},{id:'cheese_cake',name:'Cheese Cake'},{id:'cherry_cake',name:'Cherry Cake'},
    {id:'cherry_kiss',name:'Cherry Kiss'},{id:'chocolate',name:'Chocolate'},{id:'fantasy',name:'Fantasy'},
    {id:'naughty',name:'Naughty'},{id:'sweet_lilac',name:'Sweet Lilac'},{id:'toxic_cake',name:'Toxic Cake'},
  ],
  duck: [
    {id:'dark_duck',name:'Dark Duck'},{id:'ducky',name:'Ducky'},{id:'feduck',name:'Feduck'},
    {id:'lovely_duck',name:'Lovely Duck'},{id:'pepe_duck',name:'Pepe Duck'},
  ],
  spy_agaric: [
    {id:'bleached',name:'Bleached'},{id:'emerald',name:'Emerald'},{id:'pepe',name:'Pepe'},
    {id:'prime_night',name:'Prime Night'},{id:'rafa',name:'Rafa'},{id:'ruby',name:'Ruby'},
    {id:'shrek',name:'Shrek'},
  ],
  peach: [
    {id:'new_year_peach',name:'New Year Peach'},{id:'black_peach',name:'Black Peach'},{id:'caramel_red',name:'Caramel Red'},
    {id:'clear_sky',name:'Clear Sky'},{id:'cutout',name:'Cutout'},{id:'impeached',name:'Impeached'},
    {id:'morning_star',name:'Morning Star'},{id:'pink_cupid',name:'Pink Cupid'},{id:'ruby_red',name:'Ruby Red'},
    {id:'spoiled',name:'Spoiled'},
  ],
  santa_hat: [
    {id:'durov_hat',name:'Durov Hat'},{id:'santa_grinch',name:'Grinch'},{id:'jingle_bells',name:'Jingle Bells'},
    {id:'kfc',name:'KFC'},{id:'night_cap',name:'Night Cap'},{id:'nighttime',name:'Nighttime'},
    {id:'panda_puff',name:'Panda Puff'},{id:'sunrise',name:'Sunrise'},{id:'sweet_cane',name:'Sweet Cane'},
    {id:'yule_hat',name:'Yule Hat'},
  ],
  light_sword: [
    {id:'bifrost',name:'Bifrost'},{id:'clown_wars',name:'Clown Wars'},{id:'crystal_queen',name:'Crystal Queen'},
    {id:'darksaber',name:'Darksaber'},{id:'dedushkin_huy',name:'Dedushkin Huy'},{id:'electric_force',name:'Electric Force'},
    {id:'enforcer',name:'Enforcer'},{id:'lava_forge',name:'Lava Forge'},{id:'love_samurai',name:'Love Samurai'},
    {id:'master_yoda',name:'Master Yoda'},
  ],
  heart_locket: [
    {id:'angelic_pink',name:'Angelic Pink'},{id:'azure_gem',name:'Azure Gem'},{id:'comic_book',name:'Comic Book'},
    {id:'heartwood',name:'Heartwood'},{id:'lunar_grail',name:'Lunar Grail'},{id:'night_club',name:'Night Club'},
    {id:'trapped_heart',name:'Trapped Heart'},
  ],
  redo: [
    {id:'redo_anonymous',name:'Anonymous'},{id:'redo_creeper',name:'Creeper'},{id:'redo_dracula',name:'Dracula'},
    {id:'redo_emerald',name:'Emerald'},{id:'redo_plush_pepe',name:'Plush Pepe'},{id:'redo_ruby',name:'Ruby'},
    {id:'redo_satoshi',name:'Satoshi'},{id:'redo_supernova',name:'Supernova'},{id:'redo_tiger',name:'Tiger'},
    {id:'redo_turtle_ninja',name:'Turtle Ninja'},
  ],
  // запасной вариант: новые NFT этих подарков берут модель, фон и узор из static/tgnft (коллекции Telegram)
  ion_gem: [{id:'ion_gem',name:'Ion Gem'}],
  medal: [{id:'medal',name:'Medal'}],   // Victory Medal
  snoop_cigar: [{id:'snoop_cigar',name:'Snoop Cigar'}],
  hoarse_horse: [{id:'hoarse_horse',name:'Hoarse Horse'}],
  calendar: [
    {id:'calendar_anniversary',name:"Anniversary"},{id:'calendar_anno_domini',name:"Anno Domini"},{id:'calendar_april_fools',name:"April Fools"},
    {id:'calendar_black_suede',name:"Black Suede"},{id:'calendar_deadline',name:"Deadline"},{id:'calendar_fawkes_night',name:"Fawkes Night"},
    {id:'calendar_groundhog',name:"Groundhog"},{id:'calendar_july',name:"July"},{id:'calendar_lilac_black',name:"Lilac Black"},
    {id:'calendar_new_year',name:"New Year"},{id:'calendar_sticky_note',name:"Sticky Note"},{id:'calendar_sunday',name:"Sunday"},
    {id:'calendar_treasure_map',name:"Treasure Map"},{id:'calendar_womens_day',name:"Women's Day"},
  ],
  // Собственные модели Nethgram. Фоны и узоры подключаются отдельно.
  teddy_bear: [
    {id:'teddy_lucky',name:'Lucky Bear'},{id:'teddy_april',name:'1 April Bear'},{id:'teddy_zombear',name:'Zombear'},
    {id:'teddy_wobear',name:'Wobear'},{id:'teddy_t',name:'T Bear'},{id:'teddy_new_year',name:'New Year Bear'},
  ],
};

// ── КРАФТ NFT (как в Telegram): 1–4 NFT одного подарка → новый NFT редкой модели или все сгорают ──
const CRAFT_CHANCE_PER_GIFT = 22;   // % успеха за каждый выбранный NFT (1 → 22%, 4 → 88%)
const CRAFT_MAX_GIFTS = 4;
const CRAFT_TIERS = [               // редкость результата при успехе (вес = шанс в %)
  { id:'uncommon',  name:'Uncommon',  ru:'Необычный',   w:60 },
  { id:'rare',      name:'Rare',      ru:'Редкий',      w:28 },
  { id:'epic',      name:'Epic',      ru:'Эпический',   w:10 },
  { id:'legendary', name:'Legendary', ru:'Легендарный', w:2  },
];
const CRAFT_MODELS_BY_GIFT = {
  wine: [
    {id:'wine_aqua_vita',name:'Aqua Vita',tier:'uncommon'},{id:'wine_vague_berry',name:'Vague Berry',tier:'uncommon'},
    {id:'wine_loading',name:'Loading',tier:'rare'},{id:'wine_milky_way',name:'Milky Way',tier:'rare'},{id:'wine_over_ice',name:'Over Ice',tier:'rare'},
    {id:'wine_hazmat',name:'Hazmat',tier:'epic'},
    {id:'wine_black_hole',name:'Black Hole',tier:'legendary'},{id:'wine_blackout',name:'Blackout',tier:'legendary'},{id:'wine_desaturated',name:'Desaturated',tier:'legendary'},
  ],
};
function craftInfo(giftId) {
  const models = CRAFT_MODELS_BY_GIFT[giftId];
  if (!models) return null;
  const tiers = CRAFT_TIERS.filter(t => models.some(m => m.tier === t.id));
  const sum = tiers.reduce((a, t) => a + t.w, 0) || 1;
  return { giftId, perGift: CRAFT_CHANCE_PER_GIFT, max: CRAFT_MAX_GIFTS,
           tiers: tiers.map(t => ({ id:t.id, name:t.name, ru:t.ru, chance: Math.round(t.w / sum * 1000) / 10 })), models };
}

// ── Модели, фоны и узоры NFT ──
// static/tgnft — выгрузка коллекций Telegram (tools/import-tg-nft.js): модели (.tgs), узоры (.svg) и фоны с редкостью.
// Новые NFT подарков из каталога получают модель, узор и фон оттуда; уже выданные NFT не меняются.
const TG_NFT = (() => {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(STATIC_DIR, 'tgnft', 'catalog.json'), 'utf8'));
    const gifts = c.gifts || {};
    // Заимствуем только оформление. У подарков без ручных вариаций остаётся их базовая модель.
    const styles = {
      duck:'frog', teddy_bear:'toy_bear', heart:'heart_locket', facepalm:'scared_cat',
      lime:'peach', zombie:'electric_skull',
      test_gift_1:'keycap', test_gift_2:'frog', test_nft:'scared_cat', test_nft_1:'scared_cat',
      Shard_test:'ion_gem', Test_flower:'perfume_bottle',
    };
    for (const def of GIFT_DEFS) {
      const donor = gifts[styles[def.id]];
      if (gifts[def.id] || !donor) continue;
      const local = NFT_MODELS_BY_GIFT[def.id] || [def];
      gifts[def.id] = {
        c:donor.c, title:def.name, backdrops:donor.backdrops, patterns:donor.patterns,
        models:local.map(m => ({ localId:m.id, n:m.name, r:1000 / local.length })),
      };
    }
    return gifts;
  } catch (e) { console.error('[tgnft] Не удалось загрузить каталог:', e.message); return {}; }
})();
const tgNftHas = giftId => {
  const c = TG_NFT[giftId];
  return !!(c?.models?.length && c.backdrops?.length && c.patterns?.length);
};
const unavailableUpgrades = GIFT_DEFS.filter(g => !tgNftHas(g.id)).map(g => g.id);
if (unavailableUpgrades.length) console.warn('[tgnft] Нет полного набора для:', unavailableUpgrades);
const tgWeighted = (list, rnd) => {
  let sum = 0; for (const x of list) sum += x.r;
  let v = rnd() * sum;
  for (const x of list) { if ((v -= x.r) < 0) return x; }
  return list[list.length - 1];
};
const tgModel = (c, m) => ({ id: m.localId || 'tg--' + c.c + '--' + m.f, name: m.n });
const tgBackdrop = b => ({ css: 'radial-gradient(circle,' + b.c + ',' + b.e + ')', name: b.n, pattern: b.p });
/** Модель, фон и узор Telegram для нового NFT (null — у подарка нет коллекции Telegram).
 *  pick — заданные вручную (админом) модель/фон/узор: { model, backdrop, pattern } из списков tgNftLists */
function tgNftRoll(giftId, rnd = Math.random, pick = {}) {
  if (!tgNftHas(giftId)) return null;
  const c = TG_NFT[giftId];
  const m = pick.model || tgWeighted(c.models, rnd);
  const b = pick.backdrop || tgWeighted(c.backdrops, rnd);
  const p = pick.pattern || tgWeighted(c.patterns, rnd);
  const model = tgModel(c, m), bg = tgBackdrop(b);
  return {
    nftModel: model.id, nftModelName: model.name,
    nftGradient: bg.css, nftGradientName: bg.name,
    nftPattern: (p.c || c.c) + '/' + p.f, nftPatternName: p.n, nftPatternColor: bg.pattern,
    nftTg: true,
  };
}
/** Для команды админа: списки, по которым ищутся названия модели, фона и узора */
const tgNftLists = giftId => {
  const c = TG_NFT[giftId];
  if (!tgNftHas(giftId)) return null;
  return {
    models: c.models.map(m => ({ id: tgModel(c, m).id, name: m.n, raw: m })),
    backdrops: c.backdrops.map(b => ({ name: b.n, raw: b })),
    patterns: c.patterns.map(p => ({ name: p.n, raw: p })),
  };
};
/** Поля NFT, которые описывают его вид (копируются вместе при крафте) */
const NFT_LOOK_EXTRA = ['nftPattern', 'nftPatternName', 'nftPatternColor', 'nftTg'];

const NFT_GRADIENTS = [
  {name:'Nethgram',   css:'linear-gradient(135deg,#4287f5,#edf0f5)'},
  {name:'Sunset',     css:'linear-gradient(135deg,#a63790,#d6c356)'},
  {name:'Black',      css:'linear-gradient(135deg,#000000,#000000)'},
  {name:'Bloody Red', css:'linear-gradient(135deg,#4d1818,#cf2d2d)'},
  {name:'Aurora',     css:'linear-gradient(135deg,#1a1a2e,#16213e,#0f3460)'},
  {name:'Emerald',    css:'linear-gradient(135deg,#134e5e,#71b280)'},
  {name:'Candy',      css:'linear-gradient(135deg,#f953c6,#b91d73)'},
  {name:'Gold Rush',  css:'linear-gradient(135deg,#f7971e,#ffd200)'},
  {name:'Deep Space', css:'linear-gradient(135deg,#000428,#004e92)'},
  {name:'Mint',       css:'linear-gradient(135deg,#00b09b,#96c93d)'},
  {name:'Lava',       css:'linear-gradient(135deg,#200122,#6f0000)'},
  {name:'Neon City',  css:'linear-gradient(135deg,#12c2e9,#f64f59,#c471ed)'},
  {name:'Sakura',     css:'linear-gradient(135deg,#f8b4d9,#ff6fa8)'},
  {name:'Toxic',      css:'linear-gradient(135deg,#56ab2f,#a8e063)'},
  {name:'Amethyst',   css:'linear-gradient(135deg,#9d50bb,#6e48aa)'},
  {name:'Ocean',      css:'linear-gradient(135deg,#2193b0,#6dd5ed)'},
  {name:'Cyberpunk',  css:'linear-gradient(135deg,#fc00ff,#00dbde)'},
  {name:'Peach Fuzz', css:'linear-gradient(135deg,#ffb88c,#de6262)'},
  {name:'Frost',      css:'linear-gradient(135deg,#e0eafc,#8e9eab)'},
  {name:'Royal',      css:'linear-gradient(135deg,#2f0743,#41295a,#c9a227)'},
];

// ── VELO$IPE ECONOMY ──────────────────────────────────────────────
// Игровая валюта внутри Nethgram. Не настоящая криптовалюта.
const VLP_TOTAL_SUPPLY = 500000;
const VLP_START_RATE   = 500;
const VLP_MIN_RATE     = 50;
const VLP_MAX_RATE     = 10000;   // потолок ×20 от старта
const VLP_DAILY_LIMIT  = 10000;
const VLP_TICK_MS      = 15000;
const VLP_NEWS_MS      = 30000;
const VLP_PERIODS      = { '1h':3600e3, '1d':86400e3, '1w':7*86400e3, '1m':30*86400e3, 'all':Infinity };

// История курса хранится в 4 уровнях детализации, чтобы файл не рос бесконечно
const SERIES_TIERS = [ ['m5',300e3,2016], ['h1',3600e3,2160], ['d1',86400e3,3650] ];
const SERIES_RAW_CAP = 360;
function newSeries(rate) { const s = { raw:[], m5:[], h1:[], d1:[] }; seriesPush(s, rate, Date.now()); return s; }
function seriesPush(s, rate, t) {
  s.raw.push({ t, r:rate });
  if (s.raw.length > SERIES_RAW_CAP) s.raw.shift();
  for (const [key, step, cap] of SERIES_TIERS) {
    const arr = s[key], bucket = Math.floor(t / step) * step, last = arr[arr.length - 1];
    if (last && last.b === bucket) { last.r = rate; last.t = t; }
    else { arr.push({ t, r:rate, b:bucket }); if (arr.length > cap) arr.shift(); }
  }
}
function seriesPoints(s, period) {
  const win = VLP_PERIODS[period] || VLP_PERIODS['1d'], from = Date.now() - win;
  let src;
  if (period === '1h') src = s.raw;
  else if (period === '1d' || period === '1w') src = s.m5;
  else if (period === '1m') src = s.h1;
  else src = (s.d1.length && s.h1.length && s.d1[0].t < s.h1[0].t) ? s.d1 : s.h1;
  let pts = src.filter(p => p.t >= from).map(p => ({ t:p.t, r:p.r }));
  const latest = s.raw[s.raw.length - 1];
  if (latest && (!pts.length || pts[pts.length - 1].t < latest.t)) pts.push({ t:latest.t, r:latest.r });
  if (pts.length < 2 && src.length) pts.unshift({ t:src[0].t, r:src[0].r });
  return pts;
}
function periodChangeOf(pts) {
  if (pts.length < 2 || !pts[0].r) return 0;
  return Math.round(((pts[pts.length - 1].r - pts[0].r) / pts[0].r) * 10000) / 100;
}
function decimate(pts, max) {
  if (pts.length <= max) return pts;
  const out = [], step = (pts.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(pts[Math.round(i * step)]);
  return out;
}

let velosipe = {
  rate: VLP_START_RATE, prevRate: VLP_START_RATE,
  available: VLP_TOTAL_SUPPLY,
  series: newSeries(VLP_START_RATE),
};
const userVelosipe   = new Map(); // userId -> {balance, boughtToday, boughtDate, basis}
const velosipeTrades = new Map(); // userId -> [{type,...,ts}]
const userPositions  = new Map(); // userId -> [{assetId,currency,units,cost,basis,ts}]
const marketNews     = [];

const ASSET_DEFS = [
  { id:'rare_fish',      name:'Редкие рыбы',               icon:'🐟', category:'asset', start:10,  desc:'Рынок редких рыб Нефграма' },
  { id:'potato_fields',  name:'Картофельные поля в Литве', icon:'🥔', category:'asset', start:10,  desc:'Инвестиции в картофельную империю' },
  { id:'sand_farm',      name:'Ферма песка',               icon:'🏖️', category:'asset', start:10,  desc:'Крупнейшая песчаная ферма Нефграма' },
  { id:'rainbow_sheep',  name:'Разноцветные овцы',         icon:'🐑', category:'asset', start:10,  desc:'Рынок разноцветных овец' },
  { id:'stock_nethgram', name:'Nethgram',                  icon:'📱', category:'stock', start:25,  desc:'Акции основной компании Нефграма' },
  { id:'stock_velosipe', name:'Velosipe Inc.',             icon:'🚲', category:'stock', start:25,  desc:'Компания, связанная с VELO$IPE' },
  { id:'stock_tesla',    name:'Tesla',                     icon:'🚗', category:'stock', start:25,  desc:'Шуточная акция Tesla в игровой экономике' },
  { id:'stock_apple',    name:'Apple',                     icon:'🍎', category:'stock', start:25,  desc:'Шуточная акция Apple в игровой экономике' },
  { id:'stock_priton',   name:'Priton',                    icon:'🏢', category:'stock', start:25,  desc:'Шуточная компания Нефграма' },
];
const assetsMarket = new Map(); // id -> {rate, prevRate, series}
ASSET_DEFS.forEach(a => assetsMarket.set(a.id, { rate:a.start, prevRate:a.start, series:newSeries(a.start) }));
const assetDef = id => ASSET_DEFS.find(a => a.id === id);
const ASSET_SCALE_VER = 2; // v2: активы и акции подешевели в 10 раз (стоимость позиций сохраняется)
let assetScaleVer = ASSET_SCALE_VER; // свежая база сразу в новом масштабе
/** Перевести сохранённые курсы активов в новый масштаб: курс ÷k, единицы позиций ×k — стоимость у игроков не меняется */
function migrateAssetScale() {
  if (assetScaleVer >= ASSET_SCALE_VER) return;
  const k = 10;
  const sc = arr => { for (const pt of arr || []) { if (typeof pt.r === 'number') pt.r = r2(pt.r / k); } };
  for (const a of assetsMarket.values()) {
    a.rate = r2(a.rate / k); a.prevRate = r2((a.prevRate || a.rate * k) / k);
    if (a.series) { sc(a.series.raw); sc(a.series.m5); sc(a.series.h1); sc(a.series.d1); }
    if (a.ev && a.ev.from) a.ev.from = a.ev.from / k;
  }
  for (const list of userPositions.values()) for (const pos of list) pos.units = (pos.units || 0) * k;
  assetScaleVer = ASSET_SCALE_VER;
  console.log('📉 Активы и акции переведены в новый масштаб (÷' + k + ')');
}

// ── БИРЖА ПОДАРКОВ ──
// У каждого обычного подарка свой курс в звёздах (двигается тем же движком, что и $VLP).
// Подарок можно продать бирже по курсу или купить у биржи. Лимитированные подарки биржа продаёт
// только из того, что ей продали игроки (новые не создаются), безлимитные — всегда.
// NFT торгуются между игроками: выставил за свою цену → другой купил.
const GM_SPREAD = 0.08;            // разница цены покупки и продажи (±8%): перепродать сразу — потерять ~15%
const GM_IMPACT = 0.01;
const TRADE_FEE = 0.05;            // комиссия биржи за вход в актив и за выход из него (5% + 5%)
const VLP_FEE   = 0.03;            // комиссия за покупку и продажу $VLP (3% + 3%)
const LEVERAGES = [1, 2, 5, 10];   // кредитное плечо для вложений в звёздах
const MAX_POS_STARS = 500000;      // максимум вложений в один актив, в звёздах
const MAX_POS_VLP   = 100;         // максимум вложений в один актив, в $VLP
const LIQ_LEVEL = 0.1;             // ликвидация, когда от вложенного осталось 10%            // каждая сделка двигает курс на 1%
const giftMarket  = new Map();     // giftId -> {rate, prevRate, series, stock, ev, trend}
const stickerStore = new Map();   // пользовательские стикеры: id -> {id, owner, mime, data, emoji, ts} (server/stickers.js)
const stickerPacks = new Map();   // uid -> [id] — «Мои стикеры»
// Фото из переписки хранятся отдельно (server/media.js), в сообщении — ссылка /media/<id>
const media = require('./media')({ storage, dataDir: path.dirname(storage.DATA_FILE) });
const wordStore = {}; // бот «Угадай слово» (@word): игры, статистика (server/wordbot.js)
const mineStore = {}; // бот «Шахта» (@mine): кликер и дуэли (server/minebot.js)
const gbStore = {};   // бот Gifts: known — известные подарки, muted, daily (server/giftsbot.js)
const marketStore = { listings:[], sold:[] }; // маркетплейс номеров и юзернеймов (server/market.js)
const nftListings = [];            // [{id, sellerId, sellerName, price, ts, nft}]
// hidden — подарок скрыт: не продаётся в магазине, не торгуется на бирже, не возвращается; у владельцев остаётся
const GIFT_DEFS_TRADABLE = () => GIFT_DEFS.filter(d => !d.adminOnly && !d.hidden);
/** Можно ли сейчас купить подарок в магазине по фиксированной цене */
function shopSells(def) {
  if (globalSoldOut || def.adminOnly || def.hidden) return false;
  if (!def.limited) return true;
  return (giftStock.get(def.id) || 0) > 0;
}
/**
 * Цена, по которой биржа выкупает подарок. Пока подарок продаётся в магазине, биржа не платит больше,
 * чем дал бы магазин при продаже (GIFT_SELL_RATE от цены). Иначе «купил в магазине → продал бирже дороже» — дюп.
 */
function gmBid(def, g) {
  const bid = gmSellPrice(g);
  return shopSells(def) ? Math.min(bid, Math.floor(def.price * GIFT_SELL_RATE)) : bid;
}
function giftBounds(def) { return [Math.max(1, def.price / 10), def.price * 100]; } // потолок ×100 — место для огромных пампов
function ensureGiftMarket() {
  for (const d of GIFT_DEFS_TRADABLE()) if (!giftMarket.has(d.id)) giftMarket.set(d.id, { rate:d.price, prevRate:d.price, series:newSeries(d.price), stock:0 });
}
const gmBuyPrice  = g => Math.max(1, Math.ceil(g.rate * (1 + GM_SPREAD)));
const gmSellPrice = g => Math.max(1, Math.floor(g.rate * (1 - GM_SPREAD)));
// ── Счётчики экономики для /stats (сохраняются; считают с момента появления, прошлое восстановить нельзя) ──
const econ = { since:Date.now(), spent:{}, got:{}, burned:{}, moved:{}, byUser:{}, deletedMsgs:0 };
const MOVED_CATS = new Set(['transfer', 'nft']); // звёзды перешли другому игроку, а не ушли из игры
function econAdd(kind, cat, n) { if (n > 0 && Number.isFinite(n)) econ[kind][cat] = (econ[kind][cat] || 0) + n; }
function econSpent(uid, cat, n) {
  econAdd(MOVED_CATS.has(cat) ? 'moved' : 'spent', cat, n);
  if (cat !== 'transfer') econ.byUser[uid] = (econ.byUser[uid] || 0) + n;
}
// у игроков с бесконечными звёздами ничего не списывается и не начисляется — их не считаем
function econFor(uid, kind, cat, n) { if (starsOf(uid) < UNLIMITED_STARS) econAdd(kind, cat, n); }
function countDeletedMsgs(list) { for (const m of list || []) if (m && users.has(m.from)) econ.deletedMsgs++; }

const STAT_TOP = 5;
/** Текст команды /stats */
function buildStats() {
  const now = Date.now(), DAY = 86400e3;
  const fmt = n => Math.round(n).toLocaleString('ru-RU');
  const who = id => { const u = users.get(id); return u ? (u.name || 'Без имени') + (u.username ? ' (@' + String(u.username).replace(/^@/, '') + ')' : '') : 'удалённый аккаунт'; };
  const medal = i => ['🥇', '🥈', '🥉'][i] || (i + 1) + '.';
  const top = (rows, val, line) => {
    const r = rows.filter(x => val(x) > 0).sort((a, b) => val(b) - val(a)).slice(0, STAT_TOP);
    return r.length ? r.map((x, i) => medal(i) + ' ' + line(x)).join('\n') : '— пока никого';
  };
  const sum = o => Object.values(o).reduce((a, b) => a + b, 0);
  const defs = new Map(GIFT_DEFS.map(d => [d.id, d]));
  const basePrice = g => { const d = defs.get(g.giftId); return d ? d.price : (Number(g.giftPrice) || 0); };
  const giftValue = g => basePrice(g) + (g.isNft ? Math.ceil(basePrice(g) * 0.15) : 0); // цена магазина, у NFT + улучшение
  const marketValue = g => { const m = giftMarket.get(g.giftId); return m ? m.rate : basePrice(g); };

  // сообщения
  const sent = new Map(), active = { d:new Set(), w:new Set() };
  const kinds = { photo:0, sticker:0, gift:0, stars:0, fwd:0 };
  const chMsgs = new Map();
  let total = 0, day = 0, week = 0, bots = 0, reacts = 0, personal = 0, inChannels = 0, inGroups = 0;
  for (const [key, list] of messages) {
    const ch = key.startsWith('ch_') ? channels.get(key.slice(3)) : null;
    for (const m of list || []) {
      if (!m) continue;
      for (const v of Object.values(m.reactions || {})) reacts += Array.isArray(v) ? v.length : 1;
      if (!users.has(m.from)) { bots++; if (ch) chMsgs.set(ch.id, (chMsgs.get(ch.id) || 0) + 1); continue; }
      total++;
      sent.set(m.from, (sent.get(m.from) || 0) + 1);
      if (ch) { chMsgs.set(ch.id, (chMsgs.get(ch.id) || 0) + 1); if (ch.type === 'channel') inChannels++; else inGroups++; } else personal++;
      const age = now - (m.ts || 0);
      if (age < DAY) { day++; active.d.add(m.from); }
      if (age < 7 * DAY) { week++; active.w.add(m.from); }
      if (m.fwd) kinds.fwd++;
      const t = String(m.text || '');
      if (t.charCodeAt(0) === 123) {
        let d = null;
        if (t.length > 5000) d = { isPhoto:true }; // большие JSON — только фото, не разбираем
        else try { d = JSON.parse(t); } catch (e) {}
        if (d && d.isPhoto) kinds.photo++;
        else if (d && d.isSticker) kinds.sticker++;
        else if (d && (d.isGift || d.isNftTransfer)) kinds.gift++;
        else if (d && d.isStars) kinds.stars++;
      }
    }
  }

  // пользователи и подарки
  const rows = [], rarest = [];
  const perGift = new Map();
  const all = { gifts:0, nft:0, value:0, market:0, hidden:0 };
  const eat = g => {
    if (!g) return;
    if (g.isNft) { all.nft++; rarest.push(g); } else all.gifts++;
    if (g.hidden) all.hidden++;
    all.value += giftValue(g); all.market += marketValue(g);
    const k = g.giftName || g.giftId; perGift.set(k, (perGift.get(k) || 0) + 1);
  };
  const gave = new Map(); // кто сколько подарил другим (по подаркам, которые ещё существуют)
  for (const u of users.values()) {
    const list = userGifts.get(u.id) || [], r = { id:u.id, w:userWorth(u.id), gifts:0, nft:0, value:0 };
    for (const g of list) {
      if (!g) continue;
      eat(g);
      if (g.isNft) r.nft++; else r.gifts++;
      r.value += giftValue(g);
      if (!g.bought && g.fromId && g.fromId !== u.id && users.has(g.fromId)) gave.set(g.fromId, (gave.get(g.fromId) || 0) + 1);
    }
    r.names = premiumUsernames.get(u.id) || [];
    rows.push(r);
  }
  for (const list of channelGifts.values()) (list || []).forEach(eat);
  for (const l of nftListings) eat(l.nft);
  const unlim = rows.filter(r => r.w.unlim), normal = rows.filter(r => !r.w.unlim);
  const starsAll = normal.reduce((n, r) => n + r.w.stars, 0);
  const nscAll = rows.reduce((n, r) => n + r.w.nsc, 0), depAll = rows.reduce((n, r) => n + r.w.nscDep, 0);
  const vlpAll = rows.reduce((n, r) => n + r.w.vlp, 0), invAll = rows.reduce((n, r) => n + r.w.inv, 0);
  const worthAll = rows.reduce((n, r) => n + r.w.total, 0);
  const sortedStars = normal.map(r => r.w.stars).sort((a, b) => a - b);
  const median = sortedStars.length ? sortedStars[Math.floor(sortedStars.length / 2)] : 0;
  const online = rows.filter(r => isSocketOpen(users.get(r.id).ws)).length;

  // каналы и группы
  const chans = [...channels.values()].filter(c => c.type === 'channel'), groups = [...channels.values()].filter(c => c.type !== 'channel');
  const priv = l => l.filter(c => c.isPrivate).length;
  const dialogs = [...messages.keys()].filter(k => !k.startsWith('ch_') && !k.includes('bot_') && (messages.get(k) || []).length).length;
  const chName = c => c.name + (c.username ? ' (@' + String(c.username).replace(/^@/, '') + ')' : '');
  const gws = [...giveaways.values()];

  // подарки: популярность, самые редкие модели, остатки
  const popular = [...perGift].sort((a, b) => b[1] - a[1]).slice(0, STAT_TOP).map(([n, c]) => n + ' ×' + c).join(', ') || '—';
  const models = new Map();
  for (const g of rarest) { const k = (g.giftName || g.giftId) + ' · ' + (g.nftModelName || g.nftModel || '?'); models.set(k, (models.get(k) || 0) + 1); }
  const rareModels = [...models].sort((a, b) => a[1] - b[1]).slice(0, STAT_TOP).map(([n, c]) => n + ' ×' + c).join(', ') || '—';
  const shop = GIFT_DEFS_TRADABLE().filter(d => d.limited), soldOut = shop.filter(d => !(giftStock.get(d.id) > 0)).length;
  const exch = [...giftMarket.values()].reduce((n, g) => n + (g.stock || 0), 0);

  const NAMES = {
    gift:'подарки в магазине', upgrade:'улучшения в NFT', gm:'подарки на бирже', nsc:'покупка NSC', vlp:'покупка $VLP', invest:'активы и акции',
    shopsale:'продажа подарков', gmsale:'продажа подарков бирже', nscsell:'обмен NSC', vlpsell:'продажа $VLP', divest:'продажа активов',
    daily:'ежедневные награды', taps:'нажатия на звезду', admin:'выдано админами', feevlp:'комиссия $VLP', feetrade:'комиссия активов', feegm:'комиссия биржи подарков',
    liq:'ликвидации', resale:'потери при продаже подарков', reset:'обнуление (/rs)', transfer:'переводы между игроками', nft:'NFT-маркет',
    deposit:'проценты по вкладам (в ⭐)', casino:'казино', game:'игра «Угадай слово»', market:'маркет', loan:'кредиты', loanfee:'проценты и пени по кредитам', other:'прочее',
  };
  const split = o => { const e = Object.entries(o).sort((a, b) => b[1] - a[1]); return e.length ? e.map(([k, v]) => '   • ' + (NAMES[k] || k) + ': ' + fmt(v)).join('\n') : '   • пока ничего'; };
  // проценты по вкладам приходят в NSC, поэтому в балансе звёзд не участвуют
  const received = { ...econ.got, taps:tapStars };
  const spent = sum(econ.spent), gotStars = sum(received) - (received.deposit || 0), net = gotStars - spent;
  const spenders = Object.entries(econ.byUser).filter(([id]) => users.has(id)).map(([id, n]) => ({ id, n }));
  const msgRows = [...sent].map(([id, n]) => ({ id, n }));

  return [
    '📊 СТАТИСТИКА NETHGRAM\n' + new Date(now).toLocaleString('ru-RU'),
    '👥 ПОЛЬЗОВАТЕЛИ\n' +
      'Всего: ' + fmt(rows.length) + ' · онлайн: ' + online + '\n' +
      'Писали за сутки: ' + active.d.size + ' · за неделю: ' + active.w.size + '\n' +
      'Premium: ' + [...premiumUsers].filter(id => users.has(id)).length + ' · админов бота: ' + [...nethgramAdminUsers].filter(id => users.has(id)).length + '\n' +
      'С подарками: ' + rows.filter(r => r.gifts + r.nft).length + ' · с NFT: ' + rows.filter(r => r.nft).length + '\n' +
      'Коллекционных юзернеймов: ' + rows.reduce((n, r) => n + r.names.length, 0),
    '💎 САМЫЕ ДОРОГИЕ ПРОФИЛИ (подарки + NFT по ценам магазина)\n' + top(rows, r => r.value, r => who(r.id) + ' — ' + fmt(r.value) + ' ⭐ (🎁 ' + r.gifts + ', NFT ' + r.nft + ')'),
    '⭐ БОЛЬШЕ ВСЕГО ЗВЁЗД\n' + top(normal, r => r.w.stars, r => who(r.id) + ' — ' + fmt(r.w.stars) + ' ⭐') +
      (unlim.length ? '\n♾️ Бесконечные: ' + unlim.map(r => who(r.id)).join(', ') : ''),
    '💰 САМЫЕ БОГАТЫЕ (звёзды + NSC + $VLP + активы)\n' + top(normal, r => r.w.total, r => who(r.id) + ' — ≈' + fmt(r.w.total) + ' ⭐'),
    '🎁 БОЛЬШЕ ВСЕГО ПОДАРКОВ\n' + top(rows, r => r.gifts, r => who(r.id) + ' — ' + fmt(r.gifts)),
    '✨ БОЛЬШЕ ВСЕГО NFT\n' + top(rows, r => r.nft, r => who(r.id) + ' — ' + fmt(r.nft)),
    '🤝 САМЫЕ ЩЕДРЫЕ (подарили другим)\n' + top([...gave].map(([id, n]) => ({ id, n })), x => x.n, x => who(x.id) + ' — ' + fmt(x.n)),
    '🎀 ПОДАРКИ\n' +
      'Обычных: ' + fmt(all.gifts) + ' · NFT: ' + fmt(all.nft) + ' · скрытых: ' + fmt(all.hidden) + '\n' +
      'Общая стоимость: ' + fmt(all.value) + ' ⭐ · по курсу биржи ≈ ' + fmt(all.market) + ' ⭐\n' +
      'Популярные: ' + popular + '\n' +
      'Редкие модели NFT: ' + rareModels + '\n' +
      'Распродано в магазине: ' + soldOut + ' из ' + shop.length + '\n' +
      'На бирже: ' + exch + ' шт. · лотов NFT: ' + nftListings.length,
    '💬 СООБЩЕНИЯ\n' +
      'Всего написано: ' + fmt(total + econ.deletedMsgs) + ' (из них удалено: ' + fmt(econ.deletedMsgs) + ')\n' +
      'За сутки: ' + fmt(day) + ' · за неделю: ' + fmt(week) + '\n' +
      'В личке: ' + fmt(personal) + ' · в группах: ' + fmt(inGroups) + ' · в каналах: ' + fmt(inChannels) + '\n' +
      'Фото: ' + fmt(kinds.photo) + ' · стикеры: ' + fmt(kinds.sticker) + ' · подарки: ' + fmt(kinds.gift) + ' · переводы ⭐: ' + fmt(kinds.stars) + ' · пересланные: ' + fmt(kinds.fwd) + '\n' +
      'Реакций: ' + fmt(reacts) + ' · от ботов и удалённых аккаунтов: ' + fmt(bots),
    '🗣 БОЛЬШЕ ВСЕХ ПИШУТ\n' + top(msgRows, x => x.n, x => who(x.id) + ' — ' + fmt(x.n)),
    '📢 КАНАЛЫ И ГРУППЫ\n' +
      'Каналов: ' + chans.length + ' (приватных ' + priv(chans) + ') · групп: ' + groups.length + ' (приватных ' + priv(groups) + ')\n' +
      'Личных диалогов: ' + fmt(dialogs) + '\n' +
      'Розыгрышей: ' + gws.length + ' (идут: ' + gws.filter(g => !g.ended).length + ')',
    '🏆 ПО УЧАСТНИКАМ (без накрутки)\n' + top([...channels.values()], c => c.members.size, c => chName(c) + ' — ' + fmt(c.members.size)),
    '🔥 САМЫЕ АКТИВНЫЕ\n' + top([...channels.values()].map(c => ({ c, n:chMsgs.get(c.id) || 0 })), x => x.n, x => chName(x.c) + ' — ' + fmt(x.n) + ' сообщ.'),
    '🏦 ДЕНЬГИ НА РУКАХ\n' +
      'Звёзд: ' + fmt(starsAll) + ' ⭐ (без бесконечных)\n' +
      'В среднем: ' + fmt(normal.length ? starsAll / normal.length : 0) + ' ⭐ · медиана: ' + fmt(median) + ' ⭐\n' +
      'NSC: ' + fmt(nscAll) + ' (во вкладах ' + fmt(depAll) + ')\n' +
      '$VLP: ' + fmt(vlpAll) + ' из ' + fmt(VLP_TOTAL_SUPPLY) + ' · курс ' + velosipe.rate.toLocaleString('ru-RU') + ' ⭐\n' +
      'В активах ≈ ' + fmt(invAll) + ' ⭐\n' +
      'Всё вместе ≈ ' + fmt(worthAll) + ' ⭐',
    '💳 КРЕДИТЫ\n' +
      'Открыто: ' + loans.size + ' · просрочено: ' + [...loans.values()].filter(l => l.overdue).length + '\n' +
      'Общий долг: ' + fmt(sum([...loans.values()].map(l => l.debt))) + ' ⭐ · в том числе пени: ' + fmt(sum([...loans.values()].map(l => l.penalty))) + ' ⭐\n' +
      'Погашено вовремя: ' + fmt(sum([...loanHistory.values()].map(h => h.ok))) + ' · с просрочкой: ' + fmt(sum([...loanHistory.values()].map(h => h.late))) + '\n' +
      'Главные должники:\n' + top([...loans].map(([id, l]) => ({ id, l })), x => x.l.debt, x => who(x.id) + ' — ' + fmt(x.l.debt) + ' ⭐' + (x.l.overdue ? ' 🚨 просрочен' : '')),
    '🛒 ПОТРАЧЕНО: ' + fmt(spent) + ' ⭐\n' + split(econ.spent),
    '🔥 СГОРЕЛО: ' + fmt(sum(econ.burned)) + ' ⭐\n' + split(econ.burned),
    '💵 ПОЛУЧЕНО: ' + fmt(gotStars) + ' ⭐\n' + split(received) + '\n' +
      (net >= 0 ? '📈 Звёзд стало больше на ' : '📉 Звёзд стало меньше на ') + fmt(Math.abs(net)),
    '🔁 МЕЖДУ ИГРОКАМИ: ' + fmt(sum(econ.moved)) + ' ⭐\n' + split(econ.moved),
    '💸 БОЛЬШЕ ВСЕХ ПОТРАТИЛИ\n' + top(spenders, x => x.n, x => who(x.id) + ' — ' + fmt(x.n) + ' ⭐'),
    'ℹ️ Траты, сгоревшее, полученное и удалённые сообщения считаются с ' + new Date(econ.since).toLocaleString('ru-RU') + '.',
  ].join('\n\n');
}

function addStarsTo(uid, n) { const b = starsOf(uid); if (b < UNLIMITED_STARS) userStars.set(uid, b + n); }
ensureGiftMarket();

// dir: 1 рост, -1 падение, 0 случайно; min/max — размер скачка
const NEWS_TEMPLATES = [
  { title:'🚨 СРОЧНЫЕ НОВОСТИ',    text:'В Литве обнаружено подозрительно большое картофельное поле.', target:'potato_fields',  dir:1,  min:.20, max:.45 },
  { title:'🐟 РЫБНЫЙ КРИЗИС',      text:'Редкая рыба временно перестала быть редкой.',                  target:'rare_fish',      dir:-1, min:.20, max:.45 },
  { title:'🏖️ ПЕСЧАНАЯ ЛИХОРАДКА', text:'Спрос на песок бьёт все рекорды.',                             target:'sand_farm',      dir:1,  min:.15, max:.35 },
  { title:'🐑 ОВЕЧИЙ СКАНДАЛ',     text:'Выяснилось, что часть овец просто покрашена.',                  target:'rainbow_sheep',  dir:-1, min:.15, max:.40 },
  { title:'📱 NETHGRAM NEWS',      text:'Разработчики выкатили большое обновление.',                    target:'stock_nethgram', dir:1,  min:.10, max:.30 },
  { title:'🚲 VELOSIPE INC. NEWS', text:'Инсайдеры массово скупают акции Velosipe Inc.',                target:'stock_velosipe', dir:1,  min:.15, max:.40 },
  { title:'🚗 TESLA NEWS',         text:'Кто-то написал про Nethgram в твиттере. Акции дёрнулись.',     target:'stock_tesla',    dir:0,  min:.10, max:.30 },
  { title:'🍎 APPLE NEWS',         text:'Слухи о новом устройстве будоражат инвесторов.',               target:'stock_apple',    dir:0,  min:.10, max:.30 },
  { title:'🏢 PRITON NEWS',        text:'Отчётность Priton оказалась хуже ожиданий.',                   target:'stock_priton',   dir:-1, min:.15, max:.40 },
  { title:'🪙 VELO$IPE NEWS',      text:'Кто-то купил 8 $VLP. Рынок в панике.',                         target:'vlp',            dir:1,  min:.08, max:.25 },
  { title:'🪙 VELO$IPE NEWS',      text:'Большой холдер внезапно распродал свои $VLP.',                 target:'vlp',            dir:-1, min:.08, max:.25 },
];

const r2 = x => Math.round(x * 100) / 100;
const toInt = x => { const n = Math.floor(Number(x)); return (Number.isFinite(n) && n > 0 && n <= 1e9) ? n : 0; };
const pct = (prev, cur) => prev ? r2(((cur - prev) / prev) * 100) : 0;
const dayKey = () => { const d = new Date(); return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate(); }; // серверное время
const nextMidnight = () => { const d = new Date(); d.setHours(24, 0, 0, 0); return d.getTime(); };

/** Общий на всех дневной лимит покупки $VLP: сколько уже куплено всеми сегодня */
function sharedVlpDaily() {
  const today = dayKey();
  if (velosipe.dailyDate !== today) {
    let bought = 0;
    // первый запуск после обновления: учитываем то, что люди уже купили сегодня
    if (!velosipe.dailyDate) {
      for (const rec of userVelosipe.values()) if (rec.boughtDate === today) bought += rec.boughtToday || 0;
    }
    velosipe.dailyDate = today;
    velosipe.dailyBought = bought;
  }
  return velosipe.dailyBought;
}
function getUserVlp(uid) {
  let rec = userVelosipe.get(uid);
  if (!rec) { rec = { balance:0, boughtToday:0, boughtDate:dayKey(), basis:0 }; userVelosipe.set(uid, rec); }
  if (rec.boughtDate !== dayKey()) { rec.boughtDate = dayKey(); rec.boughtToday = 0; } // сброс лимита раз в сутки
  return rec;
}
const positionsOf = uid => { if (!userPositions.has(uid)) userPositions.set(uid, []); return userPositions.get(uid); };
function addTrade(uid, t) {
  if (!velosipeTrades.has(uid)) velosipeTrades.set(uid, []);
  const arr = velosipeTrades.get(uid); arr.push({ ...t, ts:Date.now() });
  if (arr.length > 200) arr.shift();
}

// ── Движок курса: тренды, резкие пампы до огромных иксов и обвалы ──
// m — объект рынка ({rate, ev, trend, ...}); состояние события хранится в нём и переживает перезапуск.
// Тик = 15 с. Шансы ниже — на один тик одного рынка.
const MKT = {
  noise: 0.009,        // обычная дрожь ±0.9% за тик
  trendChance: 0.03,   // смена тренда (в среднем раз в ~8 мин)
  trendMax: 0.004,     // сила тренда до ±0.4% за тик
  revert: 0.0015,      // притяжение к базе (слабое — чтобы курс мог надолго уходить далеко)
  spikeChance: 0.008,  // одиночная свеча ±6–25% (примерно раз в 30 мин), вниз чаще, чем вверх
  spikeDownBias: 0.62, // доля свечей вниз
  pumpChance: 0.0006,  // начало пампа (примерно раз в 7 ч на рынок)
  crashChance: 0.0026, // начало обвала (чаще пампов)
  afterPumpDump: 0.85, // после пампа в 85% случаев приходит слив
  drift: -0.0004,      // курс в спокойное время медленно сползает вниз (держится ниже базы)
};
function rnd(a, b) { return a + Math.random() * (b - a); }
function pumpTarget() { // во сколько раз вырастет: чаще ×1.05–1.25, иногда ×1.25–1.6, редко ×1.6–2.2
  const r = Math.random();
  if (r < 0.75) return rnd(1.05, 1.25);
  if (r < 0.97) return rnd(1.25, 1.6);
  return rnd(1.6, 2.2);
}
// Подарки: огромные пампы — часто ×2–5, часто ×5–15, иногда ×15–50
const GIFT_PUMP = { chanceMul: 1.5, ticks: [6, 24] };   // в 1,5 раза чаще обычного, рост 1,5–6 минут
function giftPumpTarget() {
  const r = Math.random();
  if (r < 0.4) return rnd(2, 5);
  if (r < 0.8) return rnd(5, 15);
  return rnd(15, 50);
}
function startEvent(m, kind, mult, ticks) {
  m.ev = { kind, ticksLeft: ticks, perTick: Math.pow(mult, 1 / ticks), from: m.rate };
}
function stepRate(m, base, min, max, scale, o) {
  scale = scale || 1; o = o || {};
  let rate = m.rate, nr, started = null, ended = null;
  if (m.ev && m.ev.ticksLeft > 0) {
    // идёт событие: двигаемся к цели с рваными свечами
    nr = rate * m.ev.perTick * Math.exp((Math.random() * 2 - 1) * MKT.noise * 2.5);
    if (--m.ev.ticksLeft <= 0) {
      ended = { kind: m.ev.kind, from: m.ev.from };
      const wasPump = m.ev.kind === 'pump';
      m.ev = null;
      // после пампа часто идёт слив: отдаём 40–90% роста
      if (wasPump && Math.random() < MKT.afterPumpDump) {
        const gain = nr / ended.from, keep = rnd(0.1, 0.6);
        const target = Math.pow(gain, keep) / gain; // доля, до которой падаем
        m.pendingDump = { mult: Math.max(0.05, target), delay: Math.floor(rnd(1, 6)) };   // слив почти сразу
      }
    }
  } else if (m.pendingDump && --m.pendingDump.delay <= 0) {
    startEvent(m, 'dump', m.pendingDump.mult, Math.floor(rnd(3, 14)));
    m.pendingDump = null; started = 'dump';
    nr = rate;
  } else if (Math.random() < MKT.pumpChance * scale * (o.pumpMul || 1)) {
    const pt = o.pumpTicks || [3, 10];   // по умолчанию 45 с – 2,5 мин роста
    startEvent(m, 'pump', (o.pumpTarget || pumpTarget)(), Math.floor(rnd(pt[0], pt[1])));
    started = 'pump'; nr = rate;
  } else if (Math.random() < MKT.crashChance * scale) {
    startEvent(m, 'crash', rnd(0.15, 0.65), Math.floor(rnd(2, 12)));  // −35…−85% за 0,5–3 минуты
    started = 'crash'; nr = rate;
  } else if (Math.random() < MKT.spikeChance * scale) {
    const down = Math.random() < MKT.spikeDownBias;
    nr = rate * (1 + (down ? -rnd(0.06, 0.25) : rnd(0.04, 0.12)));   // свечи вверх меньше, чем вниз
  } else {
    if (Math.random() < MKT.trendChance || typeof m.trend !== 'number') m.trend = (Math.random() * 2 - 1) * MKT.trendMax;
    const noise = (Math.random() + Math.random() + Math.random() - 1.5) * MKT.noise * 1.4;
    nr = rate * Math.exp(m.trend + MKT.drift + noise - Math.log(rate / base) * MKT.revert);
  }
  if (nr >= max || nr <= min) { if (m.ev) m.ev = null; m.trend = 0; }
  m.rate = r2(Math.min(max, Math.max(min, nr)));
  return { rate: m.rate, started, ended };
}
const PUMP_NEWS = { start: 0.3, end: 0.5 }; // с какой вероятностью о пампе выходит новость: на старте / по итогам
function eventNews(name, target, res, prevRate) {
  if (res.started === 'pump' && Math.random() < PUMP_NEWS.start) addNews('🔥 АЖИОТАЖ', name + ': похоже, начинается памп! Покупатели сметают всё.', target, pct(prevRate, res.rate));
  else if (res.started === 'crash') addNews('🚨 ПАНИКА', name + ': начинается обвал, все бегут к выходу.', target, pct(prevRate, res.rate));
  else if (res.started === 'dump') addNews('📉 ФИКСАЦИЯ ПРИБЫЛИ', name + ': киты сливают после пампа.', target, pct(prevRate, res.rate));
  if (res.ended) {
    const k = res.rate / res.ended.from, total = pct(res.ended.from, res.rate);
    if (k >= 1) { if (Math.random() < PUMP_NEWS.end) addNews('🚀 ПАМП ЗАВЕРШЁН', name + ' вырос в ' + (Math.round(k * 10) / 10).toLocaleString('ru-RU') + ' раза!', target, total); }
    else addNews('💥 ОБВАЛ', name + ' упал на ' + Math.round((1 - k) * 100) + '%.', target, total);
  }
}
function assetBounds(def) { return [Math.max(0.1, def.start / 50), def.start * 20]; }

function addNews(title, text, target, change) {
  const entry = { id:genId(), ts:Date.now(), title, text, target, change };
  marketNews.unshift(entry);
  if (marketNews.length > 100) marketNews.pop();
  broadcastMarket({ type:'market_news', news:entry });
}
function shock(target, p) { // применить скачок на p (доля), вернуть реальное изменение в %
  if (target === 'vlp') {
    velosipe.prevRate = velosipe.rate;
    velosipe.rate = r2(Math.min(VLP_MAX_RATE, Math.max(VLP_MIN_RATE, velosipe.rate * (1 + p))));
    seriesPush(velosipe.series, velosipe.rate, Date.now());
    return pct(velosipe.prevRate, velosipe.rate);
  }
  const a = assetsMarket.get(target), def = assetDef(target); if (!a) return 0;
  const [mn, mx] = assetBounds(def);
  a.prevRate = a.rate; a.rate = r2(Math.min(mx, Math.max(mn, a.rate * (1 + p))));
  seriesPush(a.series, a.rate, Date.now());
  return pct(a.prevRate, a.rate);
}

function tickMarket() {
  try {
    const now = Date.now();
    velosipe.prevRate = velosipe.rate;
    const v = stepRate(velosipe, VLP_START_RATE, VLP_MIN_RATE, VLP_MAX_RATE, 1);
    seriesPush(velosipe.series, v.rate, now);
    eventNews('VELO$IPE', 'vlp', v, velosipe.prevRate);
    for (const def of ASSET_DEFS) {
      const a = assetsMarket.get(def.id), [mn, mx] = assetBounds(def);
      a.prevRate = a.rate;
      const s = stepRate(a, def.start, mn, mx, 1);
      seriesPush(a.series, s.rate, now);
      eventNews(def.name, def.id, s, a.prevRate);
    }
    for (const def of GIFT_DEFS_TRADABLE()) {
      const g = giftMarket.get(def.id); if (!g) continue;
      const [mn, mx] = giftBounds(def);
      g.prevRate = g.rate;
      const s = stepRate(g, def.price, mn, mx, 0.7, { pumpMul:GIFT_PUMP.chanceMul, pumpTarget:giftPumpTarget, pumpTicks:GIFT_PUMP.ticks });
      seriesPush(g.series, s.rate, now);
      eventNews('🎁 ' + def.name, 'gift_' + def.id, s, g.prevRate);
    }
    broadcastMarket({ type:'velosipe_tick', t:now, market:marketLive(), assets:assetsLive(), gifts:giftsLive() });
    checkLiquidations();
    checkAssetAlerts();
  } catch (e) { console.error('tickMarket error:', e.message); }
}
function randomNewsEvent() {
  try {
    if (Math.random() > 0.04) return; // в среднем одна новость примерно раз в 12 минут
    const t = NEWS_TEMPLATES[Math.floor(Math.random() * NEWS_TEMPLATES.length)];
    if (t.target === 'vlp' && Math.random() < 0.6) return; // новости про сам $VLP — реже
    const dir = t.dir || (Math.random() < 0.5 ? -1 : 1);
    const change = shock(t.target, dir * (t.min + Math.random() * (t.max - t.min)) * (dir > 0 ? 0.8 : 1.6)); // хорошие новости двигают слабее
    addNews(t.title, t.text, t.target, change);
    checkLiquidations();
  } catch (e) { console.error('randomNewsEvent error:', e.message); }
}

function marketLive() {
  return { dailyBought:sharedVlpDaily(), rate:velosipe.rate, prevRate:velosipe.prevRate, change:pct(velosipe.prevRate, velosipe.rate),
           available:velosipe.available, circulating:VLP_TOTAL_SUPPLY - velosipe.available };
}
function assetsLive() {
  const o = {};
  for (const [id, a] of assetsMarket) o[id] = { rate:a.rate, prevRate:a.prevRate, change:pct(a.prevRate, a.rate) };
  return o;
}
function marketFull(period) {
  const pts = seriesPoints(velosipe.series, period);
  return { ...marketLive(), totalSupply:VLP_TOTAL_SUPPLY, dailyLimit:VLP_DAILY_LIMIT, minRate:VLP_MIN_RATE, maxRate:VLP_MAX_RATE,
           fees:{ trade:TRADE_FEE, vlp:VLP_FEE, liq:LIQ_LEVEL, levs:LEVERAGES },
           resetsAt:nextMidnight(), periodChange:periodChangeOf(pts), history:decimate(pts, 240) };
}
function assetsFull(period) {
  return ASSET_DEFS.map(def => {
    const a = assetsMarket.get(def.id), pts = seriesPoints(a.series, period);
    return { id:def.id, name:def.name, icon:def.icon, category:def.category, desc:def.desc,
             rate:a.rate, prevRate:a.prevRate, change:pct(a.prevRate, a.rate),
             periodChange:periodChangeOf(pts), spark:decimate(pts, 36).map(p => p.r) }; // spark — мини-график для карточки
  });
}
function giftsLive() {
  const o = {};
  for (const def of GIFT_DEFS_TRADABLE()) {
    const g = giftMarket.get(def.id); if (!g) continue;
    o[def.id] = { rate:g.rate, prevRate:g.prevRate, change:pct(g.prevRate, g.rate), buy:gmBuyPrice(g), sell:gmBid(def, g), capped:shopSells(def), stock: def.limited ? (g.stock || 0) : null };
  }
  return o;
}
function giftsFull(period) {
  const live = giftsLive();
  return GIFT_DEFS_TRADABLE().map(def => {
    const g = giftMarket.get(def.id), pts = seriesPoints(g.series, period);
    return { id:def.id, name:def.name, price:def.price, limited:!!def.limited, ...live[def.id],
             periodChange:periodChangeOf(pts), spark:decimate(pts, 36).map(p => p.r) };
  });
}
function listingsView() {
  return nftListings.map(l => ({ id:l.id, sellerId:l.sellerId, sellerName:l.sellerName, price:l.price, ts:l.ts,
    nft:{ giftId:l.nft.giftId, giftName:l.nft.giftName, nftTag:l.nft.nftTag, nftNumber:l.nft.nftNumber, nftModel:l.nft.nftModel,
          nftModelName:l.nft.nftModelName, nftGradient:l.nft.nftGradient, nftGradientName:l.nft.nftGradientName,
          nftPattern:l.nft.nftPattern, nftPatternName:l.nft.nftPatternName, nftPatternColor:l.nft.nftPatternColor } }));
}
const posLev   = p => p.lev || 1;
const posValue = (p, rate) => Math.max(0, Math.floor(p.units * rate - (p.debt || 0)));
const posLiqRate = p => posLev(p) > 1 && p.units > 0 ? ((p.debt || 0) + p.cost * LIQ_LEVEL) / p.units : 0;
function positionView(p) {
  const a = assetsMarket.get(p.assetId), def = assetDef(p.assetId);
  const value = posValue(p, a.rate), pnl = value - p.cost;
  return { assetId:p.assetId, name:def.name, icon:def.icon, currency:p.currency, cost:p.cost, units:p.units, debt:p.debt || 0, lev:posLev(p),
           liqRate:r2(posLiqRate(p)), value, rate:a.rate, pnl, pnlPct: p.cost ? r2((pnl / p.cost) * 100) : 0 };
}
/** Ликвидация позиций с плечом: курс ушёл против — позиция сгорает целиком */
function checkLiquidations() {
  for (const [uid, list] of userPositions) {
    let hit = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i]; if (posLev(p) <= 1) continue;
      const a = assetsMarket.get(p.assetId), def = assetDef(p.assetId); if (!a || !def) continue;
      if (posValue(p, a.rate) > p.cost * LIQ_LEVEL) continue;
      list.splice(i, 1);
      econFor(uid, 'burned', 'liq', p.cost);
      addTrade(uid, { type:'liq', assetId:def.id, assetName:def.name, icon:def.icon, currency:p.currency, lev:posLev(p), amount:p.cost, pnl:-p.cost });
      (hit = hit || []).push(def.icon + ' ' + def.name + ' ×' + posLev(p) + ' (−' + p.cost.toLocaleString('ru-RU') + ' ⭐)');
    }
    if (!hit) continue;
    scheduleSave();
    const u = users.get(uid);
    if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type:'velosipe_liq', text:'💀 Ликвидация: ' + hit.join(', ') + '. Вложенное сгорело.' });
  }
}
// ── Уведомления о росте активов (включаются в настройках) ──
// База — минимальный курс с прошлого уведомления; сообщаем, когда курс вырос от неё на ALERT_RISE.
const ALERT_RISE = 0.05, ALERT_COOLDOWN = 10 * 60 * 1000;
const alertState = new Map(); // userId -> Map(assetId -> {base, last})
function checkAssetAlerts() {
  const now = Date.now();
  for (const [uid, u] of users) {
    if (!u.assetAlerts) continue;
    const held = new Map(); // assetId -> {name, icon, rate}
    for (const p of positionsOf(uid)) {
      const a = assetsMarket.get(p.assetId), def = assetDef(p.assetId);
      if (a && def) held.set(p.assetId, { name:def.name, icon:def.icon, rate:a.rate });
    }
    const rec = userVelosipe.get(uid);
    if (rec && rec.balance > 0) held.set('vlp', { name:'$VLP', icon:'🪙', rate:velosipe.rate });
    let st = alertState.get(uid);
    if (!st) alertState.set(uid, st = new Map());
    for (const id of [...st.keys()]) if (!held.has(id)) st.delete(id); // продан — забываем базу
    const up = [];
    for (const [id, h] of held) {
      const s = st.get(id);
      if (!s) { st.set(id, { base:h.rate, last:0 }); continue; }
      if (h.rate < s.base) s.base = h.rate;
      if (h.rate < s.base * (1 + ALERT_RISE) || now - s.last < ALERT_COOLDOWN) continue;
      up.push(h.icon + ' ' + h.name + ' +' + Math.round((h.rate / s.base - 1) * 100) + '% (курс ' + r2(h.rate).toLocaleString('ru-RU') + ' ⭐)');
      s.base = h.rate; s.last = now;
    }
    if (!up.length) continue;
    const text = '📈 Растёт: ' + up.join(', ');
    if (isSocketOpen(u.ws)) safeSend(u.ws, { type:'asset_alert', text });
    pushNotify(uid, { id:genId(), chatId:'bot_nethgram', title:'VELO$IPE', text, ts:now });
  }
}
function meView(uid) {
  const rec = getUserVlp(uid), pos = positionsOf(uid);
  const locked = pos.filter(p => p.currency === 'vlp').reduce((s, p) => s + p.cost, 0);
  const basis = rec.basis + pos.filter(p => p.currency === 'vlp').reduce((s, p) => s + p.basis, 0);
  const held = rec.balance + locked, valueStars = Math.floor(held * velosipe.rate);
  const pnl = held ? Math.round(valueStars - basis) : 0;
  return { vlp:rec.balance, locked, stars:userStars.get(uid) || 0, boughtToday:sharedVlpDaily(), myBoughtToday:rec.boughtToday, dailyLimit:VLP_DAILY_LIMIT,
           valueStars, pnl, basis:Math.round(basis), pnlPct: basis > 0 ? r2((pnl / basis) * 100) : 0 };
}
// ── NSC — второй коин Нефграма. Стейблкоин: фиксированный курс 1 NSC = 100 ⭐ (и купить, и продать) ──
const NSC_BUY  = 100;
const NSC_SELL = 100;
const NSC_MAX_OP = 1000000;
const userNsc  = new Map(); // userId -> баланс NSC
const walletTx = new Map(); // userId -> [{type, cur, amount, stars, peer, ts}]
const nscOf = uid => userNsc.get(uid) || 0;
function addWalletTx(uid, t) {
  if (!walletTx.has(uid)) walletTx.set(uid, []);
  const arr = walletTx.get(uid); arr.push({ ...t, ts:Date.now() });
  if (arr.length > 100) arr.splice(0, arr.length - 100);
}
// ── Вклады NSC под проценты: NSC замораживаются на срок, в конце возвращаются с процентами ──
const NSC_DEPOSIT_PLANS = [
  { id:'d3',  days:3,  rate:0.015, name:'3 дня'  },
  { id:'d7',  days:7,  rate:0.04,  name:'7 дней' },
  { id:'d30', days:30, rate:0.20,  name:'30 дней' },
];
const NSC_DEPOSIT_MAX = 5000;    // сколько NSC всего можно держать во вкладах одному человеку
const nscDeposits = new Map();   // userId -> [{id, amount, plan, days, rate, start, end}]
const depositsOf = uid => nscDeposits.get(uid) || [];
const depositProfit = dp => Math.floor(dp.amount * dp.rate);
const depositLocked = uid => depositsOf(uid).reduce((n, dp) => n + dp.amount, 0);
/** Выплатить вклады, у которых закончился срок. Возвращает список выплаченных. */
function payMaturedDeposits(uid) {
  const list = depositsOf(uid), now = Date.now(), paid = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const dp = list[i];
    if (dp.end > now) continue;
    const profit = depositProfit(dp);
    userNsc.set(uid, nscOf(uid) + dp.amount + profit);
    econAdd('got', 'deposit', profit * NSC_SELL);
    addWalletTx(uid, { type:'dep_done', cur:'nsc', amount: dp.amount + profit, profit, days: dp.days });
    list.splice(i, 1); paid.push({ ...dp, profit });
  }
  if (!list.length) nscDeposits.delete(uid);
  return paid;
}
function checkDeposits() {
  try {
    let any = false;
    for (const uid of [...nscDeposits.keys()]) {
      const paid = payMaturedDeposits(uid);
      if (!paid.length) continue;
      any = true;
      const u = users.get(uid);
      if (u && isSocketOpen(u.ws)) safeSend(u.ws, { ...walletView(uid), depositDone: paid.map(p => ({ amount:p.amount, profit:p.profit, days:p.days })) });
    }
    if (any) scheduleSave();
  } catch (e) { console.error('deposits error:', e.message); }
}

// ── Кредиты в звёздах ──
// Один кредит на человека. Лимит растёт, когда кредиты гасятся вовремя. Пока есть долг, нельзя передавать
// ценности другим (иначе кредит уводится на второй аккаунт). Просрочка: автосписание звёзд и пени, а что делать
// с должником дальше — решает администратор (сообщение с кнопками от бота, список — /loans).
const LOAN_PLANS = [
  { id:'l1', days:1, rate:0.03 },
  { id:'l3', days:3, rate:0.08 },
  { id:'l7', days:7, rate:0.18 },
];
const LOAN_LIMITS      = [500000, 750000, 1000000]; // лимит по уровню кредитной истории
const LOAN_MIN         = 50;
const LOAN_MIN_AGE     = 14 * 86400e3;  // новым аккаунтам кредит не дают (защита от мультиаккаунтов)
const LOAN_LEVEL_HOLD  = 12 * 3600e3;   // кредит короче не повышает уровень (нельзя «накрутить» историю за минуту)
const LOAN_PENALTY     = 0.03;          // пени в день от остатка долга
const LOAN_PENALTY_CAP = 1;             // пени за всё время — не больше 100% суммы кредита
const LOAN_ADMIN_REMIND = 3 * 86400e3; // как часто напоминать админам о нерешённой просрочке
const LOAN_BAN         = 7 * 86400e3;   // после просроченного кредита новый не дают столько времени
const loans       = new Map(); // userId -> {id, amount, days, rate, start, due, debt, paid, penalty, nextPen, overdue, seized, reminded}
const loanHistory = new Map(); // userId -> {level, ok, late, banUntil}
const loanHist = uid => loanHistory.get(uid) || { level:0, ok:0, late:0, banUntil:0 };
const loanLimit = uid => LOAN_LIMITS[Math.min(loanHist(uid).level, LOAN_LIMITS.length - 1)];
const loanDebt = uid => { const l = loans.get(uid); return l ? l.debt : 0; };
const starsTxt = n => Math.ceil(n).toLocaleString('ru-RU') + ' ⭐';
/** Почему кредит сейчас недоступен (null — доступен) */
function loanDenied(uid) {
  const u = users.get(uid), h = loanHist(uid), now = Date.now();
  if (!u) return 'Аккаунт не найден';
  if (loans.has(uid)) return 'Сначала погасите текущий кредит';
  if (starsOf(uid) >= UNLIMITED_STARS) return 'С бесконечными звёздами кредит не нужен';
  if (u.createdAt && now - u.createdAt < LOAN_MIN_AGE) return 'Кредиты доступны через ' + Math.round(LOAN_MIN_AGE / 86400e3) + ' дней после регистрации';
  if (h.banUntil > now) return 'Из-за просрочки кредиты недоступны до ' + new Date(h.banUntil).toLocaleDateString('ru-RU');
  return null;
}
function loanView(uid) {
  const l = loans.get(uid), h = loanHist(uid);
  return { active: l ? { amount:l.amount, debt:l.debt, paid:l.paid, penalty:l.penalty, days:l.days, start:l.start, due:l.due, overdue:!!l.overdue } : null,
           limit:loanLimit(uid), min:LOAN_MIN, level:Math.min(h.level + 1, LOAN_LIMITS.length), levels:LOAN_LIMITS.length, ok:h.ok, late:h.late,
           denied:l ? null : loanDenied(uid), plans:LOAN_PLANS, penaltyRate:LOAN_PENALTY };
}
/** Сообщение от бота Nethgram + уведомление на телефон */
function botNotify(uid, text, extra) {
  const u = users.get(uid); if (!u) return;
  const m = { ...botReply('bot_nethgram', text), ...extra };
  pushBotMsg(chatKey(uid, 'bot_nethgram'), m);
  if (isSocketOpen(u.ws)) {
    safeSend(u.ws, { type:'message', chatWith:'bot_nethgram', message:m });
    safeSend(u.ws, { type:'new_message_notify', fromId:'bot_nethgram', fromName:'Nethgram', text });
  }
  pushNotify(uid, { id:m.id, chatId:'bot_nethgram', title:'Nethgram', text, ts:m.ts });
}
function loanSync(uid) {
  const u = users.get(uid);
  if (!u || !isSocketOpen(u.ws)) return;
  safeSend(u.ws, starsSyncMsg(uid));
  safeSend(u.ws, walletView(uid));
}
/** Списать с баланса в счёт долга до n звёзд. Возвращает, сколько списано. */
function payLoan(uid, n) {
  const l = loans.get(uid); if (!l) return 0;
  const bal = starsOf(uid), unlim = bal >= UNLIMITED_STARS;
  const pay = Math.max(0, Math.floor(Math.min(n, l.debt, unlim ? Infinity : bal)));
  if (!pay) return 0;
  if (!unlim) {
    userStars.set(uid, bal - pay);
    econAdd('spent', 'loan', pay);
    // сверх тела кредита — проценты и пени, эти звёзды уходят из игры
    econAdd('burned', 'loanfee', Math.max(0, l.paid + pay - l.amount) - Math.max(0, l.paid - l.amount));
  }
  l.paid += pay; l.debt -= pay;
  addWalletTx(uid, { type:'loan_pay', cur:'stars', amount:pay, left:l.debt });
  if (l.debt <= 0) {
    loans.delete(uid);
    const h = { ...loanHist(uid) };
    if (l.overdue) { h.late++; h.level = 0; h.banUntil = Date.now() + LOAN_BAN; }
    else if (!l.wasLate) { // с отсрочкой от админа: без наказания, но и лимит не растёт
      h.ok++;
      if (Date.now() - l.start >= LOAN_LEVEL_HOLD && l.amount >= loanLimit(uid) / 2) h.level = Math.min(h.level + 1, LOAN_LIMITS.length - 1);
    }
    loanHistory.set(uid, h);
    botNotify(uid, '✅ Кредит полностью погашен. ' + (l.overdue
      ? 'Из-за просрочки кредитная история сброшена, новый кредит будет доступен через 7 дней.'
      : 'Ваш лимит: ' + starsTxt(loanLimit(uid)) + '.'));
  }
  scheduleSave();
  return pay;
}
/** Взыскать валюту: NSC → вклады → $VLP → активы. Ровно столько, сколько нужно; подарки и NFT не трогаем. */
function seizeForLoan(uid) {
  const l = loans.get(uid); if (!l) return 0;
  const before = l.debt, need = () => loanDebt(uid);
  const take = (stars, cat) => { if (stars > 0) { econFor(uid, 'got', cat, stars); addStarsTo(uid, stars); payLoan(uid, need()); } };
  const takeNsc = () => {
    const n = Math.min(nscOf(uid), Math.ceil(need() / NSC_SELL));
    if (n > 0) { userNsc.set(uid, nscOf(uid) - n); take(n * NSC_SELL, 'nscsell'); }
  };
  takeNsc();
  while (need() && depositsOf(uid).length) { // вклад закрывается досрочно, без процентов
    const list = depositsOf(uid), dp = list.shift();
    if (!list.length) nscDeposits.delete(uid);
    userNsc.set(uid, nscOf(uid) + dp.amount);
    takeNsc();
  }
  const sellVlp = () => {
    const rec = getUserVlp(uid), n = Math.min(rec.balance, Math.ceil(need() / (velosipe.rate * (1 - VLP_FEE))));
    if (n <= 0) return;
    const payout = Math.floor(n * velosipe.rate * (1 - VLP_FEE));
    rec.basis *= 1 - n / rec.balance;
    rec.balance -= n;
    velosipe.available = Math.min(VLP_TOTAL_SUPPLY, velosipe.available + n);
    econFor(uid, 'burned', 'feevlp', n * velosipe.rate - payout);
    take(payout, 'vlpsell');
  };
  if (need()) sellVlp();
  while (need() && positionsOf(uid).length) { // позиции закрываются по текущему курсу с обычной комиссией
    const list = positionsOf(uid), pos = list.shift(), a = assetsMarket.get(pos.assetId);
    if (!a) continue;
    const gross = Math.max(0, pos.units * a.rate - (pos.debt || 0));
    let payout = Math.floor(gross * (1 - TRADE_FEE));
    const def = assetDef(pos.assetId);
    if (pos.currency === 'vlp') {
      const delta = payout - pos.cost;
      if (delta > 0) { const extra = Math.min(delta, velosipe.available); payout = pos.cost + extra; velosipe.available -= extra; }
      else velosipe.available = Math.min(VLP_TOTAL_SUPPLY, velosipe.available - delta);
      const rec = getUserVlp(uid); rec.balance += payout; rec.basis += pos.basis;
    } else econFor(uid, 'burned', 'feetrade', gross - payout);
    addTrade(uid, { type:'divest', assetId:pos.assetId, assetName:def ? def.name : '', icon:def ? def.icon : '', currency:pos.currency, amount:payout, pnl:payout - pos.cost, lev:posLev(pos) });
    if (pos.currency === 'vlp') sellVlp(); else take(payout, 'divest');
  }
  return before - need();
}
/** Обработать сроки одного кредита. Вызывается по таймеру и перед операциями должника. */
function processLoan(uid) {
  const l = loans.get(uid); if (!l) return;
  if (!users.has(uid)) { loans.delete(uid); loanHistory.delete(uid); return; }
  const now = Date.now();
  if (now < l.due) {
    const warn = l.days > 1 ? 86400e3 : 6 * 3600e3;
    if (!l.reminded && l.due - now <= warn) {
      l.reminded = true; scheduleSave();
      botNotify(uid, '⏰ Скоро срок кредита: до ' + (l.days > 1 ? 'конца осталось меньше суток' : 'конца осталось меньше 6 часов') + '. К оплате ' + starsTxt(l.debt) +
        '. В срок сумма спишется автоматически, если на балансе хватит звёзд.');
    }
    return;
  }
  const first = !l.overdue;
  let taken = payLoan(uid, l.debt);
  if (!loans.has(uid)) { loanSync(uid); return; } // хватило — кредит закрыт
  if (first) { l.overdue = true; l.nextPen = l.due; }
  let pen = 0;
  while (l.nextPen <= now) { // по одной порции пеней за каждые начатые сутки, даже если сервер спал
    const add = Math.min(Math.ceil(l.debt * LOAN_PENALTY), Math.floor(l.amount * LOAN_PENALTY_CAP) - l.penalty);
    if (add > 0) { l.debt += add; l.penalty += add; pen += add; }
    l.nextPen += 86400e3;
  }
  if (first) botNotify(uid, '🚨 Кредит просрочен!' + (taken ? ' Списано с баланса: ' + starsTxt(taken) + '.' : '') + ' Пени: ' + starsTxt(pen) + '. Долг: ' + starsTxt(l.debt) +
    '.\n\nКаждый день начисляются пени ' + Math.round(LOAN_PENALTY * 100) + '%, все поступающие звёзды идут в счёт долга, покупки и переводы закрыты. ' +
    'Администратор получил сообщение и решит, что делать с долгом: возможны отсрочка или взыскание имущества. Погасить: Кошелёк → Кредит.');
  else if (pen) botNotify(uid, '⚠️ Начислены пени по просроченному кредиту: ' + starsTxt(pen) + '. Долг: ' + starsTxt(l.debt) + '.');
  if (!l.decided && now - (l.adminAt || 0) >= LOAN_ADMIN_REMIND) {
    const sent = notifyLoanAdmins(uid);
    if (sent) { l.adminAt = now; scheduleSave(); } // если админов пока нет — сообщение уйдёт при входе через /l
  }
  if (taken || pen || first) { scheduleSave(); loanSync(uid); }
}
// ── Решения администратора по просроченным кредитам ──
// Админы (кто вошёл через /l) сохраняются здесь и восстанавливаются при загрузке данных.
// Метка привязана к паролю: после смены ADMIN_PASSWORD старые админы сообщений не получают.
const loanAdmins = new Map(); // userId -> метка
const loanAdminMark = uid => crypto.createHmac('sha256', ADMIN_PASSWORD).update('loan:' + uid).digest('hex').slice(0, 8);
function loanAdminIds() {
  const ids = new Set([...nethgramAdminUsers]);
  for (const [uid, mark] of loanAdmins) if (mark === loanAdminMark(uid)) ids.add(uid);
  return [...ids].filter(uid => users.has(uid));
}
const loanName = uid => { const u = users.get(uid); return u ? (u.name || 'Без имени') + (u.username ? ' (@' + String(u.username).replace(/^@/, '') + ')' : '') : 'удалённый аккаунт'; };
const loanGiftValue = g => { const d = GIFT_DEFS.find(x => x.id === g.giftId), p = d ? d.price : (Number(g.giftPrice) || 0); return Math.floor(p * GIFT_SELL_RATE); };
function loanCaseText(uid) {
  const l = loans.get(uid), w = userWorth(uid), h = loanHist(uid), list = userGifts.get(uid) || [];
  const fmt = n => Math.floor(n).toLocaleString('ru-RU');
  const worth = nft => { const a = list.filter(g => !!g.isNft === nft); return a.length + ' шт. на ' + fmt(a.reduce((n, g) => n + loanGiftValue(g), 0)) + ' ⭐'; };
  return '🚨 ПРОСРОЧЕН КРЕДИТ\n\nДолжник: ' + loanName(uid) + '\nДолг: ' + starsTxt(l.debt) + ' (взял ' + starsTxt(l.amount) + ', пени ' + starsTxt(l.penalty) + ', выплачено ' + starsTxt(l.paid) + ')\n' +
    'Срок был: ' + new Date(l.due).toLocaleString('ru-RU') + '\nИстория: вовремя ' + h.ok + ', с просрочкой ' + h.late + (l.wasLate ? ', по этому кредиту уже была отсрочка' : '') +
    '\n\nЧто можно взыскать:\n• NSC: ' + fmt(w.nsc) + ' (≈ ' + fmt(w.nscStars) + ' ⭐, во вкладах ' + fmt(w.nscDep) + ' NSC)\n• $VLP: ' + fmt(w.vlp) + ' (≈ ' + fmt(w.vlpStars) + ' ⭐)\n• Активы: ≈ ' + fmt(w.inv) +
    ' ⭐\n• Подарки: ' + worth(false) + '\n• NFT: ' + worth(true) + '\n(подарки и NFT оценены в ' + Math.round(GIFT_SELL_RATE * 100) + '% цены магазина)\n\nВыберите, что делать:';
}
const sendLoanCase = (adminId, uid) => botNotify(adminId, loanCaseText(uid), { loanCase:{ id:loans.get(uid).id } });
function notifyLoanAdmins(uid) {
  const ids = loanAdminIds();
  ids.forEach(a => sendLoanCase(a, uid));
  return ids.length;
}
/** После входа через /l показать нерешённые просрочки */
function showPendingLoans(adminId) {
  for (const [uid, l] of loans) if (l.overdue && !l.decided && users.has(uid)) { sendLoanCase(adminId, uid); l.adminAt = Date.now(); }
}
/** Забрать подарки в счёт долга: сначала дешёвые, не больше, чем нужно. Излишек возвращается звёздами. */
function seizeGiftsForLoan(uid, nft) {
  const list = userGifts.get(uid) || [], u = users.get(uid), before = loanDebt(uid);
  const pool = list.filter(g => !!g.isNft === nft && loanGiftValue(g) > 0).sort((a, b) => loanGiftValue(a) - loanGiftValue(b));
  let count = 0;
  for (const g of pool) {
    const need = loanDebt(uid); if (!need) break;
    list.splice(list.indexOf(g), 1); count++;
    if (nft && u && u.wornNft && String(u.wornNft.ts) === String(g.ts)) {
      u.wornNft = null;
      broadcastAll(null, { type:'user_profile_updated', userId:uid, name:u.name, initials:u.initials, avatarUrl:u.avatarUrl||null, username:u.username||null, wornNft:null, nameBadge:u.nameBadge||null });
    }
    if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type:'gift_removed', giftTs:g.ts });
    const v = loanGiftValue(g);
    econFor(uid, 'got', 'shopsale', v);
    addStarsTo(uid, v);
    payLoan(uid, need);
  }
  scheduleSave();
  return { count, got:before - loanDebt(uid) };
}
/** Выполнить решение админа. Возвращает текст ответа. */
function decideLoan(adminId, loanId, action) {
  let uid = [...loans].find(([, l]) => l.id === loanId)?.[0];
  if (uid) processLoan(uid); // должник мог успеть заплатить
  const l = uid && loans.get(uid);
  if (!l || l.id !== loanId) return '✅ Этот кредит уже погашен или списан.';
  if (!l.overdue) return 'ℹ️ Кредит сейчас не просрочен: ' + loanName(uid) + ', долг ' + starsTxt(l.debt) + '.';
  if (adminId === uid) return '❌ Решать по собственному долгу нельзя.';
  const name = loanName(uid), left = () => loans.has(uid) ? 'Осталось долга: ' + starsTxt(loanDebt(uid)) + '.' : 'Долг закрыт полностью.';
  let text, toUser;
  if (action === 'ext3' || action === 'ext7') {
    const days = action === 'ext3' ? 3 : 7;
    Object.assign(l, { due:Date.now() + days * 86400e3, days, overdue:false, wasLate:true, reminded:false, nextPen:0, adminAt:0, decided:false });
    text = '⏳ ' + name + ': отсрочка на ' + days + ' дн. Долг ' + starsTxt(l.debt) + ', пени на это время остановлены.';
    toUser = '⏳ Администратор дал отсрочку на ' + days + ' дн. Вернуть ' + starsTxt(l.debt) + ' до ' + new Date(l.due).toLocaleString('ru-RU') + '.';
  } else if (action === 'seize') {
    const got = seizeForLoan(uid);
    text = '⚖️ ' + name + ': взыскано валюты на ' + starsTxt(got) + '. ' + left();
    toUser = got && '⚖️ По решению администратора взысканы NSC, вклады, $VLP или активы на ' + starsTxt(got) + '. ' + left();
  } else if (action === 'gifts' || action === 'nft') {
    const r = seizeGiftsForLoan(uid, action === 'nft'), what = action === 'nft' ? 'NFT' : 'подарков';
    text = '⚖️ ' + name + ': взыскано ' + what + ' ' + r.count + ' шт. на ' + starsTxt(r.got) + '. ' + left();
    toUser = r.count && '⚖️ По решению администратора взыскано ' + what + ': ' + r.count + ' шт. на ' + starsTxt(r.got) + '. ' + left();
  } else if (action === 'forgive') {
    loans.delete(uid);
    const h = { ...loanHist(uid) };
    h.late++; h.level = 0; h.banUntil = Date.now() + LOAN_BAN; // прощение не даёт сразу взять новый
    loanHistory.set(uid, h);
    text = '🕊 ' + name + ': долг ' + starsTxt(l.debt) + ' прощён. Новый кредит — через 7 дней.';
    toUser = '🕊 Администратор простил ваш долг ' + starsTxt(l.debt) + '. Новый кредит будет доступен через 7 дней.';
  } else if (action === 'wait') {
    l.decided = true;
    text = '👌 ' + name + ': оставляем как есть. Пени и автосписание продолжаются, напоминаний больше не будет. Вернуться к делу: /loans';
  } else return '❌ Неизвестное действие.';
  scheduleSave();
  console.log('💳 Решение по кредиту [' + action + '] админ ' + adminId + ' → ' + uid);
  if (toUser) botNotify(uid, toUser);
  loanSync(uid);
  return text;
}
function checkLoans() {
  for (const uid of [...loans.keys()]) try { processLoan(uid); } catch (e) { console.error('loan error:', e.message); }
}
// С долгом нельзя передавать ценности другим; с просрочкой — ещё и тратить
const LOAN_NO_TRANSFER = new Set(['send_stars', 'wallet_send', 'send_channel_gift', 'transfer_nft', 'transfer_all_gifts', 'nft_list', 'nft_buy']);
const LOAN_NO_SPEND = new Set(['nsc_buy', 'nsc_deposit', 'gm_buy', 'buy_velosipe', 'invest_asset', 'upgrade_to_nft']);
/** true — операция запрещена из-за кредита (ответ пользователю уже отправлен) */
function loanGuard(uid, msg, send) {
  const isGift = msg.type === 'send_message' && !!msg.isGift;
  const transfer = LOAN_NO_TRANSFER.has(msg.type) || (isGift && msg.toId !== uid) || (msg.type === 'upgrade_to_nft' && !!msg.channelId);
  if (!transfer && !isGift && !LOAN_NO_SPEND.has(msg.type)) return false;
  processLoan(uid);
  const l = loans.get(uid);
  if (!l || (!transfer && !l.overdue)) return false;
  const text = l.overdue ? 'Кредит просрочен: сначала погасите долг ' + starsTxt(l.debt) : 'Пока не погашен кредит, нельзя передавать звёзды, NSC, подарки и торговать NFT';
  if (isGift || msg.type === 'send_channel_gift') {
    let giftId = msg.giftId;
    if (isGift) try { giftId = JSON.parse(msg.text).giftId; } catch (e) {}
    const def = GIFT_DEFS.find(g => g.id === giftId);
    send({ ...starsSyncMsg(uid), type:'gift_failed', msgId:msg.msgId, toId:msg.toId, text, refund:def ? def.price : 0 });
  } else if (msg.type === 'send_stars') send({ type:'stars_send_failed', text, balance:starsOf(uid) });
  else if (msg.type === 'wallet_send' || msg.type === 'nsc_buy' || msg.type === 'nsc_deposit') send({ type:'wallet_error', text });
  else if (msg.type === 'transfer_nft' || msg.type === 'transfer_all_gifts' || msg.type === 'upgrade_to_nft') send(msg.fromChannelId || msg.channelId || msg.type === 'upgrade_to_nft'
    ? { type:'channel_gift_failed', text, balance:starsOf(uid) } : { type:'error', text });
  else send({ type:'velosipe_error', text });
  return true;
}

/** Всё, что есть у пользователя, в звёздах: звёзды + NSC + $VLP по курсу + вложения в активы */
function userWorth(uid) {
  const stars = starsOf(uid), unlim = stars >= UNLIMITED_STARS;
  const rec = userVelosipe.get(uid), vlp = rec ? rec.balance : 0;
  let inv = 0;
  for (const p of (userPositions.get(uid) || [])) {
    const a = assetsMarket.get(p.assetId); if (!a) continue;
    const v = posValue(p, a.rate);
    inv += p.currency === 'vlp' ? v * velosipe.rate : v;
  }
  const nscDep = depositLocked(uid), nsc = nscOf(uid) + nscDep, vlpStars = vlp * velosipe.rate, nscStars = nsc * NSC_SELL;
  const debt = loanDebt(uid);
  return { stars, unlim, vlp, vlpStars, inv, nsc, nscDep, nscStars, debt, total: (unlim ? 0 : stars) + vlpStars + inv + nscStars - debt };
}
function walletView(uid) {
  const w = userWorth(uid);
  return { type:'wallet', stars:w.stars, unlim:w.unlim, nsc:w.nsc - w.nscDep, nscDep:w.nscDep, vlp:w.vlp, vlpRate:velosipe.rate,
           deposits: depositsOf(uid).map(dp => ({ ...dp, profit: depositProfit(dp) })), loan: loanView(uid), plans: NSC_DEPOSIT_PLANS, depMax: NSC_DEPOSIT_MAX, now: Date.now(),
           vlpChange:pct(velosipe.prevRate, velosipe.rate), vlpStars:Math.floor(w.vlpStars), invest:Math.floor(w.inv),
           total:Math.floor(w.total), nscBuy:NSC_BUY, nscSell:NSC_SELL, tx:(walletTx.get(uid) || []).slice(-50).reverse() };
}
/** Найти получателя по @юзернейму, номеру телефона или id */
function findUserByRef(ref) {
  ref = String(ref || '').trim();
  if (!ref) return null;
  if (users.has(ref)) return users.get(ref);
  const un = ref.replace(/^@/, '').toLowerCase();
  const digits = ref.replace(/\D/g, '');
  return [...users.values()].find(u =>
    (u.username && u.username.toLowerCase() === un) ||
    (u.showPhone === true && digits.length >= 7 && u.phone && phoneDigits(u.phone) === digits)) || null;
}

/** Перевод звёзд другу (из чата или из кошелька). Возвращает true, если перевод прошёл. */
function sendStarsTransfer(userId, toId, amount, send) {
  const fail = text => send({ type:'stars_send_failed', text, balance: starsOf(userId) });
  const sender = users.get(userId), rcpt = users.get(toId);
  if (!amount) { fail('Введите количество звёзд'); return false; }
  if (!rcpt || toId === userId || toId.startsWith('bot_')) { fail('Получатель не найден'); return false; }
  if (!trySpendStars(userId, amount, 'transfer')) { fail('Недостаточно звёзд'); return false; }
  addStarsTo(toId, amount);
  const text = JSON.stringify({ isStars:true, amount, fromName: sender ? sender.name : '', toName: rcpt.name || '' });
  const sm = { id:genId(), from:userId, text, time:timeNow(), ts:Date.now() };
  const skey = chatKey(userId, toId);
  if (!messages.has(skey)) messages.set(skey, []);
  messages.get(skey).push(sm);
  scheduleSave();
  console.log('⭐ Перевод: ' + (sender && sender.name) + ' → ' + rcpt.name + ': ' + amount);
  send({ type:'stars_sent', toId, toName: rcpt.name, amount, message: sm, balance: starsOf(userId) });
  if (isSocketOpen(rcpt.ws)) {
    safeSend(rcpt.ws, { type:'message', chatWith:userId, message: { ...sm, fromName: sender && sender.name } });
    safeSend(rcpt.ws, { type:'stars_received', fromId:userId, fromName: sender ? sender.name : '', amount, balance: starsOf(toId) });
    safeSend(rcpt.ws, { type:'new_message_notify', fromId:userId, fromName: sender && sender.name, text:'⭐ ' + amount.toLocaleString('ru-RU') + ' звёзд' });
  }
  pushNotify(toId, { ...pushItemFor(toId, userId, sm), text:'⭐ Вам перевели ' + amount.toLocaleString('ru-RU') + ' звёзд' });
  addWalletTx(userId, { type:'send', cur:'stars', amount, peer: rcpt.name || '' });
  addWalletTx(toId,   { type:'recv', cur:'stars', amount, peer: sender ? sender.name : '' });
  return true;
}

function velosipeSnapshot(uid, period) {
  if (!VLP_PERIODS[period]) period = '1d';
  return { type:'velosipe_market', period, market:marketFull(period), assets:assetsFull(period), me:meView(uid),
           positions:positionsOf(uid).map(positionView), trades:(velosipeTrades.get(uid) || []).slice(-60).reverse(),
           news:marketNews.slice(0, 40), gifts:giftsFull(period), listings:listingsView() };
}
function releaseUserVelosipe(uid) {
  delete econ.byUser[uid];
  // при удалении аккаунта монеты возвращаются в резерв
  const rec = userVelosipe.get(uid);
  const held = (rec ? rec.balance : 0) + positionsOf(uid).filter(p => p.currency === 'vlp').reduce((s, p) => s + p.cost, 0);
  velosipe.available = Math.min(VLP_TOTAL_SUPPLY, velosipe.available + held);
  userVelosipe.delete(uid); velosipeTrades.delete(uid); userPositions.delete(uid);
  userNsc.delete(uid); walletTx.delete(uid); nscDeposits.delete(uid); loans.delete(uid); loanHistory.delete(uid); loanAdmins.delete(uid);
}

function serializeVelosipe() {
  const mapObj = m => { const o = {}; for (const [k, v] of m) o[k] = v; return o; };
  const assets = {}; for (const [id, a] of assetsMarket) assets[id] = a;
  return { market:velosipe, users:mapObj(userVelosipe), trades:mapObj(velosipeTrades), positions:mapObj(userPositions), assets, news:marketNews,
           giftMarket:mapObj(giftMarket), gmDropAt, econ, loans:mapObj(loans), loanHistory:mapObj(loanHistory), loanAdmins:mapObj(loanAdmins), nftListings, market2:marketStore, giftsBot:gbStore, wordBot:wordStore, mineBot:mineStore, assetScaleVer, nsc:mapObj(userNsc), walletTx:mapObj(walletTx), nscDeposits:mapObj(nscDeposits) };
}
function loadVelosipe(d) {
  if (!d) return;
  if (d.market && d.market.series) velosipe = { ...velosipe, ...d.market };
  for (const [k, v] of Object.entries(d.users || {})) userVelosipe.set(k, { basis:0, ...v });
  for (const [k, v] of Object.entries(d.trades || {})) velosipeTrades.set(k, v);
  for (const [k, v] of Object.entries(d.positions || {})) userPositions.set(k, v);
  for (const [id, a] of Object.entries(d.assets || {})) if (assetsMarket.has(id) && a.series) assetsMarket.set(id, a);
  if (Array.isArray(d.news)) { marketNews.length = 0; marketNews.push(...d.news); }
  for (const [id, g] of Object.entries(d.giftMarket || {})) if (g && g.series) giftMarket.set(id, g);
  gmDropAt = Number(d.gmDropAt) || 0;
  for (const [k, v] of Object.entries(d.loans || {})) if (v && v.debt > 0) loans.set(k, v);
  for (const [k, v] of Object.entries(d.loanHistory || {})) if (v) loanHistory.set(k, v);
  for (const [k, v] of Object.entries(d.loanAdmins || {})) loanAdmins.set(k, v);
  // Права админа переживают перезапуск сервера: кто вошёл через /l, остаётся админом,
  // пока не сменится ADMIN_PASSWORD (метка привязана к паролю) или он не введёт /l с неверным паролем
  for (const [uid, mark] of loanAdmins) if (mark === loanAdminMark(uid)) nethgramAdminUsers.add(uid);
  if (d.econ && typeof d.econ === 'object') for (const k of Object.keys(econ)) if (typeof d.econ[k] === typeof econ[k] && d.econ[k]) econ[k] = d.econ[k];
  if (Array.isArray(d.nftListings)) { nftListings.length = 0; nftListings.push(...d.nftListings); }
  if (d.giftsBot && typeof d.giftsBot === 'object') Object.assign(gbStore, d.giftsBot);
  if (d.wordBot && typeof d.wordBot === 'object') Object.assign(wordStore, d.wordBot);
  if (d.mineBot && typeof d.mineBot === 'object') Object.assign(mineStore, d.mineBot);
  if (d.market2) { marketStore.listings = Array.isArray(d.market2.listings) ? d.market2.listings : []; marketStore.sold = Array.isArray(d.market2.sold) ? d.market2.sold : []; }
  for (const [k, v] of Object.entries(d.nsc || {})) { const n = Number(v); if (Number.isFinite(n) && n > 0) userNsc.set(k, Math.floor(n)); }
  for (const [k, v] of Object.entries(d.walletTx || {})) if (Array.isArray(v)) walletTx.set(k, v);
  for (const [k, v] of Object.entries(d.nscDeposits || {})) if (Array.isArray(v) && v.length) nscDeposits.set(k, v);
  assetScaleVer = Number(d.assetScaleVer) || (d.assets ? 1 : ASSET_SCALE_VER); // старая база без метки — пересчитать
  migrateAssetScale();
  ensureGiftMarket();
  // самолечение: резерв всегда = тираж − всё, что на руках и в инвестициях
  let held = 0;
  for (const rec of userVelosipe.values()) held += rec.balance;
  for (const list of userPositions.values()) for (const p of list) if (p.currency === 'vlp') held += p.cost;
  velosipe.available = Math.max(0, VLP_TOTAL_SUPPLY - held);
}

// ── PERSISTENCE ──
let saveTimer = null;
function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 2000);
}

function saveNow() {
  try {
    const usersArr = [...users.values()].map(u => ({
      id:u.id, name:u.name, phone:u.phone, extraPhones:u.extraPhones||[], initials:u.initials, color:u.color,
      showPhone:u.showPhone === true,
      tapReward:u.tapReward,
      avatarUrl:u.avatarUrl||null, username:u.username||null, wornNft:u.wornNft||null, nameBadge:u.nameBadge||null,
      profileBg:u.profileBg||null, bio:u.bio||'', profileChannelId:u.profileChannelId||null, cloudPwd:u.cloudPwd||null, tokens:u.tokens||[],
      verifiedOrg:u.verifiedOrg||null, pushDevices:u.pushDevices||null, createdAt:u.createdAt||null, assetAlerts:!!u.assetAlerts, giftsOrdered:!!u.giftsOrdered, giftSort:u.giftSort||null,
      tgChatId:u.tgChatId||null, tgName:u.tgName||null,
    }));
    const messagesObj = {};
    for (const [k, v] of messages) messagesObj[k] = v;
    const channelsArr = [...channels.values()].map(ch => ({
      id:ch.id, name:ch.name, username:ch.username, type:ch.type, ownerId:ch.ownerId, admins:[...(ch.admins||[])],
      avatarUrl:ch.avatarUrl||null, avatarEmoji:ch.avatarEmoji||null,
      description:ch.description||'', members:[...ch.members],
      admins:[...(ch.admins||[])],
      extraSubscribers:ch.extraSubscribers||0, extraMembers:ch.extraMembers||0, createdAt:ch.createdAt,
      verifiedOrg:ch.verifiedOrg||null, autoSubscribedAll:!!ch.autoSubscribedAll, isPrivate:!!ch.isPrivate,
      custom:ch.custom||null,
    }));
    const giftStockObj = {};
    for (const [id, stock] of giftStock) giftStockObj[id] = stock;
    const userGiftsObj = {};
    for (const [uid, gifts] of userGifts) userGiftsObj[uid] = gifts;
    const nftCountersObj = {};
    for (const [gid, cnt] of nftCounters) nftCountersObj[gid] = cnt;
    const fakeMembersObj = {};
    for (const [cid, bots] of fakeMembers) fakeMembersObj[cid] = bots;
    const userStarsObj = {};
    for (const [uid, bal] of userStars) userStarsObj[uid] = bal;
    const premiumUnObj = {};
    for (const [uid, uns] of premiumUsernames) premiumUnObj[uid] = uns;
    const channelGiftsObj = {};
    for (const [cid, gifts] of channelGifts) channelGiftsObj[cid] = gifts;
    const giveawaysObj = {};
    for (const [gid, gw] of giveaways) giveawaysObj[gid] = { ...gw, participants: [...gw.participants] };
    const snapshot = {
      users:usersArr, messages:messagesObj, channels:channelsArr,
      giftStock:giftStockObj, userGifts:userGiftsObj, nftCounters:nftCountersObj,
      fakeMembers:fakeMembersObj, userStars:userStarsObj, premiumUsernames:premiumUnObj,
      channelGifts: channelGiftsObj,
      giveaways: giveawaysObj,
      dailyRewards: Object.fromEntries(dailyRewards),
      tapStars,
      giftBuysToday: Object.fromEntries(giftBuysToday),
      stickers: Object.fromEntries(stickerStore),
      stickerPacks: Object.fromEntries(stickerPacks),
      giftLimitCfg,
      giftRestock,
      globalSoldOut,
      velosipe: serializeVelosipe(),
      premiumUsers: [...premiumUsers],
      stories: Object.fromEntries(storyStore),
      boosts: boostStore,
      auctions: auctionStore,
      casinoTemp: casinoStore.temp,
    };
    if (storage.usesDb) {
      return storage.save(snapshot, { force:shuttingDown }).catch(e => console.error('[db] Save error:', e.message));
    }
    fs.writeFileSync(DATA_FILE, JSON.stringify(snapshot, null, 0));
  } catch(e) { console.error('Save error:', e.message); }
}

/** Остаток не может быть больше, чем тираж минус реально выданные подарки (чинит прошлые сбросы) */
// ── Возвращение распроданных подарков: раз в месяц на 2 часа, по RESTOCK_AMOUNT штук ──
const RESTOCK_AMOUNT = 30, RESTOCK_MS = 2 * 3600e3;
const giftRestock = { nextAt:0, active:null, extra:{} }; // active: {until, ids:[]}; extra: сколько довыпущено сверх тиража
function planNextRestock(afterTs) {
  // случайный день месяца, между 12:00 и 22:00 по времени сервера
  const base = new Date(afterTs);
  for (let off = 0; off < 3; off++) {
    const d = new Date(base.getFullYear(), base.getMonth() + off, 1 + Math.floor(Math.random() * 28), 12 + Math.floor(Math.random() * 10), Math.floor(Math.random() * 60));
    // не раньше чем через 20 дней после прошлого возвращения — чтобы было ровно «раз в месяц»
    if (d.getTime() > afterTs + (giftRestock.lastAt ? 20 * 86400e3 : 0) && d.getTime() > Date.now()) { giftRestock.nextAt = d.getTime(); return; }
  }
  giftRestock.nextAt = afterTs + 30 * 86400e3;
}
function restockView() {
  const a = giftRestock.active;
  return a && a.until > Date.now() ? { until:a.until, ids:a.ids } : null;
}
function countUsedGifts() {
  const used = new Map();
  const count = g => {
    if (!g || !g.giftId) return;
    const n = (g.fromId === 'bot_nethgram' ? 0 : 1) + (g.isNft ? 1 : 0);
    used.set(g.giftId, (used.get(g.giftId) || 0) + n);
  };
  for (const list of userGifts.values()) list.forEach(count);
  for (const list of channelGifts.values()) list.forEach(count);
  return used;
}
function startGiftRestock() {
  const used = countUsedGifts(), ids = [];
  for (const def of GIFT_DEFS) {
    if (!def.limited || def.adminOnly || def.hidden || (giftStock.get(def.id) || 0) > 0) continue;
    // довыпуск: ровно RESTOCK_AMOUNT штук сверх того, что уже выдано
    giftRestock.extra[def.id] = Math.max(giftRestock.extra[def.id] || 0, (used.get(def.id) || 0) + RESTOCK_AMOUNT - def.stock);
    giftStock.set(def.id, RESTOCK_AMOUNT);
    ids.push(def.id);
  }
  giftRestock.lastAt = Date.now();
  planNextRestock(Date.now());
  if (!ids.length) { scheduleSave(); return; }
  giftRestock.active = { until: Date.now() + RESTOCK_MS, ids };
  scheduleSave();
  const names = ids.map(id => GIFT_NAMES[id]).join(', ');
  console.log('🎁 Возвращение подарков на 2 часа:', names);
  broadcastAll(null, { type:'gift_restock', restock:restockView(), stocks:Object.fromEntries(ids.map(id => [id, RESTOCK_AMOUNT])), amount:RESTOCK_AMOUNT, names });
}
function endGiftRestock() {
  const a = giftRestock.active; giftRestock.active = null;
  if (!a) return;
  const stocks = {};
  for (const id of a.ids) { giftStock.set(id, 0); stocks[id] = 0; } // что не раскупили — сгорает
  scheduleSave();
  broadcastAll(null, { type:'gift_restock', restock:null, stocks });
}
function checkGiftRestock() {
  try {
    const now = Date.now();
    if (giftRestock.active && now >= giftRestock.active.until) endGiftRestock();
    if (!giftRestock.nextAt) { planNextRestock(now); scheduleSave(); }
    if (!giftRestock.active && now >= giftRestock.nextAt) startGiftRestock();
  } catch (e) { console.error('restock error:', e.message); }
}
// ── Редкие завозы на биржу подарков: раз в 12–36 часов сами появляются 1–2 случайных подарка ──
const GM_DROP = { minMs:12 * 3600e3, maxMs:36 * 3600e3, kinds:2, firstKinds:3, cap:2 }; // cap: если на бирже уже столько штук — не завозим
let gmDropAt = 0; // когда следующий завоз; 0 — ещё ни одного не было
function checkGmDrop() {
  try {
    const now = Date.now();
    if (gmDropAt > now) return;
    const first = !gmDropAt;
    gmDropAt = now + GM_DROP.minMs + Math.floor(Math.random() * (GM_DROP.maxMs - GM_DROP.minMs));
    const pool = GIFT_DEFS_TRADABLE().filter(d => d.limited && giftMarket.has(d.id) && (giftMarket.get(d.id).stock || 0) < GM_DROP.cap);
    let n = first ? GM_DROP.firstKinds : 1 + Math.floor(Math.random() * GM_DROP.kinds);
    const names = [];
    let target = null;
    while (n-- > 0 && pool.length) {
      const def = pool.splice(Math.floor(Math.random() * pool.length), 1)[0], g = giftMarket.get(def.id);
      g.stock = (g.stock || 0) + 1;
      // завоз сверх тиража: иначе после покупки и перезапуска магазин потерял бы единицу остатка
      giftRestock.extra[def.id] = (giftRestock.extra[def.id] || 0) + 1;
      names.push(def.name);
      target = 'gift_' + def.id;
    }
    scheduleSave();
    if (names.length) addNews('🎁 ЗАВОЗ НА БИРЖУ', 'На бирже подарков появились: ' + names.join(', ') + '. По одной штуке!', target, 0);
  } catch (e) { console.error('gm drop error:', e.message); }
}
function restoreGiftStock() {
  const used = new Map();
  const count = g => {
    if (!g || !g.giftId) return;
    // подарки от бота (/autosend) тираж не расходуют, улучшение в NFT расходует ещё одну единицу
    const n = (g.fromId === 'bot_nethgram' ? 0 : 1) + (g.isNft ? 1 : 0);
    used.set(g.giftId, (used.get(g.giftId) || 0) + n);
  };
  for (const list of userGifts.values()) list.forEach(count);
  for (const list of channelGifts.values()) list.forEach(count);
  for (const def of GIFT_DEFS) {
    if (!def.limited) continue;
    const real = Math.max(0, def.stock + (giftRestock.extra[def.id] || 0) - (used.get(def.id) || 0));
    const cur = giftStock.get(def.id);
    if (cur === null || cur === undefined || cur > real) giftStock.set(def.id, real);
  }
}

function loadState() {
  try {
    let data = global.__NETHGRAM_DATA;
    if (!data) {
      const localFile = storage.localDataPath();
      if (storage.usesDb || !localFile) return;
      data = JSON.parse(fs.readFileSync(localFile, 'utf8'));
    }
    for (const u of (data.users||[])) users.set(u.id, {...u, wornNft:u.wornNft||null, nameBadge:u.nameBadge||null, profileBg:u.profileBg||null, online:false, ws:null});
    for (const [k, msgs] of Object.entries(data.messages||{})) messages.set(k, msgs);
    for (const ch of (data.channels||[])) {
      channels.set(ch.id, {
        ...ch, members:new Set(ch.members||[]), admins:new Set(ch.admins||[]),
        extraSubscribers:ch.extraSubscribers||0, extraMembers:ch.extraMembers||0,
      });
    }
    // Сохранённый остаток важнее значения по умолчанию, иначе тираж сбрасывается при каждом запуске
    for (const [id, stock] of Object.entries(data.giftStock||{})) {
      const def = GIFT_DEFS.find(g => g.id === id);
      if (def && def.limited && Number.isFinite(Number(stock)) && stock !== null) giftStock.set(id, Math.max(0, Math.floor(Number(stock))));
    }
    for (const [uid, gifts] of Object.entries(data.userGifts||{})) userGifts.set(uid, gifts);
    for (const [gid, cnt] of Object.entries(data.nftCounters||{})) nftCounters.set(gid, Number(cnt));
    for (const [cid, bots] of Object.entries(data.fakeMembers||{})) fakeMembers.set(cid, bots);
    for (const [uid, bal] of Object.entries(data.userStars||{})) userStars.set(uid, Number(bal));
    for (const [uid, ts] of Object.entries(data.dailyRewards||{})) dailyRewards.set(uid, Number(ts));
    tapStars = Number(data.tapStars) || 0;
    for (const [uid, r] of Object.entries(data.giftBuysToday||{})) if (r && r.n) giftBuysToday.set(uid, r);
    for (const [id, st] of Object.entries(data.stickers||{})) if (st && st.data) stickerStore.set(id, st);
    for (const [uid, ids] of Object.entries(data.stickerPacks||{})) if (Array.isArray(ids)) stickerPacks.set(uid, ids);
    if (data.giftLimitCfg) Object.assign(giftLimitCfg, { off:!!data.giftLimitCfg.off, max:Number(data.giftLimitCfg.max) || GIFT_DAY_LIMIT,
      users:Array.isArray(data.giftLimitCfg.users) ? data.giftLimitCfg.users : [] });
    for (const [uid, uns] of Object.entries(data.premiumUsernames||{})) premiumUsernames.set(uid, uns);
    for (const [gid, gw] of Object.entries(data.giveaways||{})) {
      giveaways.set(gid, { ...gw, participants: new Set(gw.participants||[]) });
    }
    for (const [cid, gifts] of Object.entries(data.channelGifts||{})) channelGifts.set(cid, gifts);
    if (data.globalSoldOut !== undefined) globalSoldOut = !!data.globalSoldOut;
    loadVelosipe(data.velosipe);
    for (const id of (data.premiumUsers||[])) premiumUsers.add(id);
    if (data.giftRestock) Object.assign(giftRestock, { extra:{}, ...data.giftRestock });
    for (const [id, st] of Object.entries(data.stories||{})) if (st && st.uid && st.media) storyStore.set(id, st);
    if (data.boosts && Array.isArray(data.boosts.list)) boostStore.list = data.boosts.list;
    if (data.casinoTemp && typeof data.casinoTemp === 'object') Object.assign(casinoStore.temp, data.casinoTemp);
    if (data.auctions && Array.isArray(data.auctions.list)) Object.assign(auctionStore, { list:data.auctions.list, seeded:data.auctions.seeded || {} });
    restoreGiftStock();
    console.log('State loaded:', users.size, 'users,', channels.size, 'channels');
  } catch(e) { console.error('Load error:', e.message); }
}

loadState();
cleanStoredProfiles();
ensureNewsChannel();

// ── Действия с сообщениями: изменить / удалить / реакции / пересылка ──
const ALLOWED_REACTIONS = new Set(['👍','❤️','🔥','😂','😮','😢','🎉','👎']);
function cleanFwd(f) {
  if (!f || typeof f !== 'object') return null;
  const name = cleanText(String(f.name || '').trim(), 64);
  if (!name) return null;
  return { name, id: f.id ? String(f.id).replace(/[^\w-]/g, '').slice(0, 64) : null };
}
/** Ответ на сообщение: { id, name, text } — короткая цитата оригинала */
function cleanReply(r) {
  if (!r || typeof r !== 'object') return null;
  const id = String(r.id || '').replace(/[^\w-]/g, '').slice(0, 64);
  if (!id) return null;
  return { id, name: cleanText(String(r.name || '').trim(), 64), text: cleanText(String(r.text || '').replace(/\s+/g, ' ').trim(), 140) };
}
function isJsonObjectText(t) {
  try { const d = JSON.parse(t); return !!d && typeof d === 'object'; } catch (e) { return false; }
}
/** Найти сообщение в чате пользователя. req: { chatId, isChannel, msgId } */
function findMsgCtx(userId, req) {
  const msgId = String(req.msgId || '');
  if (!msgId) return null;
  if (req.isChannel) {
    const ch = channels.get(req.chatId);
    if (!ch || !ch.members.has(userId)) return null;
    const list = messages.get('ch_' + ch.id) || [];
    const idx = list.findIndex(m => m.id === msgId);
    return idx < 0 ? null : { ch, list, idx, m: list[idx] };
  }
  const peerId = String(req.chatId || '');
  const list = messages.get(chatKey(userId, peerId)) || [];
  const idx = list.findIndex(m => m.id === msgId);
  return idx < 0 ? null : { peerId, list, idx, m: list[idx] };
}
/** Разослать изменение всем участникам чата (у каждого свой chatId) */
function notifyMsgChange(userId, ctx, payload) {
  if (ctx.ch) {
    const p = { ...payload, chatId: ctx.ch.id, isChannel: true };
    for (const mid of ctx.ch.members) { const u = users.get(mid); if (u && isSocketOpen(u.ws)) safeSend(u.ws, p); }
    return;
  }
  const me = users.get(userId);
  if (me && isSocketOpen(me.ws)) safeSend(me.ws, { ...payload, chatId: ctx.peerId, isChannel: false });
  const peer = users.get(ctx.peerId);
  if (peer && ctx.peerId !== userId && isSocketOpen(peer.ws)) safeSend(peer.ws, { ...payload, chatId: userId, isChannel: false });
}

// ── Защита от внедрения кода: всё, что вводит пользователь и что попадает в разметку ──
const UNSAFE_CHARS = { '&':'＆', '<':'‹', '>':'›', '"':'”', "'":'’', '`':'’', '\\':'／' };
function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[&<>"'`\\]/g, ch => UNSAFE_CHARS[ch]).slice(0, max || 256);
}
function cleanAvatarUrl(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  // картинку не держим в памяти и не рассылаем всем при каждом подключении — уходит в /media
  if (/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i.test(t)) return media.storeDataUrl(t) || t;
  if (media.isUrl(t)) return t;
  if (/^\/assets\/[\w.-]+$/.test(t)) return t;
  if (/^https?:\/\/[^\s"'<>`\\]+$/i.test(t)) return t;
  return null;
}
/** Поля запроса клиента, которые потом показываются другим людям */
function cleanClientFields(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (typeof msg.name === 'string') msg.name = cleanText(msg.name, 64);
  if (typeof msg.initials === 'string') msg.initials = cleanText(msg.initials, 4);
  if (typeof msg.description === 'string') msg.description = cleanText(msg.description, 500);
  if (typeof msg.message === 'string') msg.message = cleanText(msg.message, 500);
  if (typeof msg.emoji === 'string') msg.emoji = cleanText(msg.emoji, 16);
  if (typeof msg.avatarEmoji === 'string') msg.avatarEmoji = cleanText(msg.avatarEmoji, 16);
  if (typeof msg.username === 'string') msg.username = msg.username.replace(/[^\w@.-]/g, '').slice(0, 64);
  if (typeof msg.msgId === 'string') msg.msgId = msg.msgId.replace(/[^\w-]/g, '').slice(0, 64);
  if ('avatarUrl' in msg && msg.avatarUrl !== null) msg.avatarUrl = cleanAvatarUrl(msg.avatarUrl);
}
/** Разовая очистка того, что уже лежит в базе */
function cleanStoredProfiles() {
  for (const u of users.values()) {
    if (u.name) u.name = cleanText(u.name, 64);
    if (u.initials) u.initials = cleanText(u.initials, 4);
    if (u.username) u.username = String(u.username).replace(/[^\w@.-]/g, '').slice(0, 64);
    u.avatarUrl = cleanAvatarUrl(u.avatarUrl);
  }
  for (const ch of channels.values()) {
    if (ch.name) ch.name = cleanText(ch.name, 64);
    if (ch.description) ch.description = cleanText(ch.description, 500);
    if (ch.username) ch.username = String(ch.username).replace(/[^\w@.-]/g, '').slice(0, 64);
    if (ch.avatarEmoji) ch.avatarEmoji = cleanText(ch.avatarEmoji, 16);
    ch.avatarUrl = cleanAvatarUrl(ch.avatarUrl);
  }
}
function premiumStateMsg(uid, notify) {
  return { type:'premium_state', active: premiumUsers.has(uid), notify: !!notify };
}
function findUserForAdmin(query) {
  const q = String(query || '').replace(/^@/, '').toLowerCase();
  if (!q) return null;
  const digits = q.replace(/\D/g, '');
  for (const u of users.values()) {
    if (u.id === q || (u.username && u.username.replace(/^@/, '').toLowerCase() === q)) return u;
    if (digits.length >= 5 && digits === q.replace(/^\+/, '') && phoneDigits(u.phone) === digits) return u;
  }
  return findUserByPremiumUsername(q) || null;
}

// ── Уведомления Android без Firebase ──
// Приложение держит отдельное лёгкое соединение. Его токен годится только для получения уведомлений:
// войти с ним в аккаунт нельзя. В базе хранится только хеш токена.
const pushSockets = new Map();   // userId -> Map(deviceId -> socket)
const PUSH_MAX_DEVICES = 5, PUSH_REPLAY_MS = 48 * 60 * 60 * 1000, PUSH_REPLAY_MAX = 50;
const validDeviceId = v => typeof v === 'string' && /^[\w-]{16,64}$/.test(v);

function pushPreview(text) {
  const t = String(text || '');
  if (t.charCodeAt(0) === 123) {
    try {
      const d = JSON.parse(t);
      if (d && d.isPhoto) return d.caption ? '📷 ' + String(d.caption).slice(0, 160) : '📷 Фото';
      if (d && d.isSticker) return '🎭 Стикер';
      if (d && d.isNftTransfer) return '🎁 NFT: ' + String(d.giftName || 'подарок').slice(0, 60);
      if (d && d.isGift) return '🎁 Подарок: ' + String(d.giftName || '').slice(0, 60);
    } catch (e) {}
  }
  const plain = t.replace(/\[\[e:\d+_\d+\]\]/g, '🙂').replace(/\s+/g, ' ').trim();
  return plain.length > 200 ? plain.slice(0, 199) + '…' : plain;
}
function chatPreview(list) {
  const m = list?.[list.length - 1];
  if (!m) return null;
  return { text: pushPreview(m.text), time:m.time || '', ts:m.ts || 0 };
}
function pushNotify(uid, item) {
  const devices = pushSockets.get(uid);
  if (!devices || !devices.size) return;
  const msg = { type:'push', id:String(item.id), chatId:item.chatId, title:cleanText(item.title, 64),
                sender:item.sender ? cleanText(item.sender, 64) : null, body:pushPreview(item.text), ts:item.ts || Date.now() };
  for (const sock of devices.values()) if (isSocketOpen(sock)) safeSend(sock, msg);
}
function pushItemFor(uid, chatId, m, ch) {
  const from = users.get(m.from);
  const sender = (from && from.name) || m.fromName || 'Пользователь';
  if (ch) return { id:m.id, chatId:ch.id, title:ch.name, sender: ch.type === 'channel' ? null : sender, text:m.text, ts:m.ts };
  return { id:m.id, chatId, title:sender, sender:null, text:m.text, ts:m.ts };
}
/** Сообщения, пришедшие, пока телефон был без связи */
function replayPushes(uid, socket, sinceRaw) {
  const now = Date.now();
  const since = Math.max(Number(sinceRaw) || 0, now - PUSH_REPLAY_MS);
  if (!Number(sinceRaw)) return;
  const found = [];
  const collect = (list, chatId, ch) => {
    for (let i = list.length - 1, n = 0; i >= 0 && n < 20; i--) {
      const m = list[i];
      if (!m || !(m.ts > since)) break;
      if (m.ts > now || m.from === uid || String(m.from).startsWith('bot_')) continue;
      found.push(pushItemFor(uid, chatId, m, ch)); n++;
    }
  };
  for (const [key, list] of messages) {
    if (key.startsWith('ch_') || !key.includes('::')) continue;
    const [a, b] = key.split('::');
    if (a === uid || b === uid) collect(list, a === uid ? b : a, null);
  }
  for (const ch of channels.values()) {
    if (ch.members.has(uid)) collect(messages.get('ch_' + ch.id) || [], ch.id, ch);
  }
  found.sort((x, y) => x.ts - y.ts).slice(-PUSH_REPLAY_MAX).forEach(item => {
    safeSend(socket, { type:'push', id:String(item.id), chatId:item.chatId, title:cleanText(item.title, 64),
      sender:item.sender ? cleanText(item.sender, 64) : null, body:pushPreview(item.text), ts:item.ts });
  });
}
function dropPushDevice(uid, deviceId) {
  const devices = pushSockets.get(uid);
  const sock = devices && devices.get(deviceId);
  if (sock) { devices.delete(deviceId); try { sock.destroy(); } catch (e) {} }
  if (devices && !devices.size) pushSockets.delete(uid);
}

// ── Звёзды: баланс считает только сервер ──
/**
 * Следующий номер NFT для подарка: самый маленький номер, которого ещё нет ни у одного NFT
 * (у пользователей и каналов). Номера, выданные вручную через /nft (например #666),
 * не сдвигают счёт: обычные улучшения идут дальше по порядку и просто пропускают занятые.
 */
function nextFreeNftNumber(giftId) {
  const used = new Set();
  for (const list of [...userGifts.values(), ...channelGifts.values()]) {
    for (const g of list || []) if (g && g.isNft && g.giftId === giftId && g.nftNumber) used.add(Number(g.nftNumber));
  }
  let n = 1;
  while (used.has(n)) n++;
  nftCounters.set(giftId, Math.max(nftCounters.get(giftId) || 0, n));
  return n;
}

function starsOf(uid) { return userStars.get(uid) || 0; }
function trySpendStars(uid, cost, cat) {
  const bal = starsOf(uid);
  if (bal >= UNLIMITED_STARS) return true;
  if (bal < cost) return false;
  userStars.set(uid, bal - cost);
  econSpent(uid, cat || 'other', cost);
  return true;
}
function starsSyncMsg(uid) {
  return { type:'stars_sync', balance: starsOf(uid), lastDaily: dailyRewards.get(uid) || null };
}
/** Текст, притворяющийся подарком: такие карточки создаёт только сервер или оплаченная покупка */
const BOT_CHAT_CAP = 300; // сколько последних сообщений хранить в чате с ботом
function pushBotMsg(key, m) {
  if (!messages.has(key)) messages.set(key, []);
  const arr = messages.get(key);
  arr.push(m);
  if (arr.length > BOT_CHAT_CAP) arr.splice(0, arr.length - BOT_CHAT_CAP);
  scheduleSave();
}
/** Команду входа в админку храним без пароля */
function redactBotText(t) {
  return typeof t === 'string' && /^\/l\s/i.test(t.trim()) ? '/l ••••••' : t;
}
function isForgedGiftText(t) {
  if (typeof t !== 'string' || t.charCodeAt(0) !== 123) return false;
  try { const d = JSON.parse(t); return !!d && (d.isGift === true || d.isNftTransfer === true || d.isStars === true); } catch (e) { return false; }
}

/** Частную группу видят и читают только её участники */
function canSeeChannel(ch, uid) {
  return !!ch && (!ch.isPrivate || (!!uid && ch.members.has(uid)));
}

// ── Подарки каналов и групп: управляют только владелец и админы ──
function canManageChannelGifts(ch, uid) {
  return !!ch && !!uid && (ch.ownerId === uid || !!(ch.admins && ch.admins.has(uid)));
}
function visibleChannelGifts(ch, uid) {
  if (!canSeeChannel(ch, uid)) return [];
  const all = (ch && channelGifts.get(ch.id)) || [];
  return canManageChannelGifts(ch, uid) ? all : all.filter(g => !g.hidden);
}
/** Разослать участникам актуальный список (скрытые подарки видят только админы) */
function syncChannelGifts(ch) {
  for (const mid of ch.members) {
    const u = users.get(mid);
    if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type:'channel_gifts', channelId: ch.id, gifts: visibleChannelGifts(ch, mid) });
  }
  // NFT, который носил канал, мог уйти (передан, продан) — шапка канала обновится у всех
  if (ch.custom && ch.custom.nft && typeof channelBoosts !== 'undefined') channelBoosts.notify(ch);
}
/** Поставить подарок в список так, чтобы его ts (идентификатор) был уникальным */
function pushGiftUnique(list, gift) {
  while (list.some(x => String(x.ts) === String(gift.ts))) gift.ts = Number(gift.ts) + 1;
  list.push(gift);
}
/** Подарок ушёл из профиля — если он был надет, снимаем и сообщаем всем */
function unwearIfWorn(uid, ts) {
  const u = users.get(uid);
  if (!u || !u.wornNft || String(u.wornNft.ts) !== String(ts)) return;
  u.wornNft = null;
  broadcastAll(null, { type:'user_profile_updated', userId:uid, name:u.name, initials:u.initials,
    avatarUrl:u.avatarUrl || null, username:u.username || null, wornNft:null, nameBadge:u.nameBadge || null });
}
// ── Казино: кейсы, ракета, апгрейд (server/casino.js) ──
const casino = require('./casino')({
  store:casinoStore,
  users, userGifts, giftStock, giftMarket, GIFT_DEFS, NFT_MODELS_BY_GIFT, NFT_GRADIENTS, loans, tgNftRoll, tgNftHas,
  starsOf, trySpendStars, addStarsTo, nextFreeNftNumber, pushGiftUnique, unwearIfWorn,
  scheduleSave: () => scheduleSave(), starsSyncMsg, econFor, safeSend: (ws, o) => safeSend(ws, o),
});

function ensureNewsChannel() {
  let ch = channels.get(NEWS_CHANNEL_ID);
  if (!ch) {
    ch = { id: NEWS_CHANNEL_ID, createdAt: Date.now(), members: new Set(), admins: new Set(),
           extraSubscribers: 0, extraMembers: 0, avatarEmoji: null };
    channels.set(NEWS_CHANNEL_ID, ch);
    console.log('📢 Создан канал Nethgram news (@' + NEWS_CHANNEL_USERNAME + ')');
  }
  // Постоянные свойства канала (никто, кроме сервера, их не меняет: владелец — бот)
  Object.assign(ch, {
    name: 'Nethgram news', username: NEWS_CHANNEL_USERNAME, type: 'channel', ownerId: 'bot_nethgram',
    avatarUrl: '/assets/neth-news.png', verifiedOrg: 'Nethgram',
    description: ch.description || 'Официальный канал новостей Nethgram',
  });
  if (!(ch.members instanceof Set)) ch.members = new Set(ch.members || []);
  if (!(ch.admins instanceof Set)) ch.admins = new Set(ch.admins || []);
  // Один раз подписываем всех уже существующих пользователей; дальше — только новых при регистрации
  if (!ch.autoSubscribedAll) {
    for (const uid of users.keys()) ch.members.add(uid);
    ch.autoSubscribedAll = true;
  }
  scheduleSave();
}

setInterval(saveNow, 30000);
setInterval(tickMarket, VLP_TICK_MS);
setInterval(checkGiftRestock, 60e3);
setInterval(checkDeposits, 60e3);
setInterval(checkLoans, 60e3);
setTimeout(checkLoans, 10e3);
setTimeout(checkGiftRestock, 5e3);
// разовый перенос старых фото из переписки в отдельное хранилище (освобождает память)
setTimeout(() => {
  // значки у имени (картинки) — тоже в /media; аватарки переносятся при загрузке (cleanAvatarUrl)
  for (const u of users.values()) if (u.nameBadge && u.nameBadge.type !== 'lottie') { const nu = media.storeDataUrl(u.nameBadge.dataUrl); if (nu) u.nameBadge = { ...u.nameBadge, dataUrl: nu }; }
  media.migrate(messages, () => {}).then(() => media.flush()).then(scheduleSave)
    .catch(e => console.error('[media] перенос:', e.message));
}, 4000);
setInterval(checkGmDrop, 60e3);
setTimeout(checkGmDrop, 8e3);
setInterval(randomNewsEvent, VLP_NEWS_MS);
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return; shuttingDown = true;
  setTimeout(() => process.exit(0), 10000).unref();   // Render даёт ~30 с на остановку
  try { casino.refundAll(); } catch (e) {}
  try { await media.flush(); await saveNow(); await storage.flush(); } catch (e) {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', e => { console.error('Uncaught:', e); saveNow(); });

// ── BOTS ──
const BOTS = {
  simpson: {
    id:'bot_simpson', name:'Simpson Bot', username:'@simpson',
    desc:'Симпсон бот — пропишите /commands', type:'bot',
    initials:'SB', color:'linear-gradient(135deg,#f9a825,#f57f17)',
    avatarType:'homer', online:true, status:'бот',
  },
  random: {
    id:'bot_random', name:'Randomizer Bot', username:'@random',
    desc:'Розыгрыши и рандомайзер — /giveaway', type:'bot',
    initials:'RB', color:'#8e44ad', avatarType:'color', online:true, status:'бот',
  },
  nethgram: {
    id:'bot_nethgram', name:'Nethgram', username:'@Nethgram', verifiedOrg:'Nethgram',
    desc:'Official developer bot', type:'devbot',
    initials:'N', color:'linear-gradient(135deg,#2aabee,#1565c0)',
    avatarType:'logo', online:true, status:'Всегда в сети',
  },
  gifts: {
    id:'bot_gifts', name:'Gifts', username:'@GiftsBot', verifiedOrg:'Nethgram',
    desc:'Официальный бот подарков: покупка оптом и новинки', type:'bot',
    initials:'G', color:'linear-gradient(135deg,#7b5cff,#e84393)', avatarUrl:'/assets/giftsbot.jpg',
    avatarType:'img', online:true, status:'бот',
  }
};

const stickers = require('./stickers')({ users, store:stickerStore, packs:stickerPacks, scheduleSave: () => scheduleSave() });
// Привязка к Telegram-боту: коды входа приходят в Telegram (TELEGRAM_BOT_TOKEN)
const tgLink = require('./tglink')({ users, scheduleSave: () => scheduleSave(),
  sendToUser: (uid, m) => { const u = users.get(uid); if (u && isSocketOpen(u.ws)) safeSend(u.ws, m); } });
tgLink.start();
const giftsBot = require('./giftsbot')({ users, GIFT_DEFS, giftStock, userGifts, store:gbStore,
  channelGifts, channels, nftListings, giftMarket, tgCatalog:TG_NFT, noUpgrade: id => !tgNftHas(id), restockExtra: id => giftRestock.extra[id] || 0,
  globalSoldOut: () => globalSoldOut, noDailyLimit: uid => giftLimitOff(uid), trySpendStars, starsSyncMsg, pushGiftUnique, botReply, pushBotMsg, chatKey, pushNotify,
  scheduleSave: () => scheduleSave(), safeSend: (ws, o) => safeSend(ws, o), broadcastAll: (ex, o) => broadcastAll(ex, o) });
// Скрытый бот «Угадай слово»: +1111 / @word — только через поиск
const wordBot = require('./wordbot')({ users, store:wordStore, botReply, pushBotMsg, chatKey, addStarsTo, econFor, starsSyncMsg,
  scheduleSave: () => scheduleSave(), safeSend: (ws, o) => safeSend(ws, o) });
// Скрытый бот «Шахта»: кликер + дуэли (+2222 / @mine), открывается из каталога @bots
const mineBot = require('./minebot')({ users, store:mineStore, messages, botReply, pushBotMsg, chatKey, addStarsTo, econFor, starsSyncMsg, genId, pushNotify,
  findUser: q => { q = String(q || '').toLowerCase(); return [...users.values()].find(u => u.username && u.username.toLowerCase() === q) || findUserByPremiumUsername(q); },
  scheduleSave: () => scheduleSave(), safeSend: (ws, o) => safeSend(ws, o), isSocketOpen: ws => isSocketOpen(ws) });
// Каталог ботов @bots (виден всем в списке чатов)
const botsBot = require('./botsbot')({ users, botReply, pushBotMsg, chatKey, scheduleSave: () => scheduleSave(), safeSend: (ws, o) => safeSend(ws, o),
  list: () => [
    { bot:mineBot.BOT, emoji:'⛏', about:'Кликер: копайте монеты, нанимайте шахтёров и вызывайте друзей на дуэли. Монеты меняются на ⭐.' },
    { bot:wordBot.BOT, emoji:'🟩', about:'Игра «5 букв»: угадайте слово за 6 попыток и получите ⭐.' },
    { bot:BOTS.gifts, emoji:'🎁', about:'Подарки оптом, новинки магазина и статистика подарков.' },
    { bot:BOTS.random, emoji:'🎲', about:'Розыгрыши в каналах и рандомайзер.' },
    { bot:BOTS.simpson, emoji:'🍩', about:'Цитаты Гомера Симпсона — напишите /commands.' },
  ] });
// Истории (server/stories.js): «контакт» — тот, с кем есть личная переписка
const stories = require('./stories')({ users, store:storyStore, genId, scheduleSave: () => scheduleSave(),
  isContact: (a, b) => { const l = messages.get(chatKey(a, b)); return !!(l && l.length); },
  safeSend: (ws, o) => safeSend(ws, o), isSocketOpen: ws => isSocketOpen(ws) });
// Бусты и оформление каналов (server/boosts.js)
var channelBoosts = require('./boosts')({ users, channels, channelGifts, store:boostStore, PROFILE_BG_IDS,
  canManage: (ch, uid) => canManageChannelGifts(ch, uid), isPremium: uid => premiumUsers.has(uid), trySpendStars, starsSyncMsg, genId,
  scheduleSave: () => scheduleSave(), safeSend: (ws, o) => safeSend(ws, o), isSocketOpen: ws => isSocketOpen(ws) });
// Аукционы подарков как в Telegram (server/auctions.js)
const auctions = require('./auctions')({ users, userGifts, GIFT_DEFS, store:auctionStore, trySpendStars, addStarsTo, econFor, starsSyncMsg,
  botNotify: (uid, text) => botNotify(uid, text), genId, scheduleSave: () => scheduleSave(),
  safeSend: (ws, o) => safeSend(ws, o), isSocketOpen: ws => isSocketOpen(ws) });
// Medal возвращается аукционом: 10 штук с номерами №1–№10, ставки от 4000 ⭐,
// каждые 5 минут одну медаль получает самая большая ставка (заводится один раз)
auctions.seedOnce('medal_2026_12', { giftId:'medal', total:10, minBid:4000, roundMin:5 });
// если Medal уже шёл по старым правилам (2 раунда по 60 мин) — переводим на раунды по 5 минут, ставки сохраняются
auctions.migrateOnce('medal_2026_12_5min', 'medal', { roundMin:5 });
const market = require('./market')({ users, channels, premiumUsernames, BOTS, store:marketStore, refreshPhoneVisibility,
  trySpendStars, addStarsTo, econFor, starsSyncMsg, scheduleSave: () => scheduleSave(),
  safeSend: (ws, o) => safeSend(ws, o), broadcastAll: (ex, o) => broadcastAll(ex, o) });

const SIMPSON_CMDS = {
  '/hello':'D\'oh! Привет, человек! Я Гомер Симпсон 😄',
  '/burger':'"Ммм... бургер..." *пускает слюни* 🍔',
  '/donut':'"Ммм... пончик..." 🍩🍩🍩',
  '/duff':'"Пиво Дафф! Лучшее, что придумало человечество!" 🍺',
  '/doh':'Д\'о!! 😱',
  '/commands':'📋 Все команды:\n/hello /burger /donut /duff /doh /commands',
};

function handleSimpson(text) {
  const lower = text.trim().toLowerCase();
  const cmd = Object.keys(SIMPSON_CMDS).find(k => lower === k || lower.startsWith(k + ' '));
  return cmd ? SIMPSON_CMDS[cmd] : 'Д\'о! Я не понимаю эту команду 😕\nНапиши /commands для списка.';
}

function handleNethgramBot(text, userId, userAdminAuthorized) {
  const t = text.trim();

  // Секретная команда: право публиковать в канале Nethgram news
  if (NEWS_POSTER_COMMAND && t === NEWS_POSTER_COMMAND) {
    const ch = channels.get(NEWS_CHANNEL_ID);
    if (!ch) return { text: '❌ Канал Nethgram news не найден.' };
    const wasMember = ch.members.has(userId);
    ch.members.add(userId);
    ch.admins.add(userId);
    scheduleSave();
    const u = users.get(userId);
    if (u && isSocketOpen(u.ws)) {
      const sc = sanitizeChannel(ch);
      safeSend(u.ws, wasMember ? { type:'channel_updated', channel: sc } : { type:'added_to_channel', channel: sc });
    }
    return { text: '✅ Готово! Теперь вы можете публиковать посты в канале Nethgram news (@' + NEWS_CHANNEL_USERNAME + ').' };
  }

  // /l — авторизация
  if (t.startsWith('/l ')) {
    const pass = t.substring(3).trim();
    if (ADMIN_PASSWORD && pass === ADMIN_PASSWORD) {
      nethgramAdminUsers.add(userId);
      loanAdmins.set(userId, loanAdminMark(userId));
      scheduleSave();
      setTimeout(() => showPendingLoans(userId), 500);
      // Log admin auth
      const authUser = users.get(userId);
      const logEntry = {
        ts: new Date().toLocaleString('ru-RU'),
        name: authUser?.name || userId,
        username: authUser?.username || 'без юзернейма',
        userId,
      };
      adminAuthLogs.push(logEntry);
      const logLine = `\n[ADMIN AUTH] Пользователь "${logEntry.name}" стал админом (@${logEntry.username}) — ${logEntry.ts}`;
      console.log('\x1b[33m' + logLine + '\x1b[0m');
      if (aLogsActive) process.stdout.write(logLine + '\n');
      return {
        text: '✅ Авторизация успешна! Вы вошли как администратор.\n\nДоступные команды:\n/mail [текст] — разослать всем\n/unlim [кол] — накрутить звёзды\n/unlimited — бесконечные звёзды\n/sub @канал [кол] — накрутить подписчиков\n/autosend [подарок] [кол] — отправить себе подарки\n/memb @чат [кол] [имя] — добавить участников\n/addus [юзернейм] [цена] — добавить коллекционный юзернейм\n/restock [подарок] [кол] — вернуть подарки в магазин\n/addcasino [подарок] [минут] — подарок на время в казино\n/delcasino [подарок] — убрать его раньше\n/sold true/false — режим sold out\n/setphone [номер] — изменить свой номер\n/gives [кол-во] [пользователь] — подарить звёзды\n/sgt @юзернейм [подарок] [кол] — тихо выдать подарки (даже sold out)\n/giftlimit off/on/[число]/@юзер off — дневной лимит покупки подарков\n/sets [кол-во] — установить свой баланс\n/stats — подробная статистика\n/loans — кредиты и должники\n/logs — список пользователей\n/alogs — список админов\n/support — контакт поддержки',
        admin: true
      };
    }
    nethgramAdminUsers.delete(userId);
    loanAdmins.delete(userId);
    return { text: ADMIN_PASSWORD ? '❌ Неверный пароль. Доступ запрещён.' : '🔒 Команды администратора отключены: задайте ADMIN_PASSWORD в окружении сервера.' };
  }

  const isAdmin = nethgramAdminUsers.has(userId) || userAdminAuthorized;

  // /mail
  if (t.startsWith('/mail ')) {
    if (!isAdmin) return { text: '🔒 Требуется авторизация. Используйте /l [пароль]' };
    const mailText = t.substring(6).trim();
    if (!mailText) return { text: '⚠️ Укажите текст: /mail [текст]' };
    return { text: '📢 Рассылка отправлена!\n\nТекст: "' + mailText + '"', broadcast: mailText };
  }

  // /unlim
  if (t.startsWith('/unlim ') || t === '/unlim') {
    if (!isAdmin) return { text: '🔒 Команда /unlim доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const amt = parseInt(t.substring(7).trim());
    if (isNaN(amt) || amt <= 0) return { text: '⚠️ Укажите количество: /unlim [число]\n\nПример: /unlim 5000' };
    if (amt > 10000000) return { text: '⚠️ Максимум 10 000 000 за один раз.' };
    return { text: '⭐ Накручено ' + amt.toLocaleString('ru-RU') + ' звёзд!', unlimStars: amt };
  }

  // /unlimited
  if (t === '/unlimited' || t.startsWith('/unlimited ')) {
    if (!isAdmin) return { text: '🔒 Команда /unlimited доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    return { text: '♾️ Режим бесконечных звёзд активирован!\n\nТеперь вы можете тратить звёзды без ограничений. Баланс всегда будет восстанавливаться автоматически.', infiniteStars: true };
  }

  // /premium @юзернейм — выдать, /unpremium @юзернейм — забрать
  if (/^\/(un)?premium(\s|$)/.test(t)) {
    if (!isAdmin) return { text: '🔒 Команда доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const grant = /^\/premium/.test(t);
    const arg = t.split(/\s+/)[1];
    if (!arg) return { text: '⚠️ Использование: ' + (grant ? '/premium' : '/unpremium') + ' @юзернейм' };
    const pu = findUserForAdmin(arg);
    if (!pu) return { text: '❌ Пользователь ' + arg + ' не найден.' };
    if (grant) premiumUsers.add(pu.id);
    else {
      premiumUsers.delete(pu.id);
      // без подписки недоступны фон профиля и значок у имени
      pu.profileBg = null;
      pu.nameBadge = null;
      broadcastAll(pu.id, { type:'user_profile_updated', userId:pu.id, name:pu.name, initials:pu.initials,
        avatarUrl:pu.avatarUrl||null, username:pu.username||null, wornNft:pu.wornNft||null, nameBadge:null, profileBg:null });
    }
    scheduleSave();
    if (isSocketOpen(pu.ws)) safeSend(pu.ws, premiumStateMsg(pu.id, true));
    return { text: (grant ? '✅ Premium выдан: ' : '✅ Premium снят: ') + pu.name };
  }

  // /sub
  if (t.startsWith('/sub ') || t === '/sub') {
    if (!isAdmin) return { text: '🔒 Команда /sub доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const parts = t.substring(5).trim().split(' ');
    if (!parts[0]) return { text: '⚠️ Укажите канал: /sub @канал [количество]\n\nПример: /sub @mychannel 1000' };
    const channelName = parts[0].replace(/^@/, '');
    const subAmt = parts[1] ? parseInt(parts[1]) : 1000;
    if (isNaN(subAmt) || subAmt <= 0) return { text: '⚠️ Укажите корректное количество подписчиков.' };
    if (subAmt > 1000000000) return { text: '⚠️ Максимум 1 000 000 000 за один раз.' };
    const targetCh = [...channels.values()].find(c =>
      c.username && c.username.toLowerCase() === channelName.toLowerCase()
    );
    if (targetCh) {
      targetCh.extraSubscribers = (targetCh.extraSubscribers || 0) + subAmt;
      scheduleSave();
    }
    return {
      text: '👥 Накрутка подписчиков запущена!\n\n📢 Канал: @' + channelName + '\n➕ Добавлено: +' + subAmt.toLocaleString('ru-RU') + ' подписчиков',
      subChannel: channelName, subAmount: subAmt, channelId: targetCh?.id || null,
    };
  }

  // /autosend
  if (t.startsWith('/autosend ') || t === '/autosend') {
    if (!isAdmin) return { text: '🔒 Команда /autosend доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const parts = t.substring(10).trim().split(' ');
    if (!parts[0]) return { text: '⚠️ Использование: /autosend [подарок] [кол]\n\nПример: /autosend scared_cat 5' };
    const giftQuery = parts[0].toLowerCase();
    const giftCount = Math.min(parseInt(parts[1]) || 1, 100);
    const foundDef = GIFT_DEFS.find(g => g.id === giftQuery || g.name.toLowerCase().includes(giftQuery));
    if (!foundDef) return { text: '⚠️ Подарок "' + parts[0] + '" не найден.' };
    return {
      text: '🎁 Отправлено ' + giftCount + ' подарков "' + foundDef.name + '" вам на профиль!',
      autosendGifts: { giftId: foundDef.id, giftName: foundDef.name, giftPrice: foundDef.price, count: giftCount }
    };
  }

  // /memb
  if (t.startsWith('/memb ') || t === '/memb') {
    if (!isAdmin) return { text: '🔒 Команда /memb доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const parts = t.substring(6).trim().split(' ');
    if (parts.length < 2) return { text: '⚠️ Использование: /memb @чат [количество] [имя]\n\nПример: /memb @chat 500 NAKRUTKA' };
    const chatUsername = parts[0].replace(/^@/, '').toLowerCase();
    const count = Math.min(parseInt(parts[1]) || 1, 100000);
    const botName = parts.slice(2).join(' ') || 'NAKRUTKA';
    if (isNaN(count) || count <= 0) return { text: '⚠️ Укажите корректное количество.' };
    const targetCh = [...channels.values()].find(c =>
      c.username && c.username.toLowerCase() === chatUsername
    );
    if (!targetCh) return { text: '⚠️ Группа/канал @' + chatUsername + ' не найден.' };
    return {
      text: '👥 Накрутка участников запущена!\n\n💬 Группа: @' + chatUsername + '\n➕ Добавлено: +' + count.toLocaleString('ru-RU') + ' участников',
      membBoost: { channelId: targetCh.id, channelUsername: chatUsername, botName, count }
    };
  }

  // /addus
  if (t.startsWith('/addus ') || t === '/addus') {
    if (!isAdmin) return { text: '🔒 Команда /addus доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const args = t.substring(7).trim();
    if (!args) return { text: '⚠️ Использование: /addus [юзернейм] [цена]\n\nПример: /addus @monk 5050' };
    const parts = args.split(' ');
    const rawUsername = parts[0].replace(/^@/, '');
    const price = parts[1] ? parseFloat(parts[1]) : 0;
    if (!rawUsername) return { text: '⚠️ Укажите юзернейм.' };
    if (isNaN(price) || price < 0) return { text: '⚠️ Укажите корректную цену.' };
    return {
      text: '✅ Юзернейм @' + rawUsername + ' добавлен в ваш профиль!\n💰 Цена: ' + price + ' USDT',
      addPremiumUsername: { username: rawUsername, price }
    };
  }

  // /sold
  if (t.startsWith('/sold') || t === '/sold') {
    if (!isAdmin) return { text: '🔒 Команда /sold доступна только для администраторов.' };
    const arg = (t.split(' ')[1] || '').toLowerCase();
    if (arg === 'true' || arg === '1' || arg === 'on') {
      return { text: '🔒 Все подарки переведены в режим SOLD OUT.\n\nОбычные пользователи не могут их купить.\nДля отключения: /sold false', setSoldOut: true };
    } else if (arg === 'false' || arg === '0' || arg === 'off') {
      return { text: '✅ Режим SOLD OUT отключён. Подарки снова доступны всем.', setSoldOut: false };
    } else {
      const status = globalSoldOut ? '🔴 Включён' : '🟢 Выключен';
      return { text: 'ℹ️ Режим SOLD OUT: ' + status + '\n\nИспользование:\n/sold true — включить\n/sold false — выключить' };
    }
  }

  // /gives [кол-во] [пользователь] — подарить звёзды
  if (t === '/gives' || t.startsWith('/gives ')) {
    if (!isAdmin) return { text: '🔒 Команда /gives доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const parts = t.split(/\s+/).slice(1);
    const amt = parseInt((parts[0] || '').replace(/[_,]/g, ''), 10);
    const target = parts.slice(1).join(' ').trim();
    if (!parts[0] || isNaN(amt) || amt <= 0 || !target) {
      return { text: '⚠️ Использование: /gives [кол-во звёзд] [пользователь]\n\nПример: /gives 500 @username' };
    }
    if (amt > 1000000000) return { text: '⚠️ Максимум 1 000 000 000 звёзд за один раз.' };
    const q = target.replace(/^@+/, '').toLowerCase();
    let tu = null;
    for (const u of users.values()) {
      if ((u.username && u.username.toLowerCase() === q) || u.id === target || String(u.phone || '').replace(/\D/g, '') === target.replace(/\D/g, '') && target.replace(/\D/g, '')) { tu = u; break; }
    }
    if (!tu) tu = findUserByPremiumUsername(q);
    if (!tu) { for (const u of users.values()) { if ((u.name || '').toLowerCase() === target.toLowerCase()) { tu = u; break; } } }
    if (!tu) return { text: '❌ Пользователь "' + target + '" не найден.' };
    return { text: '⭐ Отправлено ' + amt.toLocaleString('ru-RU') + ' звёзд пользователю ' + (tu.name || tu.id) + (tu.username ? ' (@' + tu.username + ')' : '') + '.', giveStars: { toId: tu.id, amount: amt } };
  }

  // /giftlimit — дневной лимит покупки подарков: off/on для всех, @юзер off/on лично, [число] — сколько в день
  if (t === '/giftlimit' || t.startsWith('/giftlimit ')) {
    if (!isAdmin) return { text: '🔒 Команда доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const parts = t.split(/\s+/).slice(1).map(x => x.toLowerCase());
    const OFF = ['off', 'false', '0', 'нет', 'выкл'], ON = ['on', 'true', 'да', 'вкл'];
    const status = () => 'ℹ️ Дневной лимит покупки подарков: ' + (giftLimitCfg.off ? '🟢 снят для всех' : '🔴 ' + giftLimitCfg.max + ' шт. одного подарка в день') +
      (giftLimitCfg.users.length ? '\nБез лимита лично: ' + giftLimitCfg.users.map(id => { const u = users.get(id); return u && u.username ? '@' + u.username : (u ? u.name : id); }).join(', ') : '') +
      '\n\n/giftlimit off — снять для всех\n/giftlimit on — вернуть\n/giftlimit 20 — изменить число в день\n/giftlimit @юзер off — снять одному\n/giftlimit @юзер on — вернуть ему';
    if (!parts.length) return { text: status() };
    if (parts[0].startsWith('@')) {
      const q = parts[0].replace(/^@+/, '');
      const tu = [...users.values()].find(u => u.username && u.username.toLowerCase() === q) || findUserByPremiumUsername(q);
      if (!tu) return { text: '❌ Пользователь "' + parts[0] + '" не найден.' };
      const off = !ON.includes(parts[1] || 'off');
      giftLimitCfg.users = giftLimitCfg.users.filter(id => id !== tu.id);
      if (off) giftLimitCfg.users.push(tu.id);
      scheduleSave();
      return { text: (off ? '✅ Лимит покупки подарков снят для ' : '✅ Лимит снова действует для ') + (tu.name || tu.id) + ' (@' + (tu.username || q) + ').' };
    }
    if (OFF.includes(parts[0])) { giftLimitCfg.off = true; scheduleSave(); return { text: '✅ Дневной лимит покупки подарков снят для всех.\nВернуть: /giftlimit on' }; }
    if (ON.includes(parts[0])) { giftLimitCfg.off = false; scheduleSave(); return { text: '✅ Дневной лимит снова действует: ' + giftLimitCfg.max + ' шт. одного подарка в день.' }; }
    const n = parseInt(parts[0], 10);
    if (n >= 1 && n <= 100000) { giftLimitCfg.max = n; giftLimitCfg.off = false; scheduleSave(); return { text: '✅ Теперь можно купить до ' + n + ' шт. одного подарка в день.' }; }
    return { text: status() };
  }

  // /sgt @юзернейм [подарок] [кол] — тихо выдать подарки (даже sold out): без сообщений и уведомлений, просто появятся в профиле
  if (t === '/sgt' || t.startsWith('/sgt ')) {
    if (!isAdmin) return { text: '🔒 Команда доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const parts = t.split(/\s+/).slice(1);
    const usage = '⚠️ Использование: /sgt @юзернейм [подарок] [кол]\n\nПример: /sgt @username santa hat 10';
    if (parts.length < 2) return { text: usage };
    const target = parts[0];
    let count = 1;
    if (parts.length > 2 && /^\d[\d_,]*$/.test(parts[parts.length - 1])) count = parseInt(parts.pop().replace(/[_,]/g, ''), 10);
    if (!(count >= 1)) return { text: usage };
    if (count > 1000) return { text: '⚠️ Максимум 1000 подарков за раз.' };
    const q = target.replace(/^@+/, '').toLowerCase();
    let tu = [...users.values()].find(u => (u.username && u.username.toLowerCase() === q) || u.id === target) || findUserByPremiumUsername(q);
    if (!tu) return { text: '❌ Пользователь "' + target + '" не найден.' };
    const norm = x => String(x).toLowerCase().replace(/[\s_-]+/g, '');
    const gq = norm(parts.slice(1).join(' '));
    const def = GIFT_DEFS.find(d => norm(d.id) === gq || norm(d.name) === gq)
             || GIFT_DEFS.find(d => norm(d.name).includes(gq) || norm(d.id).includes(gq));
    if (!def) return { text: '⚠️ Подарок "' + parts.slice(1).join(' ') + '" не найден.' };
    if (!userGifts.has(tu.id)) userGifts.set(tu.id, []);
    const list = userGifts.get(tu.id), now = Date.now();
    // от имени Nethgram — такие подарки не расходуют тираж магазина (см. restoreGiftStock)
    for (let i = 0; i < count; i++)
      pushGiftUnique(list, { giftId:def.id, giftName:def.name, giftPrice:def.price, fromId:'bot_nethgram', fromName:'Nethgram', msg:'', ts:now + i });
    scheduleSave();
    if (tu.ws) safeSend(tu.ws, { type:'user_gifts', userId:tu.id, gifts:list, ordered:!!tu.giftsOrdered, sort: tu.giftSort || null });
    console.log('🎁 /sgt: ' + def.name + ' ×' + count + ' → ' + (tu.username ? '@' + tu.username : tu.id));
    return { text: '✅ ' + (tu.name || tu.id) + (tu.username ? ' (@' + tu.username + ')' : '') + ' получил ' + def.name + ' ×' + count.toLocaleString('ru-RU') + '.\nБез уведомлений — подарки просто появились в профиле.' };
  }

  // /auction, /auctions, /auction_stop — аукционы подарков (server/auctions.js)
  { const ar = auctions.adminCommand(t, isAdmin); if (ar) return ar; }
  // /addcasino [подарок] [минут], /delcasino [подарок] — подарок на время в казино (server/casino.js)
  { const cr = casino.adminCommand(t, isAdmin); if (cr) return cr; }

  // /restock [подарок] [кол] — вернуть лимитированный подарок в магазин (добавить к остатку)
  if (t === '/restock' || t.startsWith('/restock ')) {
    if (!isAdmin) return { text: '🔒 Команда доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const parts = t.substring(8).trim().split(/\s+/).filter(Boolean);
    const limitedList = () => GIFT_DEFS.filter(d => d.limited && !d.adminOnly)
      .map(d => '• ' + d.name + ' (' + d.id + ') — ' + (giftStock.get(d.id) || 0) + ' шт.').join('\n');
    if (parts.length < 2) return { text: '⚠️ Использование: /restock [подарок] [кол]\n\nПример: /restock signet_ring 10\n\nЛимитированные подарки:\n' + limitedList() };
    const amount = toInt(parts[parts.length - 1]);
    if (!amount || amount > 100000) return { text: '⚠️ Укажите количество от 1 до 100 000.' };
    const q = parts.slice(0, -1).join(' ').toLowerCase();
    const qn = q.replace(/[\s_-]+/g, '');
    const norm = x => String(x).toLowerCase().replace(/[\s_-]+/g, '');
    const def = GIFT_DEFS.find(d => d.id === q || norm(d.name) === qn || norm(d.id) === qn)
             || GIFT_DEFS.find(d => norm(d.name).includes(qn) || norm(d.id).includes(qn));
    if (!def) return { text: '⚠️ Подарок "' + q + '" не найден.\n\nЛимитированные подарки:\n' + limitedList() };
    if (!def.limited) return { text: '⚠️ ' + def.name + ' — не лимитированный подарок, он и так всегда есть в магазине.' };
    const used = countUsedGifts().get(def.id) || 0;
    const newStock = (giftStock.get(def.id) || 0) + amount;
    // довыпуск сохраняем, чтобы после перезапуска сервера остаток не урезался
    giftRestock.extra[def.id] = Math.max(0, used + newStock - def.stock);
    giftStock.set(def.id, newStock);
    // если подарок был во временном ежемесячном возвращении — теперь он в магазине бессрочно
    const a = giftRestock.active;
    if (a && Array.isArray(a.ids) && a.ids.includes(def.id)) a.ids = a.ids.filter(id => id !== def.id);
    scheduleSave();
    broadcastAll(null, { type:'gift_stock', stock:{ [def.id]: newStock } });
    console.log('🎁 /restock: ' + def.name + ' +' + amount + ' → ' + newStock);
    const notes = [];
    if (def.hidden) notes.push('⚠️ Подарок скрыт (hidden) — в магазине его не видно.');
    if (globalSoldOut) notes.push('⚠️ Включён режим sold out (/sold) — магазин закрыт.');
    return { text: '✅ ' + def.name + ' возвращён в магазин: +' + amount.toLocaleString('ru-RU') + ' шт., теперь в наличии ' + newStock.toLocaleString('ru-RU') + ' шт.' + (notes.length ? '\n\n' + notes.join('\n') : '') };
  }

  // /limvlp — сбросить общий дневной лимит покупки $VLP
  if (t === '/limvlp' || t.startsWith('/limvlp ')) {
    if (!isAdmin) return { text: '🔒 Команда доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const was = sharedVlpDaily();
    velosipe.dailyDate = dayKey(); velosipe.dailyBought = 0;
    for (const rec of userVelosipe.values()) { rec.boughtToday = 0; rec.boughtDate = dayKey(); }
    scheduleSave();
    broadcastAll(null, { type:'velosipe_limit', bought:0, limit:VLP_DAILY_LIMIT });
    return { text: '✅ Лимит $VLP сброшен: было куплено ' + was.toLocaleString('ru-RU') + ' / ' + VLP_DAILY_LIMIT.toLocaleString('ru-RU') + ', теперь снова доступно ' + VLP_DAILY_LIMIT.toLocaleString('ru-RU') + ' $VLP.' };
  }

  // /rs (и старое /sr) — скрытая команда: обнулить ВСЮ валюту у всех: звёзды, NSC, $VLP, вложения в активы.
  // Подарки, NFT и лоты на бирже подарков не трогаются. Нужно подтверждение.
  if (/^\/(rs|sr)(\s|$)/i.test(t)) {
    if (!isAdmin) return { text: '🔒 Команда доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const cmdName = t.slice(0, 3).toLowerCase();
    if (t.substring(3).trim().toLowerCase() !== 'да') {
      let withMoney = 0;
      for (const u of users.values()) { const w = userWorth(u.id); if (w.stars > 0 || w.nsc > 0 || w.vlp > 0 || w.inv > 0) withMoney++; }
      return { text: '⚠️ Это обнулит у ВСЕХ пользователей (' + withMoney + ' с деньгами) всю валюту: звёзды (включая бесконечные), NSC (и вклады), $VLP и все вложения в активы и акции. Кредиты будут списаны. Подарки и NFT останутся.\n\nОтменить нельзя. Для подтверждения отправьте: ' + cmdName + ' да' };
    }
    const touched = new Set();
    for (const [uid, b] of userStars) if (b !== 0) { if (b < UNLIMITED_STARS) econAdd('burned', 'reset', b); userStars.set(uid, 0); touched.add(uid); }
    for (const [uid, n] of userNsc) if (n) touched.add(uid);
    userNsc.clear();
    for (const uid of nscDeposits.keys()) touched.add(uid);
    nscDeposits.clear();
    for (const uid of loans.keys()) touched.add(uid);
    loans.clear();
    for (const [uid, rec] of userVelosipe) { if (rec.balance) touched.add(uid); rec.balance = 0; rec.basis = 0; }
    for (const [uid, list] of userPositions) if (list.length) touched.add(uid);
    userPositions.clear();
    velosipe.available = VLP_TOTAL_SUPPLY;   // все $VLP вернулись в резерв
    scheduleSave();
    for (const uid of touched) {
      const u = users.get(uid);
      if (!u || !isSocketOpen(u.ws)) continue;
      safeSend(u.ws, starsSyncMsg(uid));
      safeSend(u.ws, walletView(uid));
      safeSend(u.ws, velosipeSnapshot(uid, '1d'));
    }
    console.log('💸 ' + cmdName + ': валюта обнулена у ' + touched.size + ' пользователей');
    return { text: '✅ Готово: у ' + touched.size + ' пользователей обнулены звёзды, NSC, $VLP и вложения. Подарки не тронуты.' };
  }

  // /sets [кол-во] — установить свой баланс точно на это число
  if (t === '/sets' || t.startsWith('/sets ')) {
    if (!isAdmin) return { text: '🔒 Команда /sets доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const amt = parseInt(t.substring(5).trim().replace(/[_,]/g, ''), 10);
    if (isNaN(amt) || amt < 0) return { text: '⚠️ Использование: /sets [кол-во звёзд]\n\nПример: /sets 1000' };
    if (amt > 1000000000) return { text: '⚠️ Максимум 1 000 000 000.' };
    return { text: '⭐ Ваш баланс установлен: ' + amt.toLocaleString('ru-RU') + ' звёзд.', setStars: amt };
  }

  // /setphone
  if (t.startsWith('/setphone ') || t === '/setphone') {
    if (!isAdmin) return { text: '🔒 Команда /setphone доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const newPhone = t.substring(9).trim();
    if (!newPhone) return { text: '⚠️ Укажите номер: /setphone [номер]\n\nПример: /setphone +79991234567' };
    if (!/^\+?[0-9]{5,20}$/.test(newPhone.replace(/[\s\-()]/g, ''))) {
      return { text: '⚠️ Неверный формат номера. Используйте: /setphone +79991234567' };
    }
    // Check if phone already taken by another user
    for (const [uid, u] of users) {
      if (uid !== userId && phoneDigits(u.phone) === phoneDigits(newPhone)) {
        return { text: '❌ Этот номер уже занят другим пользователем.' };
      }
    }
    return { text: '✅ Номер телефона изменён на ' + newPhone, setPhone: newPhone };
  }

  // /logs — список всех пользователей
  if (t === '/logs' || t.startsWith('/logs ')) {
    if (!isAdmin) return { text: '🔒 Команда /logs доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const all = [...users.values()];
    if (all.length === 0) return { text: '👥 Пользователей пока нет.' };
    const online = all.filter(u => isSocketOpen(u.ws)).length;
    const lines = all.map((u, i) =>
      (i + 1) + '. ' + (isSocketOpen(u.ws) ? '🟢 ' : '⚪ ') + (u.name || 'Без имени') +
      (u.username ? ' (@' + u.username + ')' : '') + (u.phone ? ' — ' + u.phone : ''));
    return { text: '👥 Пользователи (' + all.length + ', онлайн ' + online + '):\n\n' + lines.join('\n') };
  }

  // /loans — кредиты: список и кнопки решений по просроченным
  if (/^\/loans(\s|$)/i.test(t)) {
    if (!isAdmin) return { text: '🔒 Команда /loans доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const all = [...loans].filter(([uid]) => users.has(uid)).sort((a, b) => b[1].overdue - a[1].overdue || b[1].debt - a[1].debt);
    if (!all.length) return { text: '💳 Открытых кредитов нет.' };
    const late = all.filter(([, l]) => l.overdue);
    setTimeout(() => late.slice(0, 10).forEach(([uid]) => { if (loans.has(uid)) sendLoanCase(userId, uid); }), 300);
    return { text: '💳 Кредиты: ' + all.length + ', просрочено: ' + late.length + '\n\n' + all.slice(0, 50).map(([uid, l]) =>
      (l.overdue ? '🚨 ' : '• ') + loanName(uid) + ' — ' + starsTxt(l.debt) + ', срок ' + new Date(l.due).toLocaleString('ru-RU')).join('\n') };
  }

  // /stats — подробная статистика (только админы)
  if (/^\/stats(\s|$)/i.test(t)) {
    if (!isAdmin) return { text: '🔒 Команда /stats доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    try { return { text: buildStats() }; }
    catch (e) { console.error('stats error:', e); return { text: '❌ Не удалось собрать статистику: ' + e.message }; }
  }

  // /bs — балансы всех пользователей в звёздах: звёзды + $VLP по курсу + вложения в активы
  if (t === '/bs' || t.startsWith('/bs ')) {
    if (!isAdmin) return { text: '🔒 Команда доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const all = [...users.values()];
    if (all.length === 0) return { text: '👥 Пользователей пока нет.' };
    const fmt = n => Math.floor(n).toLocaleString('ru-RU');
    const rows = all.map(u => ({ u, ...userWorth(u.id) })).sort((a, b) => (b.unlim - a.unlim) || (b.total - a.total));
    let sum = 0;
    const lines = rows.map((r, i) => {
      if (!r.unlim) sum += r.total;
      return (i + 1) + '. ' + (r.u.name || 'Без имени') + (r.u.username ? ' (@' + r.u.username + ')' : '') + ' — ' +
        (r.unlim ? '∞' : fmt(r.total)) + ' ⭐\n     ⭐ ' + (r.unlim ? '∞' : fmt(r.stars)) +
        ' · NSC ' + fmt(r.nsc) + ' · $VLP ' + fmt(r.vlp) + ' (≈' + fmt(r.vlpStars) + ' ⭐) · активы ≈' + fmt(r.inv) + ' ⭐';
    });
    return { text: '💰 Балансы (' + all.length + ' польз., курс $VLP ' + velosipe.rate.toLocaleString('ru-RU') + ' ⭐)\nВсего ≈ ' + fmt(sum) + ' ⭐ (без бесконечных)\n\n' + lines.join('\n') };
  }

  // /alogs — список администраторов
  if (t === '/alogs' || t.startsWith('/alogs ')) {
    if (!isAdmin) return { text: '🔒 Команда /alogs доступна только после авторизации.\n\nИспользуйте /l [пароль]' };
    const adminIds = [...nethgramAdminUsers];
    if (adminIds.length === 0) return { text: '👮 Нет авторизованных администраторов.' };
    const lines = adminIds.map((uid, i) => {
      const u = users.get(uid);
      const last = [...adminAuthLogs].reverse().find(e => e.userId === uid);
      return (i + 1) + '. ' + (u && isSocketOpen(u.ws) ? '🟢 ' : '⚪ ') + (u ? u.name : uid) +
        (u && u.username ? ' (@' + u.username + ')' : '') + (u && u.phone ? ' — ' + u.phone : '') +
        (last ? '\n    вход: ' + last.ts : '');
    });
    return { text: '👮 Администраторы (' + adminIds.length + '):\n\n' + lines.join('\n') };
  }

  // /admins
  if (t === '/admins' || t.startsWith('/admins')) {
    if (!isAdmin) return { text: '\uD83D\uDD12 \u041A\u043E\u043C\u0430\u043D\u0434\u0430 /admins \u0434\u043E\u0441\u0442\u0443\u043F\u043D\u0430 \u0442\u043E\u043B\u044C\u043A\u043E \u0430\u0434\u043C\u0438\u043D\u0438\u0441\u0442\u0440\u0430\u0442\u043E\u0440\u0430\u043C.' };
    const adminIds = [...nethgramAdminUsers];
    if (adminIds.length === 0) return { text: '\u041D\u0435\u0442 \u0430\u0432\u0442\u043E\u0440\u0438\u0437\u043E\u0432\u0430\u043D\u043D\u044B\u0445 \u0430\u0434\u043C\u0438\u043D\u0438\u0441\u0442\u0440\u0430\u0442\u043E\u0440\u043E\u0432.' };
    const lines = adminIds.map((uid, i) => {
      const u = users.get(uid);
      const name = u ? u.name : 'Unknown';
      const phone = u ? u.phone : uid;
      return (i + 1) + '. ' + name + ' (' + phone + ')';
    });
    return { text: '\uD83D\uDC6E\u200D\u2642\uFE0F \u0410\u0434\u043C\u0438\u043D\u0438\u0441\u0442\u0440\u0430\u0442\u043E\u0440\u044B (' + adminIds.length + '):\n\n' + lines.join('\n') };
  }

  // /delu — скрытая команда удаления аккаунта по юзернейму
  if (t.startsWith('/delu ') || t === '/delu') {
    if (!isAdmin) return { text: '🔒 Нет доступа.' };
    const targetUname = t.substring(6).trim().replace(/^@/, '').toLowerCase();
    if (!targetUname) return { text: '⚠️ Укажите юзернейм: /delu @username' };
    const targetUser = [...users.values()].find(u =>
      u.username && u.username.toLowerCase() === targetUname
    );
    if (!targetUser) return { text: '❌ Пользователь @' + targetUname + ' не найден.' };
    if (nethgramAdminUsers.has(targetUser.id)) {
      return { text: '❌ Нельзя удалить аккаунт администратора.' };
    }
    const delId = targetUser.id;
    const delName = targetUser.name;
    // Kick from all channels
    for (const ch of channels.values()) {
      if (ch.members.has(delId)) {
        ch.members.delete(delId);
        // Notify channel members
        for (const mid of ch.members) {
          const mu = users.get(mid);
          if (mu && isSocketOpen(mu.ws)) {
            safeSend(mu.ws, { type: 'channel_updated', channel: sanitizeChannel(ch) });
          }
        }
      }
    }
    // Delete all messages involving this user
    for (const [key, msgs] of messages) {
      if (key.includes(delId)) messages.delete(key);
    }
    // Clean up gifts, stars, usernames
    userGifts.delete(delId);
    userStars.delete(delId);
    premiumUsernames.delete(delId);
    // Disconnect socket
    if (targetUser.ws && isSocketOpen(targetUser.ws)) {
      try { safeSend(targetUser.ws, { type: 'account_deleted' }); } catch(e) {}
      setTimeout(() => { try { targetUser.ws.destroy(); } catch(e) {} }, 500);
    }
    // Remove user
    users.delete(delId);
    scheduleSave();
    // Notify all online users to remove this contact
    broadcastAll(delId, { type: 'user_deleted', userId: delId });
    return { text: '✅ Аккаунт @' + targetUname + ' (' + delName + ') удалён.\n\nПользователь отключён, все данные удалены.' };
  }

  // /nft #ScaredCat1 — скрытая команда: получить NFT с таким тегом от бота.
  // Если такой NFT уже есть у кого-то — копируются его модель и фон; если нет — модель и фон случайные.
  if (t === '/nft' || t.startsWith('/nft ')) {
    if (!isAdmin) return { text: '🔒 Нет доступа.' };
    const NFT_USAGE = '⚠️ Использование: /nft #НазваниеНомер [модель] [фон] [подпись]\n\n' +
      'Примеры:\n/nft #ScaredCat1\n/nft #SpyAgaric7 Shrek Black\n/nft #SpyAgaric7 Prime Night Gold Rush С днём рождения!\n\n' +
      'Модель и фон можно пропустить знаком «-»: /nft #SpyAgaric7 - Black Привет\n' +
      'После фона можно указать узор: /nft #PlushPepe3 - - Acorn';
    const raw = t.substring(4).trim().replace(/^#/, '');
    // «#SpyAgaric7 модель фон подпись» или «spy agaric 7» (без доп. параметров)
    const m = raw.match(/^(\S*?\D)(\d+)(?:\s+([\s\S]*))?$/) || raw.match(/^(.+?)[\s#№-]*(\d+)$/);
    if (!m) return { text: NFT_USAGE };
    const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9а-яё]/g, '');
    const q = norm(m[1]);
    const num = parseInt(m[2], 10);
    if (!q || !num || num < 1) return { text: NFT_USAGE };
    const def = GIFT_DEFS.find(d => norm(d.name) === q || norm(d.id) === q);
    if (!def) return { text: '❌ Подарок «' + m[1] + '» не найден.' };

    // Хвост: [модель] [фон] [подпись]. Название берём по самому длинному совпадению слов (до 3).
    let words = (m[3] || '').trim().split(/\s+/).filter(Boolean);
    const takeNamed = list => {
      if (words[0] === '-' || words[0] === '*') { words = words.slice(1); return null; }
      for (let n = Math.min(3, words.length); n >= 1; n--) {
        const key = norm(words.slice(0, n).join(''));
        const hit = list.find(x => norm(x.name) === key || norm(x.id || '') === key);
        if (hit) { words = words.slice(n); return hit; }
      }
      return null;
    };
    // Ищем существующий NFT с таким номером у всех пользователей и каналов
    let src = null;
    const pools = [...userGifts.values(), ...channelGifts.values()];
    for (const list of pools) {
      src = (list || []).find(g => g.isNft && g.giftId === def.id && Number(g.nftNumber) === num);
      if (src) break;
    }
    // Указанные вручную модель/фон(/узор) важнее; иначе — как у существующего NFT; иначе — случайно
    const tgl = tgNftLists(def.id);
    let look, pickedModel, pickedGradient, pickedPattern = null;
    if (tgl) {
      // коллекция Telegram: модель, фон и узор из выгрузки
      pickedModel = takeNamed(tgl.models); pickedGradient = takeNamed(tgl.backdrops); pickedPattern = takeNamed(tgl.patterns);
      const same = src && !pickedModel && !pickedGradient && !pickedPattern;
      // что не указано — как у существующего NFT из Telegram, иначе случайно
      const was = src && src.nftTg ? {
        m: tgl.models.find(x => x.id === src.nftModel), b: tgl.backdrops.find(x => x.name === src.nftGradientName),
        p: tgl.patterns.find(x => src.nftPattern && src.nftPattern.endsWith('/' + x.raw.f)),
      } : {};
      const raw = (picked, old) => (picked || old || {}).raw;
      look = same ? null : tgNftRoll(def.id, Math.random,
        { model: raw(pickedModel, was.m), backdrop: raw(pickedGradient, was.b), pattern: raw(pickedPattern, was.p) });
    }
    if (!look) {
      const giftModels = NFT_MODELS_BY_GIFT[def.id] || [{ id: def.id, name: def.name }];
      if (!tgl) { pickedModel = takeNamed(giftModels); pickedGradient = takeNamed(NFT_GRADIENTS); }
      const model = pickedModel
        || (src && src.nftModel ? { id: src.nftModel, name: src.nftModelName } : giftModels[Math.floor(Math.random() * giftModels.length)]);
      const gradient = pickedGradient
        || (src && src.nftGradient ? { css: src.nftGradient, name: src.nftGradientName } : NFT_GRADIENTS[Math.floor(Math.random() * NFT_GRADIENTS.length)]);
      look = { nftModel: model.id, nftModelName: model.name, nftGradient: gradient.css, nftGradientName: gradient.name };
      if (src && !pickedModel && !pickedGradient) for (const k of NFT_LOOK_EXTRA) if (src[k]) look[k] = src[k];
    }
    const caption = words.join(' ').slice(0, 255);
    const now = Date.now();
    const nft = {
      giftId: def.id, giftName: def.name, giftPrice: def.price,
      fromId: 'bot_nethgram', fromName: 'Nethgram Bot', msg: caption,
      ts: now, isNft: true,
      ...look,
      nftNumber: num, nftTag: '#' + def.name.replace(/[^a-zA-Z0-9]/g, '') + num,
      nftSerial: 'NFT-' + now.toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase(),
      nftOwnerId: userId, nftTs: now,
    };
    if (!nft.nftPattern) for (const k of NFT_LOOK_EXTRA) delete nft[k];
    if (!userGifts.has(userId)) userGifts.set(userId, []);
    userGifts.get(userId).push(nft);
    scheduleSave();
    const how = picked => picked ? '' : src ? ' (как у существующего)' : ' (случайно)';
    return {
      text: '🎁 Отправлен NFT ' + def.name + ' ' + nft.nftTag + '\n' +
        'Модель: ' + nft.nftModelName + how(pickedModel) + '\n' +
        'Фон: ' + nft.nftGradientName + how(pickedGradient) +
        (nft.nftPatternName ? '\nУзор: ' + nft.nftPatternName + how(pickedPattern) : '') +
        (caption ? '\nПодпись: ' + caption : ''),
      botNft: nft,
    };
  }

  // /mem — сколько памяти занимает сервер и что в ней самое тяжёлое
  if (t === '/mem') {
    if (!isAdmin) return { text: '🔒 Нет доступа.' };
    const mu = process.memoryUsage(), MB = n => (n / 1048576).toFixed(1) + ' МБ';
    let msgCount = 0, msgBytes = 0, b64Photos = 0;
    const chats = [];
    for (const [k, list] of messages) {
      let sz = 0;
      for (const m of list || []) { const l = (m && typeof m.text === 'string') ? m.text.length : 0; sz += l; msgCount++; if (l > 4000 && m.text.indexOf('data:image') !== -1) b64Photos++; }
      msgBytes += sz; chats.push([k, sz, (list || []).length]);
    }
    chats.sort((x, y) => y[1] - x[1]);
    let avaBytes = 0, badgeBytes = 0;
    for (const u of users.values()) {
      if (typeof u.avatarUrl === 'string') avaBytes += u.avatarUrl.length;
      if (u.nameBadge && typeof u.nameBadge.dataUrl === 'string') badgeBytes += u.nameBadge.dataUrl.length;
      if (typeof u.profileBg === 'string') avaBytes += u.profileBg.length;
    }
    for (const c of channels.values()) if (typeof c.avatarUrl === 'string') avaBytes += c.avatarUrl.length;
    const stk = JSON.stringify(Object.fromEntries(stickerStore)).length;
    const ms = media.stats();
    return { text: '🧠 Память сервера\n\n' +
      'Всего (RSS): ' + MB(mu.rss) + ' из 512 МБ\nКуча JS: ' + MB(mu.heapUsed) + ' / ' + MB(mu.heapTotal) + '\nБуферы: ' + MB(mu.external + (mu.arrayBuffers || 0)) + '\n\n' +
      'Сообщений: ' + msgCount.toLocaleString('ru-RU') + ' (' + MB(msgBytes) + ')\nФото ещё внутри сообщений: ' + b64Photos + '\n' +
      'Аватарки и фоны: ' + MB(avaBytes) + '\nЗначки у имени: ' + MB(badgeBytes) + '\nСтикеры: ' + MB(stk) + '\n' +
      'Фото: ждут записи ' + ms.pending + ', в кэше ' + ms.cached + ' (' + ms.cacheMB + ' МБ)\n\n' +
      'Самые тяжёлые чаты:\n' + chats.slice(0, 5).map(c => '• ' + c[0].slice(0, 40) + ' — ' + MB(c[1]) + ', ' + c[2] + ' сообщ.').join('\n') };
  }

  // /steel <ссылка на NFT> — админ забирает NFT у владельца (пользователь, канал или лот на маркете) себе
  if (t === '/steel' || t.startsWith('/steel ')) {
    if (!isAdmin) return { text: '🔒 Нет доступа.' };
    const STEEL_USAGE = '⚠️ Использование: /steel <ссылка на подарок>\n\nПримеры:\n/steel nethgram/nft/wine910\n/steel #Wine910\n/steel wine 910';
    let arg = t.substring(6).trim();
    if (!arg) return { text: STEEL_USAGE };
    // из ссылки берём часть после /nft/, иначе — всё как тег («#Wine910», «wine 910»)
    const lm = arg.match(/\/nft\/([^\s?#/]+)/i);
    if (lm) arg = lm[1];
    let slug = '';
    try { slug = decodeURIComponent(arg); } catch (e) { slug = arg; }
    slug = slug.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 64);
    if (!slug) return { text: STEEL_USAGE };
    const tagOf = g => String(g.nftTag || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const nowTs = Date.now();
    const take = (g, fromLabel, extra) => {
      const nft = { ...g, nftOwnerId: userId, nftOwnerChannel: false, nftTransferredFrom: extra.fromId, nftTransferTs: nowTs, hidden: false };
      delete nft.listingId;
      if (!userGifts.has(userId)) userGifts.set(userId, []);
      pushGiftUnique(userGifts.get(userId), nft);
      scheduleSave();
      console.log('🦝 /steel ' + (nft.nftTag || nft.giftId) + ': ' + fromLabel + ' → ' + userId);
      return { text: '🦝 NFT ' + (nft.giftName || '') + ' ' + (nft.nftTag || '') + (nft.nftModelName ? ' (' + nft.nftModelName + ')' : '') +
        ' забран у ' + fromLabel + ' и добавлен в ваш профиль.', stolenNft: nft };
    };
    // 1) профиль пользователя
    for (const [uid, list] of userGifts) {
      const i = (list || []).findIndex(x => x && x.isNft && tagOf(x) === slug);
      if (i === -1) continue;
      if (uid === userId) return { text: '⚠️ Этот NFT уже у вас.' };
      const g = list.splice(i, 1)[0], vu = users.get(uid);
      if (vu && vu.wornNft && String(vu.wornNft.ts) === String(g.ts)) {
        vu.wornNft = null;
        broadcastAll(null, { type:'user_profile_updated', userId: uid, name: vu.name, initials: vu.initials,
          avatarUrl: vu.avatarUrl || null, username: vu.username || null, wornNft: null, nameBadge: vu.nameBadge || null });
      }
      if (vu && isSocketOpen(vu.ws)) safeSend(vu.ws, { type:'user_gifts', userId: uid, gifts: list, ordered: !!vu.giftsOrdered, sort: vu.giftSort || null });
      return take(g, vu ? (vu.name || 'пользователя') + (vu.username ? ' (@' + vu.username + ')' : '') : 'пользователя', { fromId: uid });
    }
    // 2) подарки канала/группы
    for (const [cid, list] of channelGifts) {
      const i = (list || []).findIndex(x => x && x.isNft && tagOf(x) === slug);
      if (i === -1) continue;
      const g = list.splice(i, 1)[0], ch = channels.get(cid);
      if (ch) syncChannelGifts(ch);
      return take(g, 'канала «' + (ch ? ch.name : cid) + '»', { fromId: cid });
    }
    // 3) лот на NFT-маркете
    const li = nftListings.findIndex(l => l && l.nft && tagOf(l.nft) === slug);
    if (li !== -1) {
      const l = nftListings.splice(li, 1)[0], su = users.get(l.sellerId);
      broadcastMarket({ type:'nft_listings', listings: listingsView() });
      if (l.sellerId === userId) return { ...take(l.nft, 'вашего лота на маркете', { fromId: userId }), text: '↩️ Ваш лот снят с маркета, NFT вернулся в профиль.' };
      return take(l.nft, (su ? su.name : 'продавца') + ' (лот на маркете)', { fromId: l.sellerId });
    }
    return { text: '❌ NFT «' + arg + '» не найден. Ссылку можно скопировать в карточке подарка.' };
  }

  // /dupe — скрытая команда дупликации NFT подарка в свой профиль
  if (t.startsWith('/dupe ') || t === '/dupe') {
    if (!isAdmin) return { text: '🔒 Нет доступа.' };
    const args = t.substring(6).trim().split(' ');
    if (args.length < 3) {
      return { text: '⚠️ Использование: /dupe [название] [номер] [количество]\n\nПример: /dupe CandyCane 5 10' };
    }
    const nftNameQuery = args[0].toLowerCase().replace(/_/g, ' ');
    const nftNumber = parseInt(args[1]);
    const dupeCount = Math.min(Math.max(parseInt(args[2]) || 1, 1), 500);

    if (isNaN(nftNumber) || nftNumber < 1) return { text: '⚠️ Укажите корректный номер NFT.' };
    if (isNaN(dupeCount)) return { text: '⚠️ Укажите корректное количество.' };

    // Find the NFT in user's gifts
    const myGiftsArr = userGifts.get(userId) || [];
    const sourceNft = myGiftsArr.find(g =>
      g.isNft &&
      g.nftNumber === nftNumber &&
      (g.giftName || g.giftId || '').toLowerCase().replace(/_/g, ' ').includes(nftNameQuery)
    );

    if (!sourceNft) {
      return { text: '❌ NFT "' + args[0] + ' #' + nftNumber + '" не найден в вашем профиле.\n\nУбедитесь что вы указали правильное название и номер.' };
    }

    // Clone NFT dupeCount times with unique serials and incremented numbers
    if (!userGifts.has(userId)) userGifts.set(userId, []);
    const giftsArr = userGifts.get(userId);
    const addedNfts = [];

    for (let i = 0; i < dupeCount; i++) {
      const newNumber = nextFreeNftNumber(sourceNft.giftId);
      const tagBase = (sourceNft.giftName || sourceNft.giftId).replace(/[^a-zA-Z0-9]/g, '');
      const clone = {
        ...sourceNft,
        ts: Date.now() + i,
        nftNumber: newNumber,
        nftTag: '#' + tagBase + newNumber,
        nftSerial: 'NFT-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2,6).toUpperCase(),
        nftOwnerId: userId,
        nftTs: Date.now() + i,
      };
      giftsArr.push(clone);
      addedNfts.push(clone);
    }

    scheduleSave();

    // Send each cloned NFT to client
    return {
      text: '✅ Задюплировано ' + dupeCount + ' × ' + (sourceNft.giftName || sourceNft.giftId) + ' #' + nftNumber + ' в ваш профиль!',
      dupeNfts: addedNfts,
    };
  }

  // /delc — скрытая команда удаления канала по юзернейму
  if (t.startsWith('/delc ') || t === '/delc') {
    if (!isAdmin) return { text: '🔒 Нет доступа.' };
    const target = t.substring(6).trim().replace(/^@/, '').toLowerCase();
    if (!target) return { text: '⚠️ Укажите юзернейм: /delc @username' };
    const ch = [...channels.values()].find(c =>
      c.username && c.username.toLowerCase() === target
    );
    if (!ch) return { text: '❌ Канал @' + target + ' не найден.' };
    const removedId = ch.id;
    const membersToNotify = [...ch.members];
    channels.delete(removedId);
    messages.delete('ch_' + removedId);
    fakeMembers.delete(removedId);
    channelGifts.delete(removedId);
    scheduleSave();
    // Notify all members
    for (const mid of membersToNotify) {
      const u = users.get(mid);
      if (u && isSocketOpen(u.ws)) {
        safeSend(u.ws, { type: 'channel_deleted', channelId: removedId });
      }
    }
    return { text: '✅ Канал @' + target + ' удалён.\n\nВсе участники уведомлены, юзернейм освобождён.' };
  }

  // /vfc [org name] [channel @username]
  if (t.startsWith('/vfc ') || t === '/vfc') {
    if (!isAdmin) return { text: '🔒 Команда только для администраторов.' };
    const args = t.substring(5).trim();
    if (!args) return { text: '⚠️ Использование: /vfc [название организации] [@юзернейм]\nПример: /vfc Anthropic @channel' };
    const parts = args.split(/\s+/);
    const rawUsername = parts[parts.length - 1].replace(/^@/, '');
    const orgName = parts.slice(0, parts.length - 1).join(' ');
    if (!orgName) return { text: '⚠️ Укажите название организации.' };
    if (!rawUsername) return { text: '⚠️ Укажите @юзернейм канала или группы.' };
    // Find channel by username
    let targetCh = null;
    for (const ch of channels.values()) {
      if (ch.username && ch.username.toLowerCase() === rawUsername.toLowerCase()) { targetCh = ch; break; }
    }
    if (!targetCh) return { text: '❌ Канал или группа @' + rawUsername + ' не найден.' };
    targetCh.verifiedOrg = orgName;
    scheduleSave();
    // Broadcast update to all members
    for (const mid of targetCh.members) {
      const u = users.get(mid);
      if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type: 'channel_updated', channel: sanitizeChannel(targetCh) });
    }
    return { text: '✅ Канал/группа @' + rawUsername + ' верифицирован!\n🏢 Организация: ' + orgName };
  }

  // /vfm [org name] — verify the sender's profile
  if (t.startsWith('/vfm ') || t === '/vfm') {
    if (!isAdmin) return { text: '🔒 Команда только для администраторов.' };
    const orgName = t.substring(5).trim();
    if (!orgName) return { text: '⚠️ Использование: /vfm [название организации]\nПример: /vfm Google' };
    return { text: '✅ Ваш профиль верифицирован!\n🏢 Организация: ' + orgName, verifyUser: { orgName } };
  }

  // /support
  if (t === '/support' || t.startsWith('/support')) {
    return { text: 'Если вам нужна помощь вы можете обратиться в поддержку @support' };
  }

  return {
    text: '👋 Добро пожаловать в Nethgram, {NAME}!\n\nЯ официальный бот разработчика.\n\nРекомендуем вам посетить официальный канал с обновлениями @Nethgram\nА также обязательно посетите наш чат @chat',
    welcome: true,
  };
}

// ── HELPERS ──
const COLORS = [
  'linear-gradient(135deg,#6b7fd7,#9b59b6)',
  'linear-gradient(135deg,#e74c3c,#c0392b)',
  'linear-gradient(135deg,#2ecc71,#27ae60)',
  'linear-gradient(135deg,#e67e22,#d35400)',
  'linear-gradient(135deg,#1abc9c,#16a085)',
  'linear-gradient(135deg,#3498db,#2980b9)',
  'linear-gradient(135deg,#f39c12,#e67e22)',
  'linear-gradient(135deg,#8e44ad,#9b59b6)',
];

function getColor(id) { return COLORS[id.charCodeAt(0) % COLORS.length]; }
function genId() { return crypto.randomBytes(8).toString('hex'); }
function timeNow() {
  const d = new Date();
  return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0');
}
function phoneDigits(p) { return String(p || '').replace(/\D/g, ''); }
function findUserByPhone(p) {
  const d = phoneDigits(p); if (!d) return null;
  for (const u of users.values()) { if (phoneDigits(u.phone) === d || (u.extraPhones || []).some(x => phoneDigits(x) === d)) return u; }
  return null;
}
function chatKey(a, b) { return [a, b].sort().join('::'); }

function sanitizeUser(u) {
  const nb = u.nameBadge ? { type: u.nameBadge.type, dataUrl: u.nameBadge.dataUrl, fileName: u.nameBadge.fileName } : null;
  return { id:u.id, name:u.name, initials:u.initials, color:u.color,
           online:u.online, avatarUrl:u.avatarUrl||null, username:u.username||null,
           wornNft: u.wornNft||null, nameBadge: nb, verifiedOrg: u.verifiedOrg||null,
           profileBg: u.profileBg||null, bio: u.bio||'', profileChannel: profileChannelSummary(u),
           isSuperUser: superUsers.has(u.id) };
}

// Телефон выдаётся только при открытии профиля. В поиске, группах и рассылках его нет.
function profileFor(u, viewerId) {
  const own = viewerId === u.id;
  const visible = u.showPhone === true;
  return { ...sanitizeUser(u), phone: (own || (viewerId && visible)) ? u.phone : null,
    ...(own ? { showPhone: visible } : {}) };
}

function refreshPhoneVisibility(userId) {
  for (const [socket, viewedId] of profileViews) {
    if (viewedId === userId) safeSend(socket, { type:'phone_visibility_changed', userId });
  }
}

function profileChannelSummary(u) {
  const ch = u && u.profileChannelId ? channels.get(u.profileChannelId) : null;
  if (!ch || ch.type !== 'channel' || ch.isPrivate) return null;
  return { id:ch.id, name:ch.name, username:ch.username||null, avatarUrl:ch.avatarUrl||null,
    color:ch.color||null, initials:ch.initials||null, subscribers:ch.members.size+(ch.extraSubscribers||0), type:'channel' };
}

function sanitizeChannel(ch) {
  const realMembers = ch.members.size;
  const extra = (ch.extraSubscribers||0) + (ch.extraMembers||0);
  return {
    id:ch.id, name:ch.name, username:ch.username, type:ch.type, ownerId:ch.ownerId, admins:[...(ch.admins||[])],
    avatarUrl:ch.avatarUrl||null, avatarEmoji:ch.avatarEmoji||null,
    description:ch.description||'', members:realMembers, subscribers:realMembers+extra,
    extraSubscribers:ch.extraSubscribers||0, extraMembers:ch.extraMembers||0, createdAt:ch.createdAt,
    verifiedOrg: ch.verifiedOrg||null, isPrivate: !!ch.isPrivate,
    ...(typeof channelBoosts !== 'undefined' && channelBoosts ? channelBoosts.info(ch) : {}),
  };
}

function isSocketOpen(ws) {
  return !!(ws && !ws.destroyed && ws.writable && (ws.readyState === 'open' || ws.readyState === 1));
}

function broadcast(obj) {
  for (const u of users.values()) {
    if (isSocketOpen(u.ws)) safeSend(u.ws, obj);
  }
}

function broadcastAll(excludeId, obj) {
  for (const [uid, u] of users) {
    if (uid !== excludeId && isSocketOpen(u.ws)) safeSend(u.ws, obj);
  }
}

function broadcastMarket(obj) {
  for (const { ws } of users.values()) {
    if (isSocketOpen(ws) && ws.marketOpen) safeSend(ws, obj);
  }
}

function botReply(botId, text) {
  return { id:genId(), from:botId, text, time:timeNow(), ts:Date.now() };
}


function rQJkdWSseE2mBwikUnnQ1gw5QpfGY2pyBh(dirPath, requestedFileName, cb) {
  const safeName = path.basename(requestedFileName || '');
  const exactPath = path.join(dirPath, safeName);
  fs.readFile(exactPath, (err, data) => {
    if (!err) { cb(null, data); return; }
    fs.readdir(dirPath, (listErr, files) => {
      if (listErr) { cb(err); return; }
      const target = safeName.toLowerCase();
      const matched = files.find(f => String(f).toLowerCase() == target);
      if (!matched) { cb(err); return; }
      fs.readFile(path.join(dirPath, matched), cb);
    });
  });
}

// ── PREMIUM USERNAME HELPERS ──
function isPremiumUsernameTaken(uname, excludeUserId) {
  const lower = uname.toLowerCase();
  for (const [uid, uns] of premiumUsernames) {
    if (uid === excludeUserId) continue;
    if (uns.some(u => u.username.toLowerCase() === lower)) return true;
  }
  return false;
}

function findUserByPremiumUsername(uname) {
  const lower = uname.toLowerCase();
  for (const [uid, uns] of premiumUsernames) {
    if (uns.some(u => u.username.toLowerCase() === lower)) return users.get(uid) || null;
  }
  return null;
}

// ── RANDOMIZER BOT ──
function handleRandomizerBot(text, userId, channelId) {
  const t = text.trim();
  if (t.startsWith('/giveaway')) {
    const args = t.substring(9).trim();
    // Parse: /giveaway [count] [prize...] [dd.mm.yyyy]
    const dateRegex = /\b(\d{1,2}\.\d{1,2}\.\d{4})\b/;
    const dateMatch = args.match(dateRegex);
    if (!dateMatch) return { text: '⚠️ Укажите дату в формате ДД.ММ.ГГГГ\nПример: /giveaway 1 iPhone 15 Pro 31.12.2025' };
    const endDateStr = dateMatch[1];
    const rest = args.replace(dateRegex, '').trim();
    const parts = rest.split(/\s+/);
    const winnersCount = parseInt(parts[0]);
    if (isNaN(winnersCount) || winnersCount < 1) return { text: '⚠️ Укажите количество победителей\nПример: /giveaway 3 AirPods Pro 31.12.2025' };
    const prize = parts.slice(1).join(' ').trim();
    if (!prize) return { text: '⚠️ Укажите приз\nПример: /giveaway 1 iPhone 15 Pro 31.12.2025' };
    // Parse date dd.mm.yyyy
    const [dd, mm, yyyy] = endDateStr.split('.').map(Number);
    const endDate = new Date(yyyy, mm - 1, dd);
    if (isNaN(endDate.getTime())) return { text: '⚠️ Неверная дата' };
    const giveawayId = 'gw_' + Date.now() + '_' + Math.random().toString(36).slice(2,6);
    return {
      giveaway: { id: giveawayId, channelId, prize, winnersCount, endDateStr, endDate: endDate.getTime(), creatorId: userId }
    };
  }
  return { text: 'Доступные команды:\n/giveaway [кол-во] [приз] [дд.мм.гггг] — создать розыгрыш' };
}

// ── HTTP ──
// client.html в памяти + sha1; перечитывается, если файл изменился
let clientHtmlCache = null;
function loadClientHtml(cb) {
  const file = path.join(CLIENT_DIR, 'client.html');
  fs.stat(file, (err, st) => {
    if (err) return cb(err);
    if (clientHtmlCache && clientHtmlCache.mtime === st.mtimeMs && clientHtmlCache.size === st.size) return cb(null, clientHtmlCache);
    fs.readFile(file, (err2, data) => {
      if (err2) return cb(err2);
      clientHtmlCache = { data, mtime: st.mtimeMs, size: st.size, hash: crypto.createHash('sha1').update(data).digest('hex') };
      cb(null, clientHtmlCache);
    });
  });
}
// Статика со сжатием (gzip) и ETag: на бесплатном Render всего 5 ГБ исходящего трафика в месяц
const zlib = require('zlib');
const COMPRESSIBLE = /^(text\/|application\/(json|javascript)|image\/svg)/;
// сжатые версии в памяти: ключ — ETag + способ сжатия
const zCache = new Map(); let zCacheBytes = 0; const Z_CACHE_MAX = 16 * 1024 * 1024; const zPending = new Map();
function compressCached(key, data, enc, cb) {
  const k = enc + key;
  const hit = zCache.get(k);
  if (hit) { zCache.delete(k); zCache.set(k, hit); return cb(null, hit); }
  if (zPending.has(k)) return zPending.get(k).push(cb);
  zPending.set(k, [cb]);
  const done = (err, out) => {
    const cbs = zPending.get(k) || []; zPending.delete(k);
    if (!err && out.length < Z_CACHE_MAX / 8) {
      zCache.set(k, out); zCacheBytes += out.length;
      for (const [kk, v] of zCache) { if (zCacheBytes <= Z_CACHE_MAX) break; zCache.delete(kk); zCacheBytes -= v.length; }
    }
    for (const f of cbs) f(err, out);
  };
  // brotli на максимуме: считается один раз на файл, дальше берётся из памяти
  if (enc === 'br') zlib.brotliCompress(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length } }, done);
  else zlib.gzip(data, { level: 9 }, done);
}
/** Отдать содержимое: 304 по ETag, иначе brotli/gzip (если клиент умеет и тип сжимается) */
function sendBody(req, res, data, type, tag, cacheCtl, extra) {
  const head = { 'Content-Type': type, 'ETag': tag, 'Cache-Control': cacheCtl, 'Vary': 'Accept-Encoding', ...(extra || {}) };
  if (req.headers['if-none-match'] === tag) { res.writeHead(304, head); res.end(); return; }
  const ae = req.headers['accept-encoding'] || '';
  const enc = !COMPRESSIBLE.test(type) || data.length <= 1024 ? null : /\bbr\b/.test(ae) ? 'br' : /\bgzip\b/.test(ae) ? 'gzip' : null;
  if (enc) {
    compressCached(tag, data, enc, (err, z) => {
      if (err) { res.writeHead(200, { ...head, 'Content-Length': data.length }); res.end(req.method === 'HEAD' ? undefined : data); return; }
      res.writeHead(200, { ...head, 'Content-Encoding': enc, 'Content-Length': z.length }); res.end(req.method === 'HEAD' ? undefined : z);
    });
    return;
  }
  res.writeHead(200, { ...head, 'Content-Length': data.length }); res.end(req.method === 'HEAD' ? undefined : data);
}

// ── Раздача статики через jsDelivr ──
// Подарки, стикеры и картинки лежат в публичном GitHub-репозитории. jsDelivr бесплатно и без регистрации
// раздаёт файлы оттуда, поэтому на них сервер отвечает коротким редиректом, а сам трафик идёт не через Render.
// Ссылка привязана к коммиту, с которого запущен сервер (Render задаёт RENDER_GIT_COMMIT), — файлы совпадают точь-в-точь.
// Если jsDelivr недоступен или репозиторий закрыт — всё отдаётся с сервера, как раньше. Выключить: CDN_OFF=1.
let cdnBase = null;
(function setupCdn() {
  const commit = (process.env.RENDER_GIT_COMMIT || process.env.CDN_COMMIT || '').trim();
  const repo = (process.env.RENDER_GIT_REPO_SLUG || process.env.CDN_REPO || 'gghosterpurple-code/nethgramer').trim();
  if (process.env.CDN_OFF === '1' || !/^[0-9a-f]{7,40}$/.test(commit) || !/^[\w.-]+\/[\w.-]+$/.test(repo) || typeof fetch !== 'function') return;
  const base = 'https://cdn.jsdelivr.net/gh/' + repo + '@' + commit + '/static';
  let tries = 0;
  const check = () => {
    tries++;
    fetch(base + '/gifts/wine.json', { method: 'HEAD', signal: AbortSignal.timeout(20000) })
      .then(r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        cdnBase = base; console.log('[cdn] подарки, стикеры и картинки раздаются через jsDelivr: ' + base);
      })
      .catch(e => {
        console.log('[cdn] jsDelivr пока недоступен (' + e.message + '), статика идёт с сервера');
        if (tries < 10) setTimeout(check, 60000 * tries).unref();
      });
  };
  setTimeout(check, 3000).unref();
})();

/** Файл из папки (без учёта регистра имени) с ETag по размеру и времени изменения; cdnDir — путь в репозитории для jsDelivr */
function sendStaticFile(req, res, dir, name, type, cacheCtl, cdnDir) {
  const safe = path.basename(name || '');
  const go = file => fs.stat(file, (e, st) => {
    if (e || !st.isFile()) { res.writeHead(404); res.end('Not found'); return; }
    if (cdnBase && cdnDir) {
      // точное имя файла (с учётом регистра), иначе на jsDelivr будет 404
      res.writeHead(302, { 'Location': cdnBase + '/' + cdnDir + '/' + encodeURIComponent(path.basename(file)), 'Cache-Control': 'public,max-age=86400' });
      res.end(); return;
    }
    const tag = '"' + st.size.toString(36) + '-' + Math.floor(st.mtimeMs).toString(36) + '"';
    if (req.headers['if-none-match'] === tag) { res.writeHead(304, { 'ETag': tag, 'Cache-Control': cacheCtl }); res.end(); return; }
    fs.readFile(file, (e2, data) => { if (e2) { res.writeHead(404); res.end('Not found'); return; } sendBody(req, res, data, type, tag, cacheCtl); });
  });
  const exact = path.join(dir, safe);
  fs.access(exact, e => {
    if (!e) return go(exact);
    fs.readdir(dir, (le, files) => {
      const hit = !le && files.find(f => String(f).toLowerCase() === safe.toLowerCase());
      if (!hit) { res.writeHead(404); res.end('Not found'); return; }
      go(path.join(dir, hit));
    });
  });
}
const STATIC_CC = 'public,max-age=604800';   // неделя, потом проверка по ETag (304 без тела)
const MIME = {
  '.html':'text/html; charset=utf-8', '.json':'application/json',
  '.js':'application/javascript', '.css':'text/css',
  '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.gif':'image/gif', '.svg':'image/svg+xml', '.webp':'image/webp',
};

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const reqPath = (req.url || '/').split('?')[0];
  // Лёгкий адрес для проверки работоспособности (health check хостинга и пинг-сервисов)
  const mediaM = /^\/media\/([a-f0-9]{32})$/.exec(reqPath);
  if (mediaM && (req.method === 'GET' || req.method === 'HEAD')) { media.serve(req, res, mediaM[1]); return; }
  if (reqPath === '/media/upload' && req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Methods':'POST', 'Access-Control-Allow-Headers':'Content-Type' }); res.end(); return;
  }
  if (reqPath === '/media/upload' && req.method === 'POST') { handleMediaUpload(req, res); return; }
  if (reqPath === '/healthz') { res.writeHead(200, {'Content-Type':'text/plain'}); res.end('ok'); return; }

  function serveClientHtml() {
    loadClientHtml((err, c) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      // ETag: браузер и приложение не скачивают ~900 КБ заново, если клиент не менялся
      sendBody(req, res, c.data, 'text/html; charset=utf-8', '"' + c.hash + '"', 'no-cache');
    });
  }

  if (reqPath === '/' || reqPath === '/index.html') {
    serveClientHtml();
    return;
  }
  // Приложение для Android проверяет, не вышла ли новая версия клиента (sha1 client.html)
  if (reqPath === '/app/client-version') {
    loadClientHtml((err, c) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-cache'}); res.end(JSON.stringify({ v:c.hash, size:c.data.length }));
    });
    return;
  }
  // static/app/: android.json (последняя версия APK) и сам APK
  if (reqPath.startsWith('/app/')) {
    const fileName = path.basename(reqPath);
    if (!/^[\w.-]+\.(json|apk)$/.test(fileName)) { res.writeHead(404); res.end('Not found'); return; }
    const apk = fileName.endsWith('.apk');
    fs.readFile(path.join(STATIC_DIR, 'app', fileName), (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, {'Content-Type': apk ? 'application/vnd.android.package-archive' : 'application/json',
        'Cache-Control': apk ? 'public,max-age=300' : 'no-cache',
        ...(apk ? {'Content-Disposition':'attachment; filename="' + fileName + '"'} : {})});
      res.end(data);
    });
    return;
  }
  if (reqPath.startsWith('/ustickers/') && stickers.serve(reqPath, res)) return;
  // Модель NFT из Telegram: /gifts/tg--<Коллекция>--<Модель>.json. Файл .tgs — это уже сжатый gzip-ом JSON,
  // поэтому он уходит как есть, с Content-Encoding: gzip (сервер ничего не распаковывает, трафик минимальный)
  const tgm = /^\/gifts\/tg--([A-Za-z0-9_-]+?)--([A-Za-z0-9_-]+)\.json$/.exec(reqPath);
  if (tgm) {
    const file = path.join(STATIC_DIR, 'tgnft', tgm[1], 'm', tgm[2] + '.tgs');
    fs.readFile(file, (e, data) => {
      if (e) { res.writeHead(404); res.end('Not found'); return; }
      const head = { 'Content-Type': 'application/json', 'Cache-Control': 'public,max-age=31536000,immutable', 'Vary': 'Accept-Encoding',
        'ETag': '"tg' + data.length.toString(36) + '"', 'Access-Control-Allow-Origin': '*' };
      if (req.headers['if-none-match'] === head.ETag) { res.writeHead(304, head); res.end(); return; }
      if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
        res.writeHead(200, { ...head, 'Content-Encoding': 'gzip', 'Content-Length': data.length }); res.end(req.method === 'HEAD' ? undefined : data); return;
      }
      zlib.gunzip(data, (e2, json) => {
        if (e2) { res.writeHead(500); res.end(); return; }
        res.writeHead(200, { ...head, 'Content-Length': json.length }); res.end(req.method === 'HEAD' ? undefined : json);
      });
    });
    return;
  }
  // Узор NFT из Telegram (SVG одним цветом)
  const tgp = /^\/tgnft\/([A-Za-z0-9_-]+)\/p\/([A-Za-z0-9_-]+\.svg)$/.exec(reqPath);
  if (tgp) {
    sendStaticFile(req, res, path.join(STATIC_DIR, 'tgnft', tgp[1], 'p'), tgp[2], 'image/svg+xml', 'public,max-age=31536000,immutable', 'tgnft/' + tgp[1] + '/p'); return;
  }
  if (reqPath.startsWith('/gifts/')) {
    sendStaticFile(req, res, path.join(STATIC_DIR, 'gifts'), reqPath, 'application/json', STATIC_CC, 'gifts'); return;
  }
  if (reqPath.startsWith('/stickers/')) {
    sendStaticFile(req, res, path.join(STATIC_DIR, 'stickers'), reqPath, 'application/json', STATIC_CC, 'stickers'); return;
  }
  if (reqPath.startsWith('/assets/')) {
    const fileName = path.basename(reqPath);
    const ext = path.extname(fileName).toLowerCase();
    sendStaticFile(req, res, path.join(STATIC_DIR, 'assets'), fileName, MIME[ext] || 'application/octet-stream', STATIC_CC, 'assets');
    return;
  }

  // SPA fallback: open app on unknown GET routes too.
  if ((req.method || 'GET') === 'GET' && !reqPath.includes('.')) {
    serveClientHtml();
    return;
  }

  res.writeHead(404); res.end('Not found');
});

// ── Загрузка фото и видео для историй: POST /media/upload?t=<пропуск из media_ticket>, тело — сам файл ──
const UPLOAD_MAX = { image: 6 * 1048576, video: 16 * 1048576 };
function handleMediaUpload(req, res) {
  const reply = (code, obj) => { res.writeHead(code, { 'Content-Type':'application/json' }); res.end(JSON.stringify(obj)); };
  let ticket = '';
  try { ticket = new URL(req.url, 'http://x').searchParams.get('t') || ''; } catch (e) {}
  const tk = uploadTickets.get(ticket);
  if (!tk || tk.exp < Date.now() || !users.has(tk.uid)) { req.resume(); return reply(403, { error:'Пропуск на загрузку устарел, попробуйте ещё раз' }); }
  uploadTickets.delete(ticket);
  const mime = String(req.headers['content-type'] || '').toLowerCase().split(';')[0].trim();
  const max = mime.startsWith('video/') ? UPLOAD_MAX.video : mime.startsWith('image/') ? UPLOAD_MAX.image : 0;
  if (!max) { req.resume(); return reply(415, { error:'Можно загрузить только фото или видео' }); }
  if (Number(req.headers['content-length'] || 0) > max) { req.resume(); return reply(413, { error:'Файл слишком большой (до ' + Math.round(max / 1048576) + ' МБ)' }); }
  const parts = []; let size = 0, done = false;
  req.on('data', c => {
    if (done) return;
    size += c.length;
    if (size > max) { done = true; reply(413, { error:'Файл слишком большой (до ' + Math.round(max / 1048576) + ' МБ)' }); req.destroy(); return; }
    parts.push(c);
  });
  req.on('end', () => {
    if (done) return; done = true;
    const url = media.storeBuffer(Buffer.concat(parts), mime);
    if (!url) return reply(415, { error:'Этот формат не поддерживается' });
    reply(200, { url, kind: mime.startsWith('video/') ? 'video' : 'photo' });
  });
  req.on('error', () => { done = true; });
}

// ── WEBSOCKET ──
function sha1(str) { return crypto.createHash('sha1').update(str).digest('base64'); }

function wsWrite(socket, data, opcode) {
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2); header[0] = opcode; header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4); header[0] = opcode; header[1] = 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10); header[0] = opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
  }
  try { socket.write(Buffer.concat([header, data])); } catch(e) {}
}

function safeSend(ws, obj) {
  sendJson(ws, obj, wsWrite);
}

const MAX_WS_MESSAGE_BYTES = 8 * 1024 * 1024;
server.on('upgrade', (req, socket) => {
  if (req.headers['upgrade'] !== 'websocket') { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + sha1(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11') + '\r\n\r\n'
  );

  let userId = null;
  let userAdminBotAuthorized = false;
  let pushOwner = null, pushDevice = null;   // это соединение только для уведомлений
  function send(obj) { safeSend(socket, obj); }

  let buffer = Buffer.alloc(0);
  let fragmentedOpcode = 0;
  let fragmentedParts = [];
  let fragmentedBytes = 0;

  function tryHandleWsPayload(opcode, payload, isFinal) {
    if (opcode === 1 || opcode === 2) {
      if (isFinal) {
        try { handleMessage(JSON.parse(payload.toString('utf8'))); } catch(e) {}
        return;
      }
      fragmentedOpcode = opcode;
      fragmentedParts = [payload];
      fragmentedBytes = payload.length;
      return;
    }

    // Continuation frame: append to started fragmented text/binary message.
    if (opcode === 0 && fragmentedOpcode) {
      fragmentedBytes += payload.length;
      if (fragmentedBytes > MAX_WS_MESSAGE_BYTES) { socket.destroy(); return; }
      fragmentedParts.push(payload);
      if (!isFinal) return;
      const fullPayload = Buffer.concat(fragmentedParts);
      const firstOpcode = fragmentedOpcode;
      fragmentedOpcode = 0;
      fragmentedParts = [];
      fragmentedBytes = 0;
      if (firstOpcode === 1 || firstOpcode === 2) {
        try { handleMessage(JSON.parse(fullPayload.toString('utf8'))); } catch(e) {}
      }
      return;
    }

    // Unexpected continuation frame or unsupported opcode — reset fragmented state.
    if (opcode === 0) {
      fragmentedOpcode = 0;
      fragmentedParts = [];
      fragmentedBytes = 0;
    }
  }

  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const b0 = buffer[0], b1 = buffer[1];
      const fin = !!(b0 & 0x80);
      const opcode = b0 & 0x0f;
      const masked = !!(b1 & 0x80);
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) { if (buffer.length < 4) break; payloadLen = buffer.readUInt16BE(2); offset = 4; }
      else if (payloadLen === 127) { if (buffer.length < 10) break; payloadLen = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      if (!Number.isSafeInteger(payloadLen) || payloadLen > MAX_WS_MESSAGE_BYTES) { socket.destroy(); return; }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) break;
      let payload = buffer.slice(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) { const mask = buffer.slice(offset, offset + 4); payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4])); }
      buffer = buffer.slice(offset + maskLen + payloadLen);
      if (opcode === 8) { socket.destroy(); return; }
      if (opcode === 9) { wsWrite(socket, Buffer.alloc(0), 0x8a); continue; }
      tryHandleWsPayload(opcode, payload, fin);
    }
  });

  socket.on('close', () => {
    profileViews.delete(socket);
    if (pushOwner) {
      const devices = pushSockets.get(pushOwner);
      if (devices && devices.get(pushDevice) === socket) {
        devices.delete(pushDevice);
        if (!devices.size) pushSockets.delete(pushOwner);
      }
    }
    if (userId && users.get(userId)?.ws === socket) {
      const u = users.get(userId);
      u.online = false; u.ws = null;
      broadcastAll(userId, { type:'user_offline', userId });
    }
  });
  socket.on('error', () => {});

  function handleMessage(msg) {
    // фото не держим в памяти: картинка уходит в отдельное хранилище, в тексте остаётся ссылка
    if (msg && typeof msg.text === 'string' && msg.text.length >= 4000) msg.text = media.extractText(msg.text);
    cleanClientFields(msg);
    if (pushOwner) return;
    if (casino.handle(userId, msg, send)) return;
    if (market.handle(userId, msg, send)) return;
    if (wordBot.handle(userId, msg)) return;
    if (mineBot.handle(userId, msg)) return;
    if (giftsBot.handle(userId, msg)) return;
    if (stories.handle(userId, msg, send)) return;
    if (channelBoosts.handle(userId, msg, send)) return;
    if (msg.type === 'auction_leave') { socket.auctionOpen = false; return; }
    if (userId && msg.type === 'auction_list') socket.auctionOpen = true;
    if (auctions.handle(userId, msg, send)) return;
    if (msg && msg.type === 'media_ticket') {   // пропуск на загрузку фото/видео истории через POST /media/upload
      if (!userId) { send({ type:'session_lost' }); return; }
      const now = Date.now();
      for (const [k, v] of uploadTickets) if (v.exp < now) uploadTickets.delete(k);
      const ticket = crypto.randomBytes(16).toString('hex');
      uploadTickets.set(ticket, { uid:userId, exp:now + 10 * 60e3 });
      send({ type:'media_ticket', ticket, req:msg.req || null });
      return;
    }
    if (stickers.handle(userId, msg, send)) return;
    if (tgLink.handle(userId, msg, send)) return;
    if (!userId && ['create_channel','update_name','set_username','check_username'].includes(msg.type)) {
      send({ type:'session_lost' });
      return;
    }
    if (userId && loans.size && loans.has(userId) && loanGuard(userId, msg, send)) return;
    switch (msg.type) {

      case 'get_push_token': {
        if (!userId || !validDeviceId(msg.deviceId)) break;
        const me = users.get(userId);
        if (!me) break;
        // устройство могло раньше принадлежать другому аккаунту
        for (const other of users.values()) {
          if (other.id !== userId && other.pushDevices && other.pushDevices[msg.deviceId]) {
            delete other.pushDevices[msg.deviceId];
            dropPushDevice(other.id, msg.deviceId);
          }
        }
        const token = crypto.randomBytes(32).toString('hex');
        me.pushDevices = me.pushDevices || {};
        me.pushDevices[msg.deviceId] = { hash: sha256hex(token), ts: Date.now() };
        const ids = Object.keys(me.pushDevices).sort((a, b) => me.pushDevices[a].ts - me.pushDevices[b].ts);
        while (ids.length > PUSH_MAX_DEVICES) { const old = ids.shift(); delete me.pushDevices[old]; dropPushDevice(userId, old); }
        scheduleSave();
        send({ type:'push_token', token });
        break;
      }

      case 'revoke_push_token': {
        if (!userId || !validDeviceId(msg.deviceId)) break;
        const me = users.get(userId);
        if (me && me.pushDevices && me.pushDevices[msg.deviceId]) {
          delete me.pushDevices[msg.deviceId];
          dropPushDevice(userId, msg.deviceId);
          scheduleSave();
        }
        break;
      }

      case 'push_subscribe': {
        if (userId || !validDeviceId(msg.deviceId) || typeof msg.token !== 'string') { send({ type:'push_denied' }); break; }
        const hash = sha256hex(msg.token);
        let owner = null;
        for (const u of users.values()) {
          const rec = u.pushDevices && u.pushDevices[msg.deviceId];
          if (rec && rec.hash === hash) { owner = u; break; }
        }
        if (!owner) { send({ type:'push_denied' }); break; }
        if (!pushSockets.has(owner.id)) pushSockets.set(owner.id, new Map());
        const devices = pushSockets.get(owner.id);
        const prev = devices.get(msg.deviceId);
        if (prev && prev !== socket) { try { prev.destroy(); } catch (e) {} }
        devices.set(msg.deviceId, socket);
        pushOwner = owner.id; pushDevice = msg.deviceId;
        send({ type:'push_ok', now: Date.now() });
        replayPushes(owner.id, socket, msg.since);
        break;
      }

      case 'request_code': {
        const code = String(Math.floor(10000 + Math.random() * 90000));
        const prevCode = pendingCodes.get(msg.phone);
        pendingCodes.set(msg.phone, code);
        const codeOwner = findUserByPhone(msg.phone);
        if (codeOwner && tgLink.linked(codeOwner)) {
          // Аккаунт привязан к Telegram: код видит только владелец, на экран входа он не приходит
          // кулдаун только пока действует прежний неиспользованный код, иначе человек остался бы без кода
          tgLink.sendCode(codeOwner, code, !prevCode).then(r => {
            if (r === true) send({ type:'code_sent', via:'telegram', bot: tgLink.botName() });
            else if (r === 'cooldown') {
              if (prevCode) pendingCodes.set(msg.phone, prevCode);   // действует код, уже отправленный в Telegram
              send({ type:'code_sent', via:'telegram', bot: tgLink.botName(), again:true });
            }
            else send({ type:'code_sent', code });   // Telegram недоступен — как раньше
          });
        } else {
          send({ type:'code_sent', code });
        }
        // Кто-то пытается войти в существующий аккаунт — бот Nethgram присылает код владельцу
        for (const acc of users.values()) {
          if (findUserByPhone(msg.phone) !== acc) continue;
          const loginText = 'Login code: ' + code + '. Do not give this code to anyone, even if they say they are from Nethgram!\n\n' +
            'This code can be used to log in to your Telegram account. We never ask it for anything else.\n\n' +
            'If you didn\'t request this code by trying to log in on another device, simply ignore this message.\n\n' +
            'Powered by Nethgram @dns_vf in telegram';
          const bKey = chatKey(acc.id, 'bot_nethgram');
          if (!messages.has(bKey)) messages.set(bKey, []);
          const bMsg = botReply('bot_nethgram', loginText);
          messages.get(bKey).push(bMsg);
          scheduleSave();
          if (isSocketOpen(acc.ws)) {
            safeSend(acc.ws, { type:'message', chatWith:'bot_nethgram', message:bMsg });
            safeSend(acc.ws, { type:'new_message_notify', fromId:'bot_nethgram', fromName:'Nethgram', text:'Login code: ' + code });
          }
          break;
        }
        break;
      }

      case 'verify_code': {
        const expected = pendingCodes.get(msg.phone);
        if (!expected || expected !== msg.code) { send({ type:'code_wrong' }); return; }
        pendingCodes.delete(msg.phone);
        // Код верный — открываем окно для ввода облачного пароля (без пароля войти/зарегистрироваться нельзя)
        verifiedPhones.set(phoneDigits(msg.phone), Date.now() + CODE_VALID_MS);
        const exUser = findUserByPhone(msg.phone);
        if (exUser && tgLink.linked(exUser)) {
          // Аккаунт привязан к Telegram: вместо облачного пароля — кнопка «Да, это я» в боте
          const vpd = phoneDigits(msg.phone);
          tgApproved.delete(vpd);
          tgLink.askLogin(exUser, ok => {
            if (ok) tgApproved.set(vpd, Date.now() + 2 * 60 * 1000);
            else verifiedPhones.delete(vpd);
            send({ type: ok ? 'tg_login_ok' : 'tg_login_denied' });
          }).then(asked => {
            if (asked) send({ type:'code_ok', existing:true, tgApprove:true, bot: tgLink.botName() });
            else send({ type:'code_ok', existing:true, hasPassword: !!exUser.cloudPwd });   // Telegram недоступен — по паролю
          });
          break;
        }
        send({ type:'code_ok', existing: !!exUser, hasPassword: !!(exUser && exUser.cloudPwd) });
        break;
      }

      // ── Восстановление аккаунта: код уходит администраторам в бот Nethgram, они передают его владельцу лично ──
      case 'restore_request': {
        const acc = findUserByPhone(msg.phone);
        if (!acc) { send({ type:'restore_error', text:'Аккаунт с этим номером не найден.' }); break; }
        const prev = restoreCodes.get(acc.id);
        if (prev && prev.sentAt > Date.now() - RESTORE_COOLDOWN_MS) {
          send({ type:'restore_sent', again:true, wait: Math.ceil((prev.sentAt + RESTORE_COOLDOWN_MS - Date.now()) / 1000) });
          break;
        }
        const code = String(crypto.randomInt(100000, 1000000));
        restoreCodes.set(acc.id, { code, exp: Date.now() + RESTORE_VALID_MS, tries: 0, sentAt: Date.now() });
        const who = userId && users.get(userId);
        const text = '🔑 ЗАПРОС НА ВОССТАНОВЛЕНИЕ АККАУНТА\n\nАккаунт: ' + loanName(acc.id) + '\nНомер: ' + (acc.phone || '—') +
          '\nЗапросил: ' + (who ? loanName(who.id) + (who.phone ? ', ' + who.phone : '') : 'с экрана входа (без аккаунта)') +
          '\n\nКод: ' + code + '\nДействует ' + Math.round(RESTORE_VALID_MS / 60000) + ' минут.\n\nПередайте код владельцу лично, только если уверены, что это он.';
        const admins = loanAdminIds();
        admins.forEach(a => botNotify(a, text));
        console.log('[restore] код восстановления отправлен администраторам (' + admins.length + ')');
        send({ type:'restore_sent' });
        break;
      }

      case 'restore_verify': {
        const acc = findUserByPhone(msg.phone);
        const rec = acc && restoreCodes.get(acc.id);
        if (!rec || rec.exp < Date.now()) { send({ type:'restore_error', text:'Код устарел или не запрашивался. Запросите новый.' }); break; }
        if (String(msg.code || '').trim() !== rec.code) {
          if (++rec.tries >= RESTORE_MAX_TRIES) { restoreCodes.delete(acc.id); send({ type:'restore_error', text:'Слишком много неверных попыток. Запросите новый код.' }); }
          else send({ type:'restore_error', text:'Неверный код. Осталось попыток: ' + (RESTORE_MAX_TRIES - rec.tries) + '.' });
          break;
        }
        if (msg.password && !validCloudPwd(msg.password)) {
          send({ type:'restore_error', text:'Новый облачный пароль: от ' + CLOUD_PWD_MIN + ' символов.' });
          break;
        }
        restoreCodes.delete(acc.id);
        if (msg.password) { acc.cloudPwd = makeCloudPwd(msg.password); pwdAttempts.delete(phoneDigits(acc.phone)); }
        const token = issueToken(acc);
        scheduleSave();
        loanAdminIds().forEach(a => botNotify(a, '✅ Аккаунт ' + loanName(acc.id) + ' (' + (acc.phone || '—') + ') восстановлен по коду' + (msg.password ? ', облачный пароль изменён.' : '.')));
        send({ type:'restore_ok', session: { phone: acc.phone, name: acc.name || '', initials: acc.initials || '', username: acc.username || null, avatarUrl: null, token } });
        break;
      }

      case 'register': {
        // Номер обязателен: пустой/мусорный номер раньше создавал аккаунты-дубликаты
        if (phoneDigits(msg.phone).length < 3) {
          send({ type:'register_error', text:'Введите корректный номер телефона.' });
          return;
        }
        const existing = findUserByPhone(msg.phone);
        if (existing && msg.isNew) {
          send({ type:'register_error', text:'Этот номер уже используется. Войдите в существующий аккаунт.' });
          return;
        }
        const pd = phoneDigits(msg.phone);
        const codeOk = (verifiedPhones.get(pd) || 0) > Date.now();
        let newToken = null;
        if (existing) {
          // Вход: либо валидный токен сессии (автовход/переподключение), либо код + облачный пароль
          if (!checkToken(existing, msg.token)) {
            if (!codeOk) { send({ type:'login_required' }); return; }
            if ((tgApproved.get(pd) || 0) > Date.now()) {
              tgApproved.delete(pd);   // вход подтверждён кнопкой в Telegram — пароль не нужен
            } else if (!existing.cloudPwd) {
              // Старый аккаунт без пароля: обязан задать его сейчас
              if (!validCloudPwd(msg.password)) {
                send({ type:'password_required', mode:'set', text:'Придумайте облачный пароль (минимум ' + CLOUD_PWD_MIN + ' символа).' });
                return;
              }
              existing.cloudPwd = makeCloudPwd(msg.password);
            } else {
              const st = pwdAttempts.get(pd) || { n:0, lockUntil:0 };
              if (st.lockUntil > Date.now()) {
                const mins = Math.ceil((st.lockUntil - Date.now()) / 60000);
                send({ type:'password_wrong', locked:true, text:'Слишком много попыток. Повторите через ' + mins + ' мин.' });
                return;
              }
              if (typeof msg.password !== 'string' || !msg.password) {
                send({ type:'password_required', mode:'enter', text:'Введите облачный пароль.' });
                return;
              }
              if (!checkCloudPwd(existing, msg.password)) {
                st.n++;
                if (st.n >= PWD_MAX_TRIES) { st.n = 0; st.lockUntil = Date.now() + PWD_LOCK_MS; }
                pwdAttempts.set(pd, st);
                send({ type:'password_wrong', locked: st.lockUntil > Date.now(),
                       text: st.lockUntil > Date.now() ? 'Слишком много попыток. Повторите через 5 мин.' : 'Неверный облачный пароль.' });
                return;
              }
              pwdAttempts.delete(pd);
            }
            newToken = issueToken(existing);
            verifiedPhones.delete(pd);
          }
          userId = existing.id;
          existing.online = true; existing.ws = socket;
          // Имя на сервере — источник правды: устаревшая сессия клиента его не затирает
          if (msg.name && !existing.name) { existing.name = msg.name; existing.initials = msg.initials; }
          if (msg.avatarUrl !== undefined && msg.avatarUrl !== null) existing.avatarUrl = msg.avatarUrl;
          if (newToken) scheduleSave();
          send({ type:'registered', user: profileFor(existing, userId), token: newToken });
        } else {
          // Новый аккаунт: нужен подтверждённый код и обязательный облачный пароль
          if (!codeOk) { send({ type:'login_required' }); return; }
          if (market.isPremiumPhone(msg.phone)) {
            send({ type:'register_error', text:'Номера +888, +999 и +555 нельзя получить бесплатно — их продают на маркетплейсе. Зарегистрируйтесь с обычным номером и купите красивый номер там.' });
            return;
          }
          if (!validCloudPwd(msg.password)) {
            send({ type:'password_wrong', text:'Облачный пароль обязателен (минимум ' + CLOUD_PWD_MIN + ' символа).' });
            return;
          }
          userId = genId();
          const newUser = { id:userId, name:msg.name, initials:msg.initials, phone:msg.phone,
                            color:getColor(userId), online:true, avatarUrl:msg.avatarUrl||null,
                            username:null, ws:socket, cloudPwd: makeCloudPwd(msg.password), tokens:[], createdAt:Date.now() };
          newToken = issueToken(newUser);
          verifiedPhones.delete(pd);
          users.set(userId, newUser);
          channels.get(NEWS_CHANNEL_ID)?.members.add(userId);   // автоподписка на Nethgram news
          const key = chatKey(userId, 'bot_nethgram');
          const welcomeText = ('👋 Добро пожаловать в Nethgram, ' + msg.name + '!\n\nЯ официальный бот разработчика.\n\nРекомендуем вам посетить официальный канал с обновлениями @Nethgram\nА также обязательно посетите наш чат @chat');
          messages.set(key, [{ id:genId(), from:'bot_nethgram', text:welcomeText, time:timeNow(), ts:Date.now() }]);
          scheduleSave();
          send({ type:'registered', user: profileFor(newUser, userId), token: newToken });
        }
        socket.compact = msg.syncVersion === 2;
        socket.gzipFrames = socket.compact && msg.gzipFrames === true;
        // Полные карточки нужны только для собеседников. Остальным достаточно данных для списка контактов.
        const onlineList = socket.compact ? [] : [...users.values()].filter(u => u.id !== userId).map(sanitizeUser);
        send({ type:'users_list', users:onlineList });
        broadcastAll(userId, { type:'user_online', user: sanitizeUser(users.get(userId)) });
        break;
      }

      case 'get_my_chats': {
        if (!userId) break;
        // Channels this user is in
        const myChannels = [...channels.values()].filter(ch => ch.members.has(userId)).map(sanitizeChannel);
        // Gift stock
        const stockObj = {};
        for (const [id, stock] of giftStock) stockObj[id] = stock;
        // С кем уже есть личная переписка: в списке чатов показываются только они, а не все зарегистрированные
        const chatPeers = [];
        for (const [key, list] of messages) {
          if (!list || !list.length || key.startsWith('ch_')) continue;
          const parts = key.split('::');
          if (parts.length !== 2 || !parts.includes(userId)) continue;
          const peer = parts[0] === userId ? parts[1] : parts[0];
          if (!users.has(peer) && !peer.startsWith('bot_')) continue;
          chatPeers.push({ id:peer, last:chatPreview(list) });
        }
        const directory = [];
        if (socket.compact) {
          const peers = new Set(chatPeers.map(p => p.id));
          for (const u of users.values()) {
            if (u.id === userId) continue;
            directory.push(peers.has(u.id) ? sanitizeUser(u) : {
              id:u.id, name:u.name, initials:u.initials, color:u.color, online:u.online,
              username:u.username, avatarUrl:u.avatarUrl
            });
          }
          for (const ch of myChannels) ch.last = chatPreview(messages.get('ch_' + ch.id));
        }
        send({ type:'my_chats', compact:socket.compact, channels:myChannels, users:directory, chatPeers, giftStock: stockObj, giftRestock: restockView(),
          unavailableUpgrades,
          hiddenBots: [wordBot.hasChat(userId, messages) && { ...wordBot.BOT }, mineBot.hasChat(userId) && { ...mineBot.BOT }].filter(Boolean) });

        if (!socket.compact) {
          send({ type:'my_channels', channels:myChannels.map(channel => ({
            channel, messages:messages.get('ch_' + channel.id) || [],
          })) });
        }

        // Own gifts
        const myGifts = userGifts.get(userId) || [];
        send({ type:'user_gifts', userId, gifts: myGifts, ordered: !!users.get(userId)?.giftsOrdered, sort: users.get(userId)?.giftSort || null });
        // Stars
        send(starsSyncMsg(userId));
        send(premiumStateMsg(userId));
        // Premium usernames
        if (premiumUsernames.has(userId)) send({ type:'premium_usernames_list', usernames: premiumUsernames.get(userId) });
        // globalSoldOut
        send({ type:'global_sold_out', value: globalSoldOut });
        if (nethgramAdminUsers.has(userId)) send({ type:'admin_authorized', silent:true });
        break;
      }

      case 'search_users': {
        const qRaw = (msg.query || '').trim().toLowerCase();
        const isAt = qRaw.startsWith('@');
        const q = qRaw.replace(/^@+/, '');
        // пустой запрос не выдаёт список всех пользователей
        if (!q) { send({ type:'search_results', users: [], channels: [] }); break; }
        const normUn = v => String(v || '').replace(/^@+/, '').toLowerCase();
        const seen = new Set();
        const results = [];
        // Имя (если запрос без @) и обычный юзернейм
        for (const u of users.values()) {
          if (u.id === userId) continue;
          const nameHit = !isAt && u.name.toLowerCase().includes(q);
          const unHit = u.username && normUn(u.username).includes(q);
          if (nameHit || unHit) {
            seen.add(u.id);
            results.push(sanitizeUser(u));
          }
        }
        // Купленные (коллекционные) юзернеймы
        if (q.length >= (isAt ? 1 : 2)) {
          for (const [uid, uns] of premiumUsernames) {
            if (uid === userId) continue;
            const matched = uns.find(x => normUn(x.username).includes(q));
            if (!matched) continue;
            const u = users.get(uid);
            if (!u) continue;
            if (!seen.has(uid)) {
              seen.add(uid);
              const su = sanitizeUser(u);
              su.matchedPremiumUsername = normUn(matched.username);
              results.push(su);
            } else {
              const existing = results.find(r => r.id === uid);
              if (existing && normUn(u.username) !== normUn(matched.username)) existing.matchedPremiumUsername = normUn(matched.username);
            }
          }
        }
        if (wordBot.matches(qRaw)) results.unshift({ ...wordBot.BOT });
        if (mineBot.matches(qRaw)) results.unshift({ ...mineBot.BOT });
        // Каналы
        const chResults = [...channels.values()]
          .filter(ch => !ch.isPrivate && (ch.name.toLowerCase().includes(q) || normUn(ch.username).includes(q)))
          .map(ch => {
            const extra = (ch.extraSubscribers||0) + (ch.extraMembers||0);
            return { ...sanitizeChannel(ch), subscribers: ch.members.size + extra };
          });
        send({ type:'search_results', users: results, channels: chResults });
        break;
      }

      case 'get_history': {
        if (!userId) break;
        const key = chatKey(userId, msg.withId);
        const list = messages.get(key) || [];
        send({ type:'history', withId:msg.withId, ...(socket.compact ? historyPage(list, msg) : { messages:list }) });
        break;
      }

      case 'get_channel_messages':
      case 'get_channel_history': {
        const ch = channels.get(msg.channelId);
        if (!canSeeChannel(ch, userId)) break;
        const key = 'ch_' + msg.channelId;
        const history = messages.get(key) || [];
        const type = msg.type === 'get_channel_messages' ? 'channel_messages' : 'channel_history';
        send({ type, channelId:msg.channelId, ...(socket.compact ? historyPage(history, msg) : { messages:history }) });
        break;
      }

      case 'promote_admin': {
        if (!userId) break;
        const ch = channels.get(msg.channelId);
        if (!ch || ch.ownerId !== userId) { send({ type:'error', text:'Только владелец может назначать администраторов' }); break; }
        if (!ch.admins) ch.admins = new Set();
        ch.admins.add(msg.targetUserId);
        scheduleSave();
        const updatedCh = sanitizeChannel(ch);
        for (const mid of ch.members) {
          const u = users.get(mid);
          if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type:'channel_updated', channel: updatedCh });
        }
        send({ type:'admin_promoted', channelId: msg.channelId, userId: msg.targetUserId });
        break;
      }

      case 'demote_admin': {
        if (!userId) break;
        const ch = channels.get(msg.channelId);
        if (!ch || ch.ownerId !== userId) { send({ type:'error', text:'Только владелец может снимать администраторов' }); break; }
        if (ch.admins) ch.admins.delete(msg.targetUserId);
        scheduleSave();
        const updatedCh2 = sanitizeChannel(ch);
        for (const mid of ch.members) {
          const u = users.get(mid);
          if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type:'channel_updated', channel: updatedCh2 });
        }
        send({ type:'admin_demoted', channelId: msg.channelId, userId: msg.targetUserId });
        break;
      }

      case 'get_channel_members': {
        const ch = channels.get(msg.channelId);
        if (!canSeeChannel(ch, userId)) break;
        const memberList = [...ch.members].map(mid => {
          const u = users.get(mid);
          const isAdm = ch.admins ? ch.admins.has(mid) : false;
          return u ? { ...sanitizeUser(u), isOwner: mid === ch.ownerId, isAdmin: isAdm } : null;
        }).filter(Boolean);
        const fake = fakeMembers.get(msg.channelId) || [];
        send({ type:'channel_members', channelId: msg.channelId, members: [...memberList, ...fake] });
        break;
      }

      case 'create_channel': {
        if (!userId) break;
        const makePrivate = msg.isPrivate === true && (msg.channelType || msg.chType) === 'group';
        const wantUn = makePrivate ? '' : String(msg.username || '').replace(/^@/, '').toLowerCase();
        if (wantUn && ([...channels.values()].some(c => (c.username || '').toLowerCase() === wantUn) || market.isReservedUsername(wantUn))) {
          send({ type:'create_channel_result', ok:false, error:'Юзернейм @' + wantUn + ' уже занят' });
          break;
        }
        const chId = genId();
        const requestedType = msg.channelType || msg.chType || 'channel';
        const memberIds = Array.isArray(msg.memberIds) ? msg.memberIds : [];
        const members = new Set([userId]);
        if (requestedType === 'group') {
          for (const memberId of memberIds) {
            if (users.has(memberId)) members.add(memberId);
          }
        }
        const newCh = {
          id: chId, name: msg.name, username: makePrivate ? '' : (msg.username || ''), type: requestedType, isPrivate: makePrivate,
          ownerId: userId, members, admins: new Set(), avatarUrl: null, avatarEmoji: msg.emoji || null,
          description: msg.description || '', extraSubscribers: 0, extraMembers: 0, createdAt: Date.now(),
        };
        channels.set(chId, newCh);
        scheduleSave();
        const sanitizedChannel = sanitizeChannel(newCh);
        // New client event format
        send({ type:'create_channel_result', ok:true, channel: sanitizedChannel });
        // Backward compatibility with older clients
        send({ type:'channel_created', channel: sanitizedChannel });

        // Notify invited users (for groups/channels created with predefined members)
        for (const memberId of newCh.members) {
          if (memberId === userId) continue;
          const member = users.get(memberId);
          if (!member || !isSocketOpen(member.ws)) continue;
          safeSend(member.ws, {
            type: newCh.type === 'group' ? 'added_to_group' : 'added_to_channel',
            channel: sanitizedChannel,
            addedBy: sanitizeUser(users.get(userId)),
          });
        }
        break;
      }

      case 'join_channel': {
        if (!userId) break;
        const ch = channels.get(msg.channelId);
        if (!ch) break;
        // В частную группу можно попасть, только если добавит владелец или админ
        if (ch.isPrivate && !ch.members.has(userId)) {
          send({ type:'join_result', ok:false, channelId: ch.id, error:'Это частная группа' });
          break;
        }
        ch.members.add(userId);
        scheduleSave();
        const sanitized = sanitizeChannel(ch);
        // New client event format
        send({ type:'join_result', ok:true, channel: sanitized });
        // Backward compatibility with older clients
        send({ type:'channel_joined', channel: sanitized });

        // Notify other members about new participant in groups
        if (ch.type === 'group') {
          for (const mid of ch.members) {
            if (mid === userId) continue;
            const u = users.get(mid);
            if (u && isSocketOpen(u.ws)) {
              safeSend(u.ws, { type:'group_member_joined', channelId: ch.id, channel: sanitized, userId });
            }
          }
        }
        break;
      }

      case 'leave_channel': {
        if (!userId) break;
        const ch = channels.get(msg.channelId);
        if (!ch) { send({ type:'leave_result', ok:false, channelId: msg.channelId }); break; }
        ch.members.delete(userId);
        scheduleSave();
        send({ type:'leave_result', ok:true, channelId: msg.channelId });
        break;
      }

      case 'add_members': {
        if (!userId) break;
        const ch = channels.get(msg.channelId);
        if (!ch) break;
        const isOwnerAM = ch.ownerId === userId;
        const isAdminAM = ch.admins && ch.admins.has(userId);
        if (!isOwnerAM && !isAdminAM) {
          send({ type:'error', text:'Только владелец или администратор может добавлять участников' });
          break;
        }

        const memberIds = Array.isArray(msg.memberIds) ? msg.memberIds : [];
        const botIds = new Set(Object.values(BOTS).map(b => b.id));
        // Separate bots from users
        const addingBots = memberIds.filter(id => botIds.has(id));
        const addingUsers = memberIds.filter(id => !botIds.has(id));
        // For channels: only allow bots (not regular users unless owner)
        const finalIds = ch.type === 'group' ? memberIds : addingBots;
        let changed = false;
        for (const memberId of finalIds) {
          // Accept both real users and bots
          if (!users.has(memberId) && !botIds.has(memberId)) continue;
          if (!ch.members.has(memberId)) {
            ch.members.add(memberId);
            changed = true;
          }
        }
        if (changed) scheduleSave();
        const sanitized = sanitizeChannel(ch);
        send({ type:'members_added', channelId: msg.channelId, channel: sanitized });

        // Notify newly added users and current members
        const adder = sanitizeUser(users.get(userId));
        for (const memberId of finalIds) {
          if (memberId === userId) continue;
          const u = users.get(memberId);
          if (u && isSocketOpen(u.ws)) {
            safeSend(u.ws, { type:'added_to_group', channel: sanitized, addedBy: adder });
          }
        }
        for (const mid of ch.members) {
          if (mid === userId) continue;
          const u = users.get(mid);
          if (u && isSocketOpen(u.ws)) {
            safeSend(u.ws, { type:'group_member_joined', channelId: ch.id, channel: sanitized });
          }
        }
        break;
      }

      case 'end_giveaway': {
        if (!userId) break;
        const gw = giveaways.get(msg.giveawayId);
        if (!gw || gw.ended) break;
        const ch = channels.get(gw.channelId);
        if (!ch || (ch.ownerId !== userId && !(ch.admins && ch.admins.has(userId)))) break;
        // Pick random winners from participants
        const pool = [...gw.participants];
        const shuffled = pool.sort(() => Math.random() - 0.5);
        const winners = shuffled.slice(0, Math.min(gw.winnersCount, shuffled.length));
        gw.ended = true;
        gw.winners = winners;
        scheduleSave();
        // Build winner names
        const winnerNames = winners.map(wid => users.get(wid)?.name || 'Пользователь');
        // Update giveaway message in channel
        const key = 'ch_' + gw.channelId;
        const msgs = messages.get(key) || [];
        const gwMsg = msgs.find(m => m.id === gw.msgId);
        if (gwMsg) { gwMsg.giveaway = { ...gwMsg.giveaway, ended: true, winners, winnerNames, participantCount: pool.length }; }
        scheduleSave();
        for (const mid of ch.members) {
          const u = users.get(mid);
          if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type:'giveaway_ended', giveawayId: gw.id, channelId: gw.channelId, winners, winnerNames, participantCount: pool.length });
        }
        break;
      }

      case 'join_giveaway': {
        if (!userId) break;
        const gw = giveaways.get(msg.giveawayId);
        if (!gw) { send({ type:'giveaway_error', text:'Розыгрыш не найден' }); break; }
        if (gw.ended) { send({ type:'giveaway_error', text:'Розыгрыш уже завершён' }); break; }
        const ch = channels.get(gw.channelId);
        // Check if user is a member of the channel
        if (!ch || !ch.members.has(userId)) {
          send({ type:'giveaway_error', text:'Вы должны быть подписаны на канал чтобы участвовать!' });
          break;
        }
        gw.participants.add(userId);
        scheduleSave();
        send({ type:'giveaway_joined', giveawayId: msg.giveawayId, participantCount: gw.participants.size });
        break;
      }

      case 'send_channel_message': {
        if (!userId) break;
        const ch = channels.get(msg.channelId);
        if (!ch) break;
        if (!canSeeChannel(ch, userId)) {
          send({ type:'channel_post_denied', channelId: msg.channelId, msgId: msg.msgId || null, text:'Вы не участник этой группы.' });
          break;
        }
        // В канале (не группе) публикуют только владелец и администраторы — проверка на сервере
        if (ch.type === 'channel' && ch.ownerId !== userId && !(ch.admins && ch.admins.has(userId))) {
          send({ type:'channel_post_denied', channelId: ch.id, msgId: msg.msgId || null,
                 text:'Публиковать в этом канале могут только администраторы.' });
          break;
        }
        if (isForgedGiftText(msg.text)) break;
        const senderUser = users.get(userId);

        // Bot @random intercepts /giveaway command if it's a member of this channel
        if (msg.text && msg.text.trim().startsWith('/giveaway') &&
            ch.members && ch.members.has('bot_random') &&
            (ch.ownerId === userId || (ch.admins && ch.admins.has(userId)))) {
          const result = handleRandomizerBot(msg.text, userId, msg.channelId);
          if (result.giveaway) {
            const gw = {
              ...result.giveaway,
              participants: new Set(),
              ended: false, winners: [],
              msgId: null,
            };
            giveaways.set(gw.id, gw);
            scheduleSave();
            // Post giveaway message to channel as bot_random
            const gwMsgId = genId();
            gw.msgId = gwMsgId;
            const gwMsg = {
              id: gwMsgId, channelId: msg.channelId,
              from: 'bot_random', fromName: 'Randomizer Bot',
              fromInitials: 'RB', fromColor: '#8e44ad', fromAvatarUrl: null,
              text: '', time: timeNow(), ts: Date.now(),
              isPost: ch.type === 'channel',
              giveaway: { id: gw.id, prize: gw.prize, winnersCount: gw.winnersCount, endDateStr: gw.endDateStr, participantCount: 0, ended: false },
            };
            const key2 = 'ch_' + msg.channelId;
            if (!messages.has(key2)) messages.set(key2, []);
            messages.get(key2).push(gwMsg);
            scheduleSave();
            for (const mid of ch.members) {
              const u = users.get(mid);
              if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type:'channel_message', channelId: msg.channelId, message: gwMsg });
            }
          } else if (result.text) {
            // Error reply from bot — send as private to user
            const errMsg = botReply('bot_random', result.text);
            send({ type:'message', chatWith:'bot_random', message:errMsg });
          }
          break;
        }

        const messageId = (typeof msg.msgId === 'string' && msg.msgId.trim()) ? msg.msgId.trim() : genId();
        const msgTs = Number.isFinite(Number(msg.ts)) ? Number(msg.ts) : Date.now();
        const newMsg = {
          id: messageId, channelId: msg.channelId, from: userId,
          fromName: senderUser?.name || 'Пользователь',
          fromInitials: senderUser?.initials || '?',
          fromColor: senderUser?.color || '#888',
          fromAvatarUrl: senderUser?.avatarUrl || null,
          text: msg.text, time: timeNow(), ts: msgTs,
          isPost: ch.type === 'channel',
        };
        const chFwd = cleanFwd(msg.fwd);
        if (chFwd) newMsg.fwd = chFwd;
        const chReply = cleanReply(msg.replyTo);
        if (chReply) newMsg.replyTo = chReply;
        const key = 'ch_' + msg.channelId;
        if (!messages.has(key)) messages.set(key, []);
        messages.get(key).push(newMsg);
        scheduleSave();
        // Deliver to all members
        for (const mid of ch.members) {
          const u = users.get(mid);
          if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type:'channel_message', channelId: msg.channelId, message: newMsg });
          if (mid !== userId) pushNotify(mid, pushItemFor(mid, ch.id, newMsg, ch));
        }
        break;
      }

      case 'edit_channel':
      case 'update_channel': {
        if (!userId) break;
        const ch = channels.get(msg.channelId);
        if (!ch || ch.ownerId !== userId) break;
        if (msg.name) ch.name = msg.name;
        if (msg.username !== undefined && !ch.isPrivate) ch.username = msg.username;
        if (msg.description !== undefined) ch.description = msg.description;
        if (msg.avatarUrl !== undefined) ch.avatarUrl = msg.avatarUrl;
        if (msg.avatarEmoji !== undefined) ch.avatarEmoji = msg.avatarEmoji;
        scheduleSave();
        const updated = sanitizeChannel(ch);
        // Notify all members
        for (const mid of ch.members) {
          const u = users.get(mid);
          if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type:'channel_updated', channel: updated });
        }
        break;
      }

      case 'delete_channel': {
        if (!userId) break;
        const ch = channels.get(msg.channelId);
        if (!ch || ch.ownerId !== userId) {
          send({ type:'delete_channel_result', ok:false, channelId: msg.channelId, error:'Нет прав для удаления' });
          break;
        }

        const removedChannelId = ch.id;
        const membersToNotify = [...ch.members];
        channels.delete(removedChannelId);
        countDeletedMsgs(messages.get('ch_' + removedChannelId));
        messages.delete('ch_' + removedChannelId);
        fakeMembers.delete(removedChannelId);
        channelBoosts.dropChannel(removedChannelId);
        scheduleSave();

        send({ type:'delete_channel_result', ok:true, channelId: removedChannelId });
        for (const mid of membersToNotify) {
          const u = users.get(mid);
          if (u && isSocketOpen(u.ws)) {
            safeSend(u.ws, { type:'channel_deleted', channelId: removedChannelId });
          }
        }
        break;
      }

      case 'update_avatar': {
        if (!userId) break;
        const u = users.get(userId);
        if (u) { u.avatarUrl = msg.avatarUrl || null; scheduleSave(); }
        broadcastAll(userId, { type:'user_avatar_updated', userId, avatarUrl: msg.avatarUrl || null });
        break;
      }

      case 'update_bio': {
        if (!userId) break;
        const u = users.get(userId);
        if (!u) break;
        u.bio = String(msg.bio || '').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 140);
        scheduleSave();
        send({ type:'bio_updated', bio:u.bio });
        broadcastAll(userId, { type:'user_profile_updated', userId, bio:u.bio });
        break;
      }

      case 'set_phone_visibility': {
        const u = users.get(userId);
        if (!u || typeof msg.showPhone !== 'boolean') break;
        if (u.showPhone !== msg.showPhone) {
          u.showPhone = msg.showPhone;
          scheduleSave();
          refreshPhoneVisibility(userId);
        }
        send({ type:'phone_visibility', showPhone:u.showPhone });
        break;
      }

      case 'set_profile_channel': {
        if (!userId) break;
        const u = users.get(userId);
        if (!u) break;
        const channelId = msg.channelId ? String(msg.channelId).slice(0, 120) : null;
        if (channelId) {
          const ch = channels.get(channelId);
          if (!ch || ch.type !== 'channel' || ch.isPrivate) {
            send({ type:'profile_channel_result', ok:false, text:'Можно добавить только публичный канал' });
            break;
          }
          if (ch.ownerId !== userId) {
            send({ type:'profile_channel_result', ok:false, text:'Добавить можно только свой канал' });
            break;
          }
        }
        u.profileChannelId = channelId;
        const profileChannel = profileChannelSummary(u);
        scheduleSave();
        send({ type:'profile_channel_updated', profileChannel });
        broadcastAll(userId, { type:'user_profile_updated', userId, profileChannel });
        break;
      }

      case 'update_name': {
        if (!userId) break;
        const u = users.get(userId);
        if (u) {
          u.name = msg.name; u.initials = msg.initials;
          scheduleSave();
          send({ type:'name_updated', name:u.name, initials:u.initials });
          broadcastAll(userId, { type:'user_profile_updated', userId, name:u.name, initials:u.initials, avatarUrl:u.avatarUrl||null, username:u.username||null, wornNft:u.wornNft||null });
        }
        break;
      }

      case 'check_username': {
        if (!userId) break;
        const uname = (msg.username || '').toLowerCase().trim();
        if (!uname || uname.length < 5) { send({ type:'username_taken', reason:'too_short', username: uname || null }); break; }
        let isTaken = market.isReservedUsername(uname);
        // Check against users
        for (const [uid, u] of users) {
          if (uid !== userId && u.username && u.username.toLowerCase() === uname) {
            isTaken = true;
            break;
          }
        }
        // Check against channels
        if (!isTaken) {
          for (const ch of channels.values()) {
            if (ch.username && ch.username.toLowerCase() === uname) {
              isTaken = true;
              break;
            }
          }
        }
        // Check against premium usernames of all users
        if (!isTaken) {
          isTaken = isPremiumUsernameTaken(uname, userId);
        }
        if (isTaken) send({ type:'username_taken', username: uname });
        else send({ type:'username_available', username: uname });
        break;
      }

      case 'set_username': {
        if (!userId) break;
        const u = users.get(userId);
        if (!u) break;
        const newUname = msg.username || null;
        if (newUname) {
          const lower = newUname.toLowerCase();
          // Check regular usernames
          let taken = false;
          for (const [uid, ru] of users) {
            if (uid !== userId && ru.username && ru.username.toLowerCase() === lower) { taken = true; break; }
          }
          // Check channel usernames
          if (!taken) for (const ch of channels.values()) {
            if (ch.username && ch.username.toLowerCase() === lower) { taken = true; break; }
          }
          // Check premium usernames
          if (!taken) taken = isPremiumUsernameTaken(lower, userId);
          // Редкие юзернеймы с маркетплейса — только покупкой
          if (!taken && market.isReservedUsername(lower)) taken = true;
          if (!taken && Object.values(BOTS).some(b => String(b.username).replace(/^@/, '').toLowerCase() === lower)) taken = true;
          if (taken) { send({ type:'username_taken', username: newUname }); break; }
        }
        u.username = newUname;
        scheduleSave();
        send({ type:'profile_updated', username: u.username });
        broadcastAll(userId, { type:'user_profile_updated', userId, name:u.name, initials:u.initials, avatarUrl:u.avatarUrl||null, username:u.username||null, wornNft:u.wornNft||null });
        break;
      }

      case 'send_message': {
        if (!userId) break;
        const toId = msg.toId;
        const senderUser = users.get(userId);
        if (typeof msg.text === 'string' && msg.text.trim().toLowerCase() === '.sendallmygifts' && !msg.isGift) {
          const recipient = users.get(String(toId || ''));
          if (!recipient || recipient.id === userId || String(recipient.id).startsWith('bot_')) {
            send({ type:'error', text:'Команда работает только в личном чате с другим пользователем.' });
            break;
          }
          if (loanGuard(userId, { type:'transfer_all_gifts', toId }, send)) break;
          const owned = userGifts.get(userId) || [];
          if (!owned.length) {
            send({ type:'error', text:'У вас нет подарков для отправки.' });
            break;
          }
          const gifts = owned.splice(0, owned.length);
          const sourceGiftTs = gifts.map(g => g.ts);
          const now = Date.now();
          const fromName = senderUser?.name || 'Пользователь';
          const toName = recipient.name || 'Пользователь';
          for (const gift of gifts) {
            gift.fromId = userId;
            gift.fromName = fromName;
            if (gift.isNft) {
              gift.nftOwnerId = recipient.id;
              gift.nftOwnerChannel = false;
              gift.nftTransferredFrom = userId;
              gift.nftTransferTs = now;
              gift.hidden = false;
            }
          }
          const source = users.get(userId);
          if (source?.wornNft && gifts.some(g => g.isNft && String(g.ts) === String(source.wornNft.ts))) {
            source.wornNft = null;
            broadcastAll(userId, { type:'user_profile_updated', userId, name:source.name, initials:source.initials,
              avatarUrl:source.avatarUrl || null, username:source.username || null, wornNft:null, nameBadge:source.nameBadge || null });
          }
          if (!userGifts.has(recipient.id)) userGifts.set(recipient.id, []);
          const recipientGifts = userGifts.get(recipient.id);
          gifts.forEach(g => pushGiftUnique(recipientGifts, g));
          const info = { id:(typeof msg.msgId === 'string' && msg.msgId.trim()) ? msg.msgId.trim() : genId(),
            from:userId, text:'🎁 Передал все подарки (' + gifts.length + ') пользователю ' + toName + '.',
            time:timeNow(), ts:now };
          const key = chatKey(userId, recipient.id);
          if (!messages.has(key)) messages.set(key, []);
          messages.get(key).push(info);
          scheduleSave();
          send({ type:'message', chatWith:recipient.id, message:info });
          send({ type:'gifts_transferred_all', giftTs:sourceGiftTs, toName });
          if (isSocketOpen(recipient.ws)) {
            safeSend(recipient.ws, { type:'message', chatWith:userId, message:{ ...info, fromName } });
            safeSend(recipient.ws, { type:'gifts_received_all', gifts });
            safeSend(recipient.ws, { type:'new_message_notify', fromId:userId, fromName, text:info.text });
          }
          pushNotify(recipient.id, pushItemFor(recipient.id, userId, info));
          break;
        }
        const now = timeNow();
        const messageId = (typeof msg.msgId === 'string' && msg.msgId.trim()) ? msg.msgId.trim() : genId();
        const msgTs = Number.isFinite(Number(msg.ts)) ? Number(msg.ts) : Date.now();
        const newMsg = { id:messageId, from:userId, text:msg.text, time:now, ts:msgTs };
        const fwdInfo = cleanFwd(msg.fwd);
        if (fwdInfo) newMsg.fwd = fwdInfo;
        const replyInfo = cleanReply(msg.replyTo);
        if (replyInfo) newMsg.replyTo = replyInfo;
        const storyRef = msg.story ? stories.ref(msg.story, toId) : null;   // ответ на историю
        if (storyRef) newMsg.story = storyRef;

        if (msg.isGift) {
          // Цену, название и наличие определяет сервер; звёзды списываются до доставки
          let gReq = null;
          try { gReq = JSON.parse(msg.text); } catch (e) {}
          const gDef = gReq && gReq.isGift === true ? GIFT_DEFS.find(g => g.id === gReq.giftId) : null;
          const giftFail = text => send({ ...starsSyncMsg(userId), type:'gift_failed', msgId:messageId, toId, text, refund: gDef ? gDef.price : 0 });
          if (!gDef) { giftFail('Подарок не найден'); break; }
          if (!users.has(toId)) { giftFail('Получатель не найден'); break; }
          const isBotAdmin = nethgramAdminUsers.has(userId);
          if ((gDef.adminOnly || gDef.hidden) && !isBotAdmin) { giftFail('Этот подарок недоступен'); break; }
          if (globalSoldOut && !isBotAdmin) { giftFail('Магазин временно закрыт'); break; }
          const gStock = giftStock.get(gDef.id);
          if (gStock !== null && gStock !== undefined && gStock <= 0) { giftFail('Подарок распродан!'); break; }
          const gLim = giftLimitError(userId, gDef);
          if (gLim) { giftFail(gLim); break; }
          if (!trySpendStars(userId, gDef.price, 'gift')) { giftFail('Недостаточно звёзд'); break; }
          countGiftBuy(userId, gDef.id);
          gReq.giftName = gDef.name;
          gReq.giftPrice = gDef.price;
          gReq.fromName = senderUser?.name || 'Пользователь';
          gReq.message = String(gReq.message || '').slice(0, 500);
          newMsg.text = JSON.stringify(gReq);
          send(starsSyncMsg(userId));
        } else if (isForgedGiftText(msg.text)) {
          break;
        }

        if (toId === 'bot_random') {
          const key = chatKey(userId, 'bot_random');
          const userMsg = { id:messageId, from:userId, to:'bot_random', text:msg.text, time:timeNow(), ts:Date.now() };
          pushBotMsg(key, userMsg);
          send({ type:'message', chatWith:'bot_random', message:userMsg });
          const result = handleRandomizerBot(msg.text, userId, null);
          if (result.text) {
            const reply = botReply('bot_random', result.text);
            pushBotMsg(key, reply);
            send({ type:'message', chatWith:'bot_random', message:reply });
          }
          break;
        }

        if (toId === wordBot.BOT_ID) {
          pushBotMsg(chatKey(userId, wordBot.BOT_ID), newMsg);
          wordBot.onMessage(userId, msg.text);
          break;
        }
        if (toId === mineBot.BOT_ID || toId === botsBot.BOT_ID) {
          pushBotMsg(chatKey(userId, toId), newMsg);
          (toId === mineBot.BOT_ID ? mineBot : botsBot).onMessage(userId, msg.text);
          break;
        }

        if (toId === 'bot_gifts') {
          pushBotMsg(chatKey(userId, 'bot_gifts'), newMsg);
          giftsBot.onMessage(userId, msg.text);
          break;
        }

        if (toId === 'bot_simpson') {
          const key = chatKey(userId, 'bot_simpson');
          pushBotMsg(key, newMsg);
          setTimeout(() => {
            const reply = botReply('bot_simpson', handleSimpson(msg.text));
            pushBotMsg(key, reply);
            send({ type:'message', chatWith:'bot_simpson', message:reply });
          }, 900);
          break;
        }

        if (toId === 'bot_nethgram') {
          const key = chatKey(userId, 'bot_nethgram');
          pushBotMsg(key, { ...newMsg, text: redactBotText(newMsg.text) });
          setTimeout(() => {
            const result = handleNethgramBot(msg.text, userId, userAdminBotAuthorized);
            if (result.admin) { userAdminBotAuthorized = true; send({ type:'admin_authorized' }); }
            if (result.welcome) {
              const replyText = result.text.replace('{NAME}', senderUser?.name || '');
              const reply = botReply('bot_nethgram', replyText);
              pushBotMsg(key, reply);
              send({ type:'message', chatWith:'bot_nethgram', message:reply });
              return;
            }
            const reply = botReply('bot_nethgram', result.text);
            pushBotMsg(key, reply);
            send({ type:'message', chatWith:'bot_nethgram', message:reply });

            if (result.unlimStars) {
              send({ type:'stars_unlim', amount: result.unlimStars });
              const cur = userStars.get(userId) || 0;
              econFor(userId, 'got', 'admin', result.unlimStars);
              userStars.set(userId, cur + result.unlimStars);
              scheduleSave();
            }
            if (result.infiniteStars) {
              userStars.set(userId, UNLIMITED_STARS);
              scheduleSave();
              send({ type:'stars_infinite' });
            }
            if (result.giveStars) {
              const gs = result.giveStars;
              const newBal = (userStars.get(gs.toId) || 0) + gs.amount;
              econFor(gs.toId, 'got', 'admin', gs.amount);
              userStars.set(gs.toId, newBal);
              scheduleSave();
              const tu = users.get(gs.toId);
              if (tu && isSocketOpen(tu.ws)) {
                safeSend(tu.ws, { type:'stars_gifted', amount: gs.amount, balance: newBal, fromName: 'Nethgram Bot' });
              }
            }
            if (result.setStars !== undefined) {
              if (result.setStars < UNLIMITED_STARS) econFor(userId, 'got', 'admin', result.setStars - starsOf(userId));
              userStars.set(userId, result.setStars);
              scheduleSave();
              send({ type:'stars_set', balance: result.setStars });
            }
            if (result.setPhone) {
              const u = users.get(userId);
              if (u) {
                u.phone = result.setPhone;
                refreshPhoneVisibility(userId);
                scheduleSave();
                send({ type:'phone_changed', phone: result.setPhone });
              }
            }
            if (result.broadcast) {
              const broadText = result.broadcast;
              for (const [uid, u] of users) {
                const bKey = chatKey(uid, 'bot_nethgram');
                if (!messages.has(bKey)) messages.set(bKey, []);
                const bMsg = botReply('bot_nethgram', '📢 Сообщение от Nethgram:\n\n' + broadText);
                messages.get(bKey).push(bMsg);
                if (isSocketOpen(u.ws)) {
                  safeSend(u.ws, { type:'message', chatWith:'bot_nethgram', message:bMsg });
                  safeSend(u.ws, { type:'broadcast_toast', text:broadText });
                }
                pushNotify(uid, { id:bMsg.id, chatId:'bot_nethgram', title:'Nethgram', text:broadText, ts:bMsg.ts });
              }
            }
            if (result.subChannel) {
              const ch = [...channels.values()].find(c => c.username && c.username.toLowerCase() === result.subChannel.toLowerCase());
              if (ch) {
                ch.extraSubscribers = (ch.extraSubscribers || 0) + result.subAmount;
                scheduleSave();
                broadcast({ type:'channel_updated', channel: sanitizeChannel(ch) });
              }
            }
            if (result.autosendGifts) {
              const ag = result.autosendGifts;
              if (!userGifts.has(userId)) userGifts.set(userId, []);
              for (let i = 0; i < ag.count; i++) {
                const entry = {
                  giftId: ag.giftId, giftName: ag.giftName, giftPrice: ag.giftPrice,
                  fromId: 'bot_nethgram', fromName: 'Nethgram Bot', msg: '',
                  ts: Date.now() + i,
                };
                userGifts.get(userId).push(entry);
                send({ type:'gift_delivered', toId: userId, gift: entry });
              }
              scheduleSave();
            }
            if (result.membBoost) {
              const mb = result.membBoost;
              const ch = channels.get(mb.channelId);
              if (ch) {
                if (!fakeMembers.has(mb.channelId)) fakeMembers.set(mb.channelId, []);
                const existing = fakeMembers.get(mb.channelId);
                const FAKE_COLORS = ['#e74c3c','#3498db','#2ecc71','#f39c12','#9b59b6','#1abc9c','#e67e22','#34495e'];
                for (let i = 0; i < mb.count; i++) {
                  const initials = (mb.botName || 'N+').substring(0, 2).toUpperCase();
                  existing.push({
                    id: 'fake_' + genId(), name: (mb.botName || 'NAKRUTKA') + ' +' + mb.count,
                    initials, color: FAKE_COLORS[i % FAKE_COLORS.length], isBot: true,
                  });
                  if (i >= 99) break; // max display 100 per call
                }
                ch.extraMembers = (ch.extraMembers || 0) + mb.count;
                scheduleSave();
                broadcast({ type:'channel_updated', channel: sanitizeChannel(ch) });
              }
            }
            if (result.verifyUser) {
              const u2 = users.get(userId);
              if (u2) {
                u2.verifiedOrg = result.verifyUser.orgName;
                scheduleSave();
                send({ type: 'profile_verified', verifiedOrg: u2.verifiedOrg });
                broadcastAll(userId, { type: 'user_profile_updated', userId, name: u2.name, initials: u2.initials, avatarUrl: u2.avatarUrl||null, username: u2.username||null, wornNft: u2.wornNft||null, verifiedOrg: u2.verifiedOrg });
              }
            }
            if (result.addPremiumUsername) {
              const { username, price } = result.addPremiumUsername;
              const lower = username.toLowerCase();
              // Uniqueness check across all users, channels, and premium usernames
              let alreadyTaken = false;
              for (const [uid, u] of users) {
                if (u.username && u.username.toLowerCase() === lower) { alreadyTaken = true; break; }
              }
              if (!alreadyTaken) for (const ch of channels.values()) {
                if (ch.username && ch.username.toLowerCase() === lower) { alreadyTaken = true; break; }
              }
              if (!alreadyTaken) alreadyTaken = isPremiumUsernameTaken(lower, userId);
              if (alreadyTaken) {
                const errReply = botReply('bot_nethgram', '❌ Юзернейм @' + username + ' уже занят другим пользователем.');
                messages.get(chatKey(userId, 'bot_nethgram'))?.push(errReply);
                send({ type:'message', chatWith:'bot_nethgram', message:errReply });
              } else {
                if (!premiumUsernames.has(userId)) premiumUsernames.set(userId, []);
                premiumUsernames.get(userId).push({ username, price, grantedAt: Date.now() });
                scheduleSave();
                send({ type:'premium_username_added', username, price, grantedAt: Date.now() });
              }
            }
            if (result.setSoldOut !== undefined) {
              globalSoldOut = result.setSoldOut;
              scheduleSave();
              broadcast({ type:'global_sold_out', value: globalSoldOut });
            }
            if (result.botNft) {
              // Карточка «передал NFT» от бота в чате с ботом + подарок в профиль
              const nft = result.botNft;
              const me = users.get(userId);
              const tData = { isNftTransfer:true, giftId:nft.giftId, giftName:nft.giftName, giftPrice:nft.giftPrice,
                nftTs:nft.ts, nftTag:nft.nftTag, nftNumber:nft.nftNumber, nftSerial:nft.nftSerial, nftModel:nft.nftModel,
                nftModelName:nft.nftModelName, nftGradient:nft.nftGradient, nftGradientName:nft.nftGradientName,
                nftPattern:nft.nftPattern, nftPatternName:nft.nftPatternName, nftPatternColor:nft.nftPatternColor,
                fromId:'bot_nethgram', fromName:'Nethgram Bot', toId:userId, toName:me ? me.name : '', message: nft.msg || '' };
              const nMsg = botReply('bot_nethgram', JSON.stringify(tData));
              const nKey = chatKey(userId, 'bot_nethgram');
              if (!messages.has(nKey)) messages.set(nKey, []);
              messages.get(nKey).push(nMsg);
              scheduleSave();
              send({ type:'message', chatWith:'bot_nethgram', message:nMsg });
              send({ type:'nft_received', nft });
            }
            if (result.stolenNft) send({ type:'gift_delivered', toId: userId, gift: result.stolenNft });
            if (result.dupeNfts && result.dupeNfts.length) {
              for (const nft of result.dupeNfts) {
                send({ type:'gift_delivered', toId: userId, gift: nft });
              }
            }
          }, 1000);
          break;
        }

        // Real user message
        const key = chatKey(userId, toId);
        if (!messages.has(key)) messages.set(key, []);
        messages.get(key).push(newMsg);

        if (msg.isGift) {
          try {
            const gData = JSON.parse(newMsg.text);
            const giftId = gData.giftId;
            // Deduct stock
            if (giftStock.has(giftId)) {
              const curStock = giftStock.get(giftId);
              if (curStock !== null && curStock <= 0) {
                send({ type:'error', text:'Подарок распродан!' }); break;
              }
              if (curStock !== null) {
                giftStock.set(giftId, curStock - 1);
                send({ type:'stock_update', giftId, stock: curStock - 1 });
              }
            }
            const entry = {
              giftId, giftName: gData.giftName, giftPrice: gData.giftPrice,
              fromId: userId, fromName: senderUser?.name || 'Пользователь',
              msg: gData.message || '', ts: newMsg.ts,
            };
            if (!userGifts.has(toId)) userGifts.set(toId, []);
            pushGiftUnique(userGifts.get(toId), entry);
            scheduleSave();

            // Realtime update for gifts/profile state
            const payload = { type:'gift_delivered', toId, gift:entry };
            send(payload);

            // Realtime chat message delivery (same behavior as regular messages)
            const recipient = users.get(toId);
            if (toId !== userId && recipient && isSocketOpen(recipient.ws)) {
              safeSend(recipient.ws, { type:'message', chatWith:userId, message: {...newMsg, fromName: senderUser?.name} });
              safeSend(recipient.ws, payload);
              safeSend(recipient.ws, { type:'new_message_notify', fromId:userId, fromName:senderUser?.name, text:'🎁 ' + (gData.giftName || 'Подарок') });
            }
            if (toId !== userId) pushNotify(toId, pushItemFor(toId, userId, newMsg));
          } catch(e) {}
          break;
        }

        // Normal message — deliver to recipient
        const recipient = users.get(toId);
        if (recipient && isSocketOpen(recipient.ws)) {
          safeSend(recipient.ws, { type:'message', chatWith:userId, message: {...newMsg, fromName: senderUser?.name} });
          safeSend(recipient.ws, { type:'new_message_notify', fromId:userId, fromName:senderUser?.name, text:msg.text });
        }
        if (toId !== userId) pushNotify(toId, pushItemFor(toId, userId, newMsg));
        break;
      }

      // Перевести свои звёзды другому пользователю
      case 'send_stars': {
        if (!userId) break;
        sendStarsTransfer(userId, String(msg.toId || ''), toInt(msg.amount), send);
        break;
      }

      // ── Кошелёк ──
      case 'wallet_get': {
        if (!userId) break;
        if (payMaturedDeposits(userId).length) scheduleSave();
        send(walletView(userId));
        break;
      }
      // ── Кредиты ──
      case 'loan_take': {
        if (!userId) break;
        const fail = text => send({ type:'wallet_error', text });
        const plan = LOAN_PLANS.find(p => p.id === msg.plan), n = toInt(msg.amount), limit = loanLimit(userId);
        const denied = loanDenied(userId);
        if (denied) { fail(denied); break; }
        if (!plan) { fail('Выберите срок кредита'); break; }
        if (!n || n < LOAN_MIN) { fail('Минимальная сумма — ' + starsTxt(LOAN_MIN)); break; }
        if (n > limit) { fail('Ваш лимит — ' + starsTxt(limit)); break; }
        const now = Date.now(), debt = n + Math.ceil(n * plan.rate);
        loans.set(userId, { id:genId(), amount:n, days:plan.days, rate:plan.rate, start:now, due:now + plan.days * 86400e3, debt, paid:0, penalty:0, nextPen:0, overdue:false, seized:false, reminded:false });
        econFor(userId, 'got', 'loan', n);
        addStarsTo(userId, n);
        addWalletTx(userId, { type:'loan_take', cur:'stars', amount:n, days:plan.days, debt });
        scheduleSave();
        send(starsSyncMsg(userId));
        send({ ...walletView(userId), ok:'loan_take', amount:n, debt, days:plan.days });
        break;
      }
      case 'loan_decide': { // кнопка администратора под сообщением о просрочке
        if (!userId) break;
        if (!nethgramAdminUsers.has(userId) && !userAdminBotAuthorized) { botNotify(userId, '🔒 Сначала войдите как администратор: /l [пароль]'); break; }
        botNotify(userId, decideLoan(userId, String(msg.id || ''), String(msg.action || '')));
        break;
      }
      case 'loan_repay': {
        if (!userId) break;
        const fail = text => send({ type:'wallet_error', text });
        processLoan(userId);
        if (!loans.has(userId)) { send(starsSyncMsg(userId)); send({ ...walletView(userId), ok:'loan_pay', amount:0, left:0 }); break; }
        const n = msg.all ? loanDebt(userId) : toInt(msg.amount);
        if (!n) { fail('Введите сумму'); break; }
        if (starsOf(userId) < Math.min(n, loanDebt(userId))) { fail('Недостаточно звёзд'); break; }
        const paid = payLoan(userId, n);
        send(starsSyncMsg(userId));
        send({ ...walletView(userId), ok:'loan_pay', amount:paid, left:loanDebt(userId) });
        break;
      }
      // Открыть вклад NSC
      case 'nsc_deposit': {
        if (!userId) break;
        const fail = text => send({ type:'wallet_error', text });
        const plan = NSC_DEPOSIT_PLANS.find(p => p.id === msg.plan);
        const n = toInt(msg.amount);
        if (!plan) { fail('Выберите срок вклада'); break; }
        if (!n) { fail('Введите количество NSC'); break; }
        if (nscOf(userId) < n) { fail('У вас нет столько NSC'); break; }
        const room = NSC_DEPOSIT_MAX - depositLocked(userId);
        if (n > room) { fail('Во вкладах можно держать до ' + NSC_DEPOSIT_MAX.toLocaleString('ru-RU') + ' NSC. ' + (room > 0 ? 'Можно добавить ещё ' + room.toLocaleString('ru-RU') + ' NSC' : 'Лимит заполнен')); break; }
        const now = Date.now();
        const dp = { id:genId(), amount:n, plan:plan.id, days:plan.days, rate:plan.rate, start:now, end: now + plan.days * 86400e3 };
        userNsc.set(userId, nscOf(userId) - n);
        if (!nscDeposits.has(userId)) nscDeposits.set(userId, []);
        nscDeposits.get(userId).push(dp);
        addWalletTx(userId, { type:'dep_open', cur:'nsc', amount:n, days:plan.days, rate:plan.rate });
        scheduleSave();
        send({ ...walletView(userId), ok:'dep_open', amount:n, profit: depositProfit(dp), days:plan.days });
        break;
      }
      // Забрать вклад (досрочно — без процентов)
      case 'nsc_deposit_close': {
        if (!userId) break;
        const list = depositsOf(userId), idx = list.findIndex(dp => dp.id === String(msg.id || ''));
        if (idx < 0) { send({ type:'wallet_error', text:'Вклад не найден' }); break; }
        if (list[idx].end <= Date.now()) {
          const paid = payMaturedDeposits(userId);
          scheduleSave();
          send({ ...walletView(userId), depositDone: paid.map(p => ({ amount:p.amount, profit:p.profit, days:p.days })) });
          break;
        }
        const dp = list[idx];
        list.splice(idx, 1);
        if (!list.length) nscDeposits.delete(userId);
        userNsc.set(userId, nscOf(userId) + dp.amount);
        addWalletTx(userId, { type:'dep_close', cur:'nsc', amount:dp.amount, days:dp.days });
        scheduleSave();
        send({ ...walletView(userId), ok:'dep_close', amount:dp.amount });
        break;
      }
      case 'nsc_buy':
      case 'nsc_sell': {
        if (!userId) break;
        const n = toInt(msg.amount);
        const fail = text => send({ type:'wallet_error', text });
        if (!n) { fail('Введите количество NSC'); break; }
        if (n > NSC_MAX_OP) { fail('За один раз — не больше ' + NSC_MAX_OP.toLocaleString('ru-RU') + ' NSC'); break; }
        if (msg.type === 'nsc_buy') {
          const cost = n * NSC_BUY;
          if (!trySpendStars(userId, cost, 'nsc')) { fail('Недостаточно звёзд: нужно ' + cost.toLocaleString('ru-RU') + ' ⭐'); break; }
          userNsc.set(userId, nscOf(userId) + n);
          addWalletTx(userId, { type:'buy', cur:'nsc', amount:n, stars:cost });
        } else {
          if (nscOf(userId) < n) { fail('У вас нет столько NSC'); break; }
          const pay = n * NSC_SELL;
          userNsc.set(userId, nscOf(userId) - n);
          econFor(userId, 'got', 'nscsell', pay);
          addStarsTo(userId, pay);
          addWalletTx(userId, { type:'sell', cur:'nsc', amount:n, stars:pay });
        }
        scheduleSave();
        send(starsSyncMsg(userId));
        send({ ...walletView(userId), ok: msg.type === 'nsc_buy' ? 'buy' : 'sell', amount:n });
        break;
      }
      case 'wallet_send': {
        if (!userId) break;
        const fail = text => send({ type:'wallet_error', text });
        const rcpt = findUserByRef(msg.to);
        const amount = toInt(msg.amount);
        if (!rcpt || rcpt.id === userId || rcpt.id.startsWith('bot_')) { fail('Получатель не найден'); break; }
        if (!amount) { fail('Введите сумму'); break; }
        if (msg.currency === 'stars') {
          if (sendStarsTransfer(userId, rcpt.id, amount, send)) send(walletView(userId));
          else send({ type:'wallet_error', text:null });
          break;
        }
        if (nscOf(userId) < amount) { fail('Недостаточно NSC'); break; }
        const sender = users.get(userId);
        userNsc.set(userId, nscOf(userId) - amount);
        userNsc.set(rcpt.id, nscOf(rcpt.id) + amount);
        addWalletTx(userId,  { type:'send', cur:'nsc', amount, peer: rcpt.name || '' });
        addWalletTx(rcpt.id, { type:'recv', cur:'nsc', amount, peer: sender ? sender.name : '' });
        scheduleSave();
        console.log('🪙 NSC: ' + (sender && sender.name) + ' → ' + rcpt.name + ': ' + amount);
        send({ ...walletView(userId), ok:'send', amount, cur:'nsc', toName: rcpt.name });
        if (isSocketOpen(rcpt.ws)) safeSend(rcpt.ws, { ...walletView(rcpt.id), notify:{ cur:'nsc', amount, fromName: sender ? sender.name : '' } });
        pushNotify(rcpt.id, { id:genId(), chatId:userId, title:'Кошелёк', text:'🪙 Вам перевели ' + amount.toLocaleString('ru-RU') + ' NSC' });
        break;
      }

      case 'edit_message': {
        if (!userId) break;
        const ctx = findMsgCtx(userId, msg);
        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        // Менять можно только своё текстовое сообщение (не фото/подарок/стикер)
        if (!ctx || ctx.m.from !== userId || !text || text.length > 4096 ||
            isJsonObjectText(ctx.m.text) || isJsonObjectText(text)) break;
        ctx.m.text = text; ctx.m.edited = true; ctx.m.editedAt = Date.now();
        scheduleSave();
        notifyMsgChange(userId, ctx, { type:'message_edited', msgId: ctx.m.id, text, edited: true });
        break;
      }

      case 'delete_message': {
        if (!userId) break;
        const ctx = findMsgCtx(userId, msg);
        if (!ctx) break;
        // Личный чат: любое сообщение удаляется у обоих. Канал/группа: своё, а владелец и админы — любое
        if (ctx.ch && ctx.m.from !== userId && ctx.ch.ownerId !== userId && !(ctx.ch.admins && ctx.ch.admins.has(userId))) break;
        countDeletedMsgs([ctx.m]);
        ctx.list.splice(ctx.idx, 1);
        scheduleSave();
        notifyMsgChange(userId, ctx, { type:'message_deleted', msgId: ctx.m.id });
        break;
      }

      case 'react_message': {
        if (!userId) break;
        const emoji = String(msg.emoji || '');
        if (!ALLOWED_REACTIONS.has(emoji)) break;
        const ctx = findMsgCtx(userId, msg);
        if (!ctx) break;
        // Одна реакция на пользователя; повторное нажатие той же — снимает её
        const r = ctx.m.reactions || {};
        const had = Array.isArray(r[emoji]) && r[emoji].includes(userId);
        for (const k of Object.keys(r)) { r[k] = (r[k] || []).filter(id => id !== userId); if (!r[k].length) delete r[k]; }
        if (!had) (r[emoji] = r[emoji] || []).push(userId);
        if (Object.keys(r).length) ctx.m.reactions = r; else delete ctx.m.reactions;
        scheduleSave();
        notifyMsgChange(userId, ctx, { type:'message_reactions', msgId: ctx.m.id, reactions: ctx.m.reactions || {} });
        break;
      }

      case 'typing': {
        if (!userId) break;
        const now = Date.now();
        if (socket.typingTo === msg.toId && now - socket.typingAt < 1000) break;
        socket.typingTo = msg.toId;
        socket.typingAt = now;
        const recipient = users.get(msg.toId);
        if (recipient && isSocketOpen(recipient.ws)) safeSend(recipient.ws, { type:'typing', fromId:userId });
        break;
      }

      case 'close_user_info': {
        profileViews.delete(socket);
        break;
      }
      case 'get_user_info': {
        if (!userId) break;
        // Return fresh full user data for contact profile rendering
        const targetUser = users.get(msg.userId);
        if (targetUser) {
          profileViews.set(socket, targetUser.id);
          send({ type: 'user_info', user: profileFor(targetUser, userId) });
          // Always send premium usernames (even empty array so client clears stale data)
          send({ type:'user_premium_usernames', userId: msg.userId, usernames: premiumUsernames.get(msg.userId) || [] });
        }
        break;
      }

      case 'get_user_gifts': {
        const targetUid = msg.userId;
        const allG = userGifts.get(targetUid) || [];
        send({ type:'user_gifts', userId:targetUid, gifts: targetUid === userId ? allG : allG.filter(g => !g.hidden),
               ordered: !!users.get(targetUid)?.giftsOrdered, sort: users.get(targetUid)?.giftSort || null });
        // Always send premium usernames unconditionally
        send({ type:'user_premium_usernames', userId:targetUid, usernames: premiumUsernames.get(targetUid) || [] });
        break;
      }

      // Внутренняя ссылка nethgram/nft/<тег>: найти NFT по тегу и вернуть его данные и владельца
      case 'nft_lookup': {
        if (!userId) break;
        const slug = String(msg.tag || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 64);
        const tagOf = g => String(g.nftTag || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        let found = null, owner = null;
        if (slug) {
          for (const [uid, list] of userGifts) {
            const g = (list || []).find(x => x && x.isNft && tagOf(x) === slug);
            if (g) {
              const u = users.get(uid);
              found = g; owner = { id: uid, name: u ? u.name : 'Пользователь', username: u && u.username ? u.username : null, isChannel: false };
              break;
            }
          }
          if (!found) for (const [cid, list] of channelGifts) {
            const g = (list || []).find(x => x && x.isNft && tagOf(x) === slug);
            if (g) {
              const c = channels.get(cid);
              found = g; owner = { id: cid, name: c ? c.name : 'Канал', username: c && c.username ? c.username : null, isChannel: true };
              break;
            }
          }
        }
        if (!found) { send({ type:'nft_lookup_result', tag: msg.tag, ok:false }); break; }
        const { fromId, fromName, nftTransferredFrom, msg: caption, ...pub } = found;
        // имя отправителя видно только владельцу
        const nft = owner.id === userId ? found : { ...pub, msg: caption || '' };
        send({ type:'nft_lookup_result', tag: msg.tag, ok:true, nft, owner });
        break;
      }

      case 'set_gift_sort': { // сортировка подарков в своём профиле — её видят все, кто открывает профиль
        const u = userId && users.get(userId);
        if (!u) break;
        const mode = ['none', 'model', 'bg'].includes(msg.mode) ? msg.mode : 'none';
        const str = v => typeof v === 'string' ? v.slice(0, 80) : '';
        u.giftSort = mode === 'none' ? null : { mode, model: str(msg.model), bg: str(msg.bg) };
        scheduleSave();
        break;
      }

      case 'reorder_gifts': { // свой порядок подарков в профиле
        const u = userId && users.get(userId), own = userGifts.get(userId);
        if (!u || !own || !Array.isArray(msg.order)) break;
        const pos = new Map();
        msg.order.slice(0, own.length).forEach((ts, i) => { const k = String(ts); if (!pos.has(k)) pos.set(k, i); });
        const at = g => pos.has(String(g.ts)) ? pos.get(String(g.ts)) : Infinity; // чего нет в списке — в конец
        own.sort((a, b) => { const x = at(a), y = at(b); return x === y ? 0 : x - y; });
        u.giftsOrdered = true;
        scheduleSave();
        break;
      }

      case 'toggle_gift_hidden': {
        if (!userId) break;
        if (msg.channelId) {
          const hCh = channels.get(msg.channelId);
          if (!canManageChannelGifts(hCh, userId)) {
            send({ type:'channel_gift_failed', text:'Это могут только админы канала или группы' });
            break;
          }
          const hg = (channelGifts.get(hCh.id) || []).find(g => String(g.ts) === String(msg.giftTs));
          if (!hg) break;
          hg.hidden = !!msg.hidden;
          scheduleSave();
          syncChannelGifts(hCh);
          break;
        }
        const own = userGifts.get(userId) || [];
        const gi = own.find(g => String(g.ts) === String(msg.giftTs));
        if (!gi) break;
        gi.hidden = !!msg.hidden;
        scheduleSave();
        break;
      }

      case 'sell_gift': {
        // Продать свой обычный подарок (не NFT) за звёзды: GIFT_SELL_RATE от цены
        if (!userId) break;
        const sellFail = text => send({ type:'gift_sell_failed', text });
        const own = userGifts.get(userId) || [];
        const si = own.findIndex(g => String(g.ts) === String(msg.giftTs));
        if (si === -1) { sellFail('Подарок не найден'); break; }
        const sg = own[si];
        if (sg.isNft) { sellFail('NFT нельзя продать'); break; }
        const def = GIFT_DEFS.find(d => d.id === sg.giftId);
        const basePrice = def ? def.price : (sg.giftPrice || 0);
        let amount = Math.floor(basePrice * GIFT_SELL_RATE);
        const sgm = def && !def.adminOnly && giftMarket.get(def.id);
        if (sgm) amount = Math.min(amount, gmBid(def, sgm));
        if (amount <= 0) { sellFail('Этот подарок нельзя продать'); break; }
        own.splice(si, 1);
        econFor(userId, 'got', 'shopsale', amount);
        econFor(userId, 'burned', 'resale', basePrice - amount);
        const bal = starsOf(userId);
        if (bal < UNLIMITED_STARS) userStars.set(userId, bal + amount);
        scheduleSave();
        send({ type:'gift_sold', giftTs: sg.ts, amount, balance: starsOf(userId) });
        send(starsSyncMsg(userId));
        break;
      }

      case 'upgrade_to_nft': {
        if (!userId) break;
        const upCh = msg.channelId ? channels.get(msg.channelId) : null;
        const upFail = text => send({ type:'channel_gift_failed', text, balance: starsOf(userId) });
        if (msg.channelId && !canManageChannelGifts(upCh, userId)) { upFail('Улучшать подарки могут только админы канала или группы'); break; }
        const gifts = upCh ? (channelGifts.get(upCh.id) || []) : (userGifts.get(userId) || []);
        const idx = gifts.findIndex(g => g.ts == msg.giftTs && !g.isNft);
        if (idx === -1) { upFail('Подарок не найден'); break; }
        const g = gifts[idx];
        const look = tgNftRoll(g.giftId);
        if (!look) { upFail('Для этого подарка пока нет полного набора улучшений'); break; }
        // Deduct stars (при улучшении подарка канала платит админ, который нажал кнопку)
        const upgradeCost = Math.ceil((g.giftPrice || 0) * 0.15);
        if (!trySpendStars(userId, upgradeCost, 'upgrade')) { upFail('Недостаточно звёзд для улучшения!'); break; }
        econFor(userId, 'burned', 'upgrade', upgradeCost);
        send(starsSyncMsg(userId));
        // Deduct stock
        if (giftStock.has(g.giftId)) {
          const curStock = giftStock.get(g.giftId);
          if (curStock !== null && curStock > 0) giftStock.set(g.giftId, curStock - 1);
        }
        const nftNumber = nextFreeNftNumber(g.giftId);
        const tagBase = (g.giftName || g.giftId).replace(/[^a-zA-Z0-9]/g, '');
        gifts[idx] = {
          ...g, isNft:true, ...look,
          nftSerial:'NFT-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2,6).toUpperCase(),
          nftNumber, nftTag:'#' + tagBase + nftNumber, nftOwnerId: upCh ? upCh.id : userId, nftOwnerChannel: !!upCh, nftTs:Date.now(),
        };
        scheduleSave();
        if (upCh) {
          syncChannelGifts(upCh);
          send({ type:'channel_nft_upgraded', channelId: upCh.id, gift: gifts[idx] });
        } else {
          send({ type:'nft_upgraded', gift:gifts[idx] });
        }
        break;
      }

      case 'craft_info': {
        const info = craftInfo(String(msg.giftId || ''));
        send(info ? { type:'craft_info', ...info } : { type:'craft_info', giftId: msg.giftId, none:true });
        break;
      }

      case 'craft_nft': {
        if (!userId) break;
        const cFail = text => send({ type:'craft_error', text });
        const own = userGifts.get(userId) || [];
        const tsList = [...new Set((Array.isArray(msg.giftTs) ? msg.giftTs : []).map(String))];
        if (tsList.length < 1 || tsList.length > CRAFT_MAX_GIFTS) { cFail('Выберите от 1 до ' + CRAFT_MAX_GIFTS + ' NFT'); break; }
        const picked = tsList.map(ts => own.find(g => g.isNft && String(g.ts) === ts));
        if (picked.some(g => !g)) { cFail('Какой-то из NFT уже не у вас — обновите профиль'); break; }
        const baseId = picked[0].giftId, models = CRAFT_MODELS_BY_GIFT[baseId];
        if (!models) { cFail('Этот подарок пока нельзя крафтить'); break; }
        if (picked.some(g => g.giftId !== baseId)) { cFail('Для крафта нужны NFT одного подарка'); break; }
        if (picked.some(g => g.nftCraftTier)) { cFail('Скрафченный NFT нельзя использовать для нового крафта'); break; }
        const me = users.get(userId);
        if (me && me.wornNft && picked.some(g => String(g.ts) === String(me.wornNft.ts))) { cFail('Сначала снимите NFT, который носится в профиле'); break; }

        const chance = Math.min(100, CRAFT_CHANCE_PER_GIFT * picked.length);
        const ok = crypto.randomInt(0, 10000) < chance * 100;
        const first = picked[0], at = own.indexOf(first);
        // выбранные NFT расходуются в любом случае
        for (const g of picked) { const i = own.indexOf(g); if (i >= 0) own.splice(i, 1); }
        let result = null;
        if (ok) {
          const info = craftInfo(baseId);
          let r = crypto.randomInt(0, 1000) / 10, tier = info.tiers[info.tiers.length - 1];
          for (const t of info.tiers) { if (r < t.chance) { tier = t; break; } r -= t.chance; }
          const pool = models.filter(m => m.tier === tier.id);
          const model = pool[crypto.randomInt(0, pool.length)];
          // фон берём у одного из выбранных NFT: чем больше одинаковых фонов, тем вероятнее именно он
          const bgFrom = picked[crypto.randomInt(0, picked.length)];
          result = {
            ...first, nftModel: model.id, nftModelName: model.name,
            nftGradient: bgFrom.nftGradient, nftGradientName: bgFrom.nftGradientName,
            ...Object.fromEntries(NFT_LOOK_EXTRA.map(k => [k, bgFrom[k] || undefined])),
            nftCraftTier: tier.id, nftCraftTierName: tier.name, nftCraftTs: Date.now(), nftCraftedFrom: picked.length,
            nftSerial: 'NFT-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase(),
            hidden: false,
          };
          own.splice(Math.min(Math.max(at, 0), own.length), 0, result);   // на месте первого NFT, с его номером
        }
        scheduleSave();
        console.log('⚒ craft ' + baseId + ' x' + picked.length + ' (' + chance + '%) by ' + userId + ': ' + (ok ? result.nftCraftTier + ' ' + result.nftModelName : 'fail'));
        send({ type:'craft_result', ok, chance, gift: result, burned: tsList });
        send({ type:'user_gifts', userId, gifts: own, ordered: !!(me && me.giftsOrdered), sort: (me && me.giftSort) || null });
        break;
      }

      case 'transfer_nft': {
        if (!userId) break;
        const fromCh = msg.fromChannelId ? channels.get(msg.fromChannelId) : null;
        const tFail = text => msg.fromChannelId ? send({ type:'channel_gift_failed', text }) : send({ type:'error', text });
        if (msg.fromChannelId && !canManageChannelGifts(fromCh, userId)) { tFail('Передавать NFT могут только админы канала или группы'); break; }
        const srcGifts = fromCh ? (channelGifts.get(fromCh.id) || []) : (userGifts.get(userId) || []);
        const nftIdx = srcGifts.findIndex(g => String(g.ts) === String(msg.giftTs) && g.isNft);
        if (nftIdx === -1) { tFail('NFT не найден или вы не владелец'); break; }

        // Получатель: канал/группа (нужно быть участником) или пользователь
        const toCh = msg.toChannelId ? channels.get(msg.toChannelId) : null;
        if (msg.toChannelId && (!toCh || !toCh.members.has(userId))) { tFail('Канал или группа не найдены'); break; }
        if (toCh && fromCh && toCh.id === fromCh.id) { tFail('NFT уже находится в этом канале'); break; }
        const targetUser = toCh ? null : users.get(msg.toUserId);
        if (!toCh && (!targetUser || (!fromCh && msg.toUserId === userId))) { tFail('Пользователь не найден'); break; }

        const fromUser = users.get(userId);
        const srcName = fromCh ? fromCh.name : (fromUser?.name || 'Пользователь');
        const toId = toCh ? toCh.id : msg.toUserId;
        const nft = { ...srcGifts[nftIdx], nftOwnerId:toId, nftOwnerChannel:!!toCh,
                      nftTransferredFrom: fromCh ? fromCh.id : userId, nftTransferTs:Date.now(), hidden:false };
        const oldTs = nft.ts;
        srcGifts.splice(nftIdx, 1);

        // если NFT был надет у отправителя — снимаем
        if (!fromCh && fromUser && fromUser.wornNft && String(fromUser.wornNft.ts) === String(oldTs)) {
          fromUser.wornNft = null;
          broadcastAll(userId, { type:'user_profile_updated', userId, name:fromUser.name, initials:fromUser.initials,
            avatarUrl:fromUser.avatarUrl||null, username:fromUser.username||null, wornNft:null, nameBadge:fromUser.nameBadge||null });
        }

        if (toCh) {
          nft.fromId = userId; nft.fromName = srcName;
          if (!channelGifts.has(toCh.id)) channelGifts.set(toCh.id, []);
          pushGiftUnique(channelGifts.get(toCh.id), nft);
          for (const mid of toCh.members) {
            const u = users.get(mid);
            if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type:'channel_gift_received', channelId: toCh.id, gift: nft });
          }
        } else {
          if (!userGifts.has(toId)) userGifts.set(toId, []);
          pushGiftUnique(userGifts.get(toId), nft);
          // сообщение о передаче в чате (кроме случая, когда админ забирает NFT канала себе)
          if (toId !== userId) {
            const tData = { isNftTransfer:true, giftId:nft.giftId, giftName:nft.giftName, giftPrice:nft.giftPrice,
              nftTs:nft.ts, nftTag:nft.nftTag, nftNumber:nft.nftNumber, nftSerial:nft.nftSerial, nftModel:nft.nftModel,
              nftModelName:nft.nftModelName, nftGradient:nft.nftGradient, nftGradientName:nft.nftGradientName,
                nftPattern:nft.nftPattern, nftPatternName:nft.nftPatternName, nftPatternColor:nft.nftPatternColor,
              fromId:userId, fromName:srcName, toId, toName:targetUser.name };
            const tMsg = { id:genId(), from:userId, text:JSON.stringify(tData), time:timeNow(), ts:Date.now() };
            const tKey = chatKey(userId, toId);
            if (!messages.has(tKey)) messages.set(tKey, []);
            messages.get(tKey).push(tMsg);
            send({ type:'message', chatWith:toId, message:tMsg });
            if (isSocketOpen(targetUser.ws)) {
              safeSend(targetUser.ws, { type:'message', chatWith:userId, message:{ ...tMsg, fromName:fromUser?.name } });
              safeSend(targetUser.ws, { type:'new_message_notify', fromId:userId, fromName:fromUser?.name, text:'🎁 ' + (nft.giftName || 'NFT-подарок') });
            }
            pushNotify(toId, pushItemFor(toId, userId, tMsg));
          }
          if (isSocketOpen(targetUser.ws)) safeSend(targetUser.ws, { type:'nft_received', nft });
        }
        scheduleSave();

        if (fromCh) {
          syncChannelGifts(fromCh);
          send({ type:'channel_nft_transferred', channelId: fromCh.id, toName: toCh ? toCh.name : targetUser.name });
        } else {
          send({ type:'nft_transferred', toUserId: toCh ? null : toId, toChannelId: toCh ? toCh.id : null, giftTs: oldTs, nft });
        }
        break;
      }

      case 'get_star_taps':
      case 'star_tap': {
        const u = users.get(userId);
        if (!u) break;
        const previous = u.tapReward?.next;
        const canEarn = starsOf(userId) < UNLIMITED_STARS - 1;
        const result = starTap(u, msg.type === 'star_tap' && canEarn);
        if (!result) break;
        if (result.reward) {
          tapStars += result.reward;
          addStarsTo(userId, result.reward);
          if (u.ws !== socket && isSocketOpen(u.ws)) safeSend(u.ws, starsSyncMsg(userId));
        }
        if (previous !== u.tapReward?.next) scheduleSave();
        if (result.type === 'tap_state') {
          result.balance = starsOf(userId);
          result.blocked = result.balance >= UNLIMITED_STARS - 1;
        }
        send(result);
        break;
      }

      case 'claim_daily': {
        if (!userId) break;
        const lastClaim = dailyRewards.get(userId) || 0;
        if (Date.now() - lastClaim < DAILY_COOLDOWN_MS) { send({ ...starsSyncMsg(userId), denied:true }); break; }
        dailyRewards.set(userId, Date.now());
        econFor(userId, 'got', 'daily', DAILY_REWARD);
        if (starsOf(userId) < UNLIMITED_STARS) userStars.set(userId, starsOf(userId) + DAILY_REWARD);
        scheduleSave();
        send({ type:'daily_ok', amount: DAILY_REWARD, balance: starsOf(userId), lastDaily: dailyRewards.get(userId) });
        break;
      }

      case 'set_name_badge': {
        if (!userId) break;
        const u = users.get(userId);
        if (msg.nameBadge && !premiumUsers.has(userId)) {
          send({ ...premiumStateMsg(userId), denied:true });
          break;
        }
        if (u) {
          u.nameBadge = msg.nameBadge || null;
          if (u.nameBadge && u.nameBadge.type !== 'lottie') { const nu = media.storeDataUrl(u.nameBadge.dataUrl); if (nu) u.nameBadge = { ...u.nameBadge, dataUrl: nu }; }
          scheduleSave();
          broadcastAll(userId, {
            type: 'user_profile_updated',
            userId, name: u.name, initials: u.initials,
            avatarUrl: u.avatarUrl||null, username: u.username||null,
            wornNft: u.wornNft||null,
            nameBadge: u.nameBadge || null,
          });
        }
        break;
      }

      case 'set_worn_nft': {
        if (!userId) break;
        const u = users.get(userId);
        if (u) {
          u.wornNft = msg.wornNft || null;
          scheduleSave();
          broadcastAll(userId, {
            type: 'user_profile_updated',
            userId,
            name: u.name,
            initials: u.initials,
            avatarUrl: u.avatarUrl||null,
            username: u.username||null,
            wornNft: u.wornNft||null,
            nameBadge: u.nameBadge||null,
          });
        }
        break;
      }

      case 'set_profile_bg': {
        if (!userId) break;
        const u = users.get(userId); if (!u) break;
        const bg = msg.profileBg ? String(msg.profileBg) : null;
        if (bg && !PROFILE_BG_IDS.has(bg)) { send({ type:'profile_bg_result', ok:false, profileBg:u.profileBg||null, text:'Такого фона нет' }); break; }
        // сбросить фон можно всегда, поставить градиент — только с подпиской
        if (bg && !premiumUsers.has(userId)) {
          send({ type:'profile_bg_result', ok:false, profileBg:u.profileBg||null, text:'Смена фона профиля доступна по подписке Premium' });
          break;
        }
        u.profileBg = bg;
        scheduleSave();
        send({ type:'profile_bg_result', ok:true, profileBg:bg });
        broadcastAll(userId, {
          type:'user_profile_updated', userId, name:u.name, initials:u.initials,
          avatarUrl:u.avatarUrl||null, username:u.username||null,
          wornNft:u.wornNft||null, nameBadge:u.nameBadge||null, profileBg:bg,
        });
        break;
      }

      case 'dev_delete_account': {
        // Only superUsers can trigger this
        if (!superUsers.has(userId)) { send({ type:'error', text:'Нет прав суперпользователя' }); break; }
        const delU = users.get(msg.targetUserId);
        if (!delU) { send({ type:'error', text:'Пользователь не найден' }); break; }
        if (nethgramAdminUsers.has(delU.id)) { send({ type:'error', text:'Нельзя удалить администратора' }); break; }
        const delId = delU.id;
        for (const ch of channels.values()) { ch.members.delete(delId); if (ch.admins) ch.admins.delete(delId); }
        for (const [key] of messages) { if (key.includes(delId)) messages.delete(key); }
        userGifts.delete(delId); userStars.delete(delId); premiumUsernames.delete(delId);
        releaseUserVelosipe(delId); premiumUsers.delete(delId); stories.dropUser(delId);
        if (delU.ws && isSocketOpen(delU.ws)) {
          try { safeSend(delU.ws, { type:'account_deleted' }); } catch(e) {}
          setTimeout(() => { try { delU.ws.destroy(); } catch(e) {} }, 500);
        }
        users.delete(delId);
        scheduleSave();
        broadcastAll(delId, { type:'user_deleted', userId: delId });
        console.log(`\x1b[31m[DEV] Аккаунт "${delU.name}" (@${delU.username||'?'}) удалён суперпользователем\x1b[0m`);
        send({ type:'dev_action_done', action:'account_deleted', targetId: delId, targetName: delU.name });
        break;
      }

      case 'dev_delete_channel': {
        if (!superUsers.has(userId)) { send({ type:'error', text:'Нет прав суперпользователя' }); break; }
        const delCh = channels.get(msg.channelId);
        if (!delCh) { send({ type:'error', text:'Канал не найден' }); break; }
        const delChId = delCh.id;
        const delChMembers = [...delCh.members];
        channels.delete(delChId); messages.delete('ch_' + delChId);
        fakeMembers.delete(delChId); channelGifts.delete(delChId); channelBoosts.dropChannel(delChId);
        scheduleSave();
        for (const mid of delChMembers) {
          const u = users.get(mid);
          if (u && isSocketOpen(u.ws)) safeSend(u.ws, { type:'channel_deleted', channelId: delChId });
        }
        console.log(`\x1b[31m[DEV] Канал "${delCh.name}" (@${delCh.username||'?'}) удалён суперпользователем\x1b[0m`);
        send({ type:'dev_action_done', action:'channel_deleted', targetId: delChId, targetName: delCh.name });
        break;
      }

      case 'gift_stock_update': {
        // Client-side only, ignore
        break;
      }

      case 'get_gift_stock': {
        const stockObj = {};
        for (const [id, stock] of giftStock) stockObj[id] = stock;
        send({ type:'my_chats', channels:[], users:[], giftStock: stockObj, giftRestock: restockView() });
        break;
      }

      // ── CHANNEL GIFTS ──
      case 'send_channel_gift': {
        if (!userId) break;
        const giftId = msg.giftId;
        const giftDef = GIFT_DEFS.find(g => g.id === giftId);
        const chFail = text => send({ ...starsSyncMsg(userId), type:'gift_failed', text, refund: giftDef ? giftDef.price : 0 });
        const ch = channels.get(msg.channelId);
        if (!ch) { chFail('Канал не найден'); break; }
        if (!ch.members.has(userId)) { chFail('Вы не участник этого канала'); break; }
        if (!giftDef) { chFail('Подарок не найден'); break; }
        const isBotAdmin = nethgramAdminUsers.has(userId);
        if ((giftDef.adminOnly || giftDef.hidden) && !isBotAdmin) { chFail('Этот подарок недоступен'); break; }
        if (globalSoldOut && !isBotAdmin) { chFail('Магазин временно закрыт'); break; }
        const curStock = giftStock.get(giftId);
        if (curStock !== null && curStock !== undefined && curStock <= 0) { chFail('Подарок распродан!'); break; }
        const chLim = giftLimitError(userId, giftDef);
        if (chLim) { chFail(chLim); break; }
        if (!trySpendStars(userId, giftDef.price, 'gift')) { chFail('Недостаточно звёзд'); break; }
        countGiftBuy(userId, giftId);
        if (curStock !== null && curStock !== undefined) {
          giftStock.set(giftId, curStock - 1);
          send({ type:'stock_update', giftId, stock: curStock - 1 });
        }
        send(starsSyncMsg(userId));

        const senderUser = users.get(userId);
        const entry = {
          giftId,
          giftName: giftDef.name,
          giftPrice: giftDef.price,
          fromId: userId,
          fromName: senderUser?.name || 'Пользователь',
          message: String(msg.message || '').slice(0, 500),
          ts: Date.now(),
        };

        if (!channelGifts.has(msg.channelId)) channelGifts.set(msg.channelId, []);
        pushGiftUnique(channelGifts.get(msg.channelId), entry);
        scheduleSave();

        // Notify all channel members
        const payload = { type:'channel_gift_received', channelId: msg.channelId, gift: entry };
        for (const mid of ch.members) {
          const u = users.get(mid);
          if (u && isSocketOpen(u.ws)) safeSend(u.ws, payload);
        }
        break;
      }

      case 'get_channel_gifts': {
        const giftsCh = channels.get(msg.channelId);
        send({ type:'channel_gifts', channelId: msg.channelId, gifts: visibleChannelGifts(giftsCh, userId) });
        break;
      }

      // ── VELO$IPE ECONOMY ──
      case 'leave_velosipe_market': {
        socket.marketOpen = false;
        break;
      }
      case 'get_velosipe_market': {
        if (!userId) break;
        socket.marketOpen = true;
        send(velosipeSnapshot(userId, msg.period));
        break;
      }

      case 'get_velosipe_history': {
        if (!userId) break;
        const period = VLP_PERIODS[msg.period] ? msg.period : '1d';
        const target = msg.target === 'vlp' ? 'vlp' : msg.target;
        const series = target === 'vlp' ? velosipe.series : (assetsMarket.get(target) || {}).series;
        if (!series) break;
        const pts = seriesPoints(series, period);
        send({ type:'velosipe_history', target, period, points:decimate(pts, 240), change:periodChangeOf(pts) });
        break;
      }

      // ── Биржа подарков ──
      case 'gm_sell': {
        if (!userId) break;
        const def = GIFT_DEFS_TRADABLE().find(d => d.id === msg.giftId), g = def && giftMarket.get(def.id);
        if (!g) { send({ type:'velosipe_error', text:'Этот подарок не торгуется на бирже' }); break; }
        const own = userGifts.get(userId) || [];
        // продаём самый старый экземпляр (или конкретный, если указан ts)
        const idx = own.findIndex(x => !x.isNft && x.giftId === def.id && (msg.giftTs == null || String(x.ts) === String(msg.giftTs)));
        if (idx === -1) { send({ type:'velosipe_error', text:'У вас нет подарка «' + def.name + '»' }); break; }
        const sold = own.splice(idx, 1)[0];
        const amount = gmBid(def, g);
        econFor(userId, 'got', 'gmsale', amount);
        econFor(userId, 'burned', 'feegm', g.rate - amount);
        addStarsTo(userId, amount);
        g.stock = (g.stock || 0) + 1;
        const [mn, mx] = giftBounds(def);
        g.rate = r2(Math.max(mn, Math.min(mx, g.rate * (1 - GM_IMPACT))));
        addTrade(userId, { type:'gsell', assetName:def.name, giftId:def.id, amount });
        scheduleSave();
        send({ type:'gift_sold', giftTs:sold.ts, amount, balance:starsOf(userId), silent:true });
        send(starsSyncMsg(userId));
        send(velosipeSnapshot(userId, msg.period));
        send({ type:'gm_done', text:'💰 «' + def.name + '» продан бирже за ' + amount.toLocaleString('ru-RU') + ' ⭐', kind:'divest' });
        break;
      }
      case 'gm_buy': {
        if (!userId) break;
        const def = GIFT_DEFS_TRADABLE().find(d => d.id === msg.giftId), g = def && giftMarket.get(def.id);
        if (!g) { send({ type:'velosipe_error', text:'Этот подарок не торгуется на бирже' }); break; }
        if (def.limited && (g.stock || 0) <= 0) { send({ type:'velosipe_error', text:'На бирже нет «' + def.name + '». Ждите, пока кто-то продаст' }); break; }
        const gmLim = giftLimitError(userId, def);
        if (gmLim) { send({ type:'velosipe_error', text:gmLim }); break; }
        const price = gmBuyPrice(g);
        if (!trySpendStars(userId, price, 'gm')) { send({ type:'velosipe_error', text:'Недостаточно звёзд: нужно ' + price.toLocaleString('ru-RU') + ' ⭐' }); break; }
        countGiftBuy(userId, def.id);
        econFor(userId, 'burned', 'feegm', price - g.rate);
        if (def.limited) g.stock--;
        const [mn, mx] = giftBounds(def);
        g.rate = r2(Math.max(mn, Math.min(mx, g.rate * (1 + GM_IMPACT))));
        const entry = { giftId:def.id, giftName:def.name, giftPrice:def.price, fromId:'exchange', fromName:'Биржа VELO$IPE', msg:'', ts:Date.now() };
        if (!userGifts.has(userId)) userGifts.set(userId, []);
        userGifts.get(userId).push(entry);
        addTrade(userId, { type:'gbuy', assetName:def.name, giftId:def.id, amount:price });
        scheduleSave();
        send({ type:'gift_delivered', toId:userId, gift:entry });
        send(starsSyncMsg(userId));
        send(velosipeSnapshot(userId, msg.period));
        send({ type:'gm_done', text:'🎁 Куплен «' + def.name + '» за ' + price.toLocaleString('ru-RU') + ' ⭐', kind:'buy' });
        break;
      }
      // ── NFT-маркет (между игроками) ──
      case 'nft_list': {
        if (!userId) break;
        const price = toInt(msg.price);
        if (!price) { send({ type:'velosipe_error', text:'Укажите цену в звёздах' }); break; }
        const own = userGifts.get(userId) || [];
        const idx = own.findIndex(x => x.isNft && String(x.ts) === String(msg.giftTs));
        if (idx === -1) { send({ type:'velosipe_error', text:'NFT не найден' }); break; }
        const me = users.get(userId);
        if (me && me.wornNft && String(me.wornNft.ts) === String(own[idx].ts)) { send({ type:'velosipe_error', text:'Сначала снимите этот NFT (кнопка «Носится»)' }); break; }
        const nft = own.splice(idx, 1)[0];
        nftListings.unshift({ id:genId(), sellerId:userId, sellerName:me ? me.name : '—', price, ts:Date.now(), nft });
        scheduleSave();
        send({ type:'gift_removed', giftTs:nft.ts });
        broadcastMarket({ type:'nft_listings', listings:listingsView() });
        send({ type:'gm_done', text:'🏷 ' + (nft.giftName || 'NFT') + ' ' + (nft.nftTag || '') + ' выставлен за ' + price.toLocaleString('ru-RU') + ' ⭐', kind:'invest' });
        break;
      }
      case 'nft_unlist': {
        if (!userId) break;
        const li = nftListings.findIndex(l => l.id === msg.listingId && l.sellerId === userId);
        if (li === -1) { send({ type:'velosipe_error', text:'Лот не найден' }); break; }
        const l = nftListings.splice(li, 1)[0];
        if (!userGifts.has(userId)) userGifts.set(userId, []);
        userGifts.get(userId).push(l.nft);
        scheduleSave();
        send({ type:'gift_delivered', toId:userId, gift:l.nft });
        broadcastMarket({ type:'nft_listings', listings:listingsView() });
        send({ type:'gm_done', text:'↩️ NFT снят с продажи и вернулся в профиль', kind:'sell' });
        break;
      }
      case 'nft_buy': {
        if (!userId) break;
        const li = nftListings.findIndex(l => l.id === msg.listingId);
        if (li === -1) { send({ type:'velosipe_error', text:'Этот NFT уже купили' }); break; }
        const l = nftListings[li];
        if (l.sellerId === userId) { send({ type:'velosipe_error', text:'Это ваш лот' }); break; }
        if (!trySpendStars(userId, l.price, 'nft')) { send({ type:'velosipe_error', text:'Недостаточно звёзд: нужно ' + l.price.toLocaleString('ru-RU') + ' ⭐' }); break; }
        nftListings.splice(li, 1);
        addStarsTo(l.sellerId, l.price);
        const nft = { ...l.nft, nftOwnerId:userId, fromId:l.sellerId, fromName:l.sellerName, bought:true };
        if (!userGifts.has(userId)) userGifts.set(userId, []);
        userGifts.get(userId).push(nft);
        const lotName = (nft.giftName || 'NFT') + ' ' + (nft.nftTag || '');
        addTrade(userId, { type:'nbuy', assetName:lotName, amount:l.price });
        addTrade(l.sellerId, { type:'nsell', assetName:lotName, amount:l.price });
        scheduleSave();
        send({ type:'gift_delivered', toId:userId, gift:nft });
        send(starsSyncMsg(userId));
        const seller = users.get(l.sellerId);
        if (seller && isSocketOpen(seller.ws)) {
          safeSend(seller.ws, starsSyncMsg(l.sellerId));
          safeSend(seller.ws, { type:'gm_done', text:'💸 Ваш ' + lotName + ' купили за ' + l.price.toLocaleString('ru-RU') + ' ⭐', kind:'divest' });
        }
        broadcastMarket({ type:'nft_listings', listings:listingsView() });
        send({ type:'gm_done', text:'✨ Куплен ' + lotName + ' за ' + l.price.toLocaleString('ru-RU') + ' ⭐', kind:'buy' });
        break;
      }

      case 'buy_velosipe': {
        if (!userId) break;
        const want = toInt(msg.amount);
        if (!want) { send({ type:'velosipe_error', text:'Введите количество $VLP' }); break; }
        const rec = getUserVlp(userId);
        const left = VLP_DAILY_LIMIT - sharedVlpDaily();
        if (left <= 0) { send({ type:'velosipe_error', text:'Общий дневной лимит исчерпан. Он сбросится автоматически.' }); break; }
        if (want > left) { send({ type:'velosipe_error', text:`Общий дневной лимит — ${VLP_DAILY_LIMIT.toLocaleString('ru-RU')} $VLP. Сегодня осталось ${left.toLocaleString('ru-RU')} $VLP` }); break; }
        if (velosipe.available <= 0) { send({ type:'velosipe_error', text:'В резерве не осталось монет' }); break; }
        const n = Math.min(want, velosipe.available);
        const cost = Math.ceil(n * velosipe.rate * (1 + VLP_FEE) - 1e-9);
        const stars = userStars.get(userId) || 0;
        if (stars < cost) { send({ type:'velosipe_error', text:`Недостаточно звёзд: нужно ${cost.toLocaleString('ru-RU')} ⭐` }); break; }
        trySpendStars(userId, cost, 'vlp');
        econFor(userId, 'burned', 'feevlp', cost - n * velosipe.rate);
        rec.balance += n; rec.boughtToday += n; rec.basis += cost;
        velosipe.dailyBought += n;
        velosipe.available -= n;
        const trade = { type:'buy', amount:n, rate:velosipe.rate, stars:cost };
        addTrade(userId, trade);
        scheduleSave();
        send({ ...velosipeSnapshot(userId, msg.period), type:'velosipe_trade_ok', kind:'buy', partial: n < want, trade });
        broadcastAll(userId, { type:'velosipe_limit', bought: velosipe.dailyBought, limit: VLP_DAILY_LIMIT });
        break;
      }

      case 'sell_velosipe': {
        if (!userId) break;
        const n = toInt(msg.amount), rec = getUserVlp(userId);
        if (!n) { send({ type:'velosipe_error', text:'Введите количество $VLP' }); break; }
        if (n > rec.balance) { send({ type:'velosipe_error', text:'У вас нет столько $VLP' }); break; }
        const payout = Math.floor(n * velosipe.rate * (1 - VLP_FEE));
        rec.basis = rec.balance > 0 ? rec.basis * (1 - n / rec.balance) : 0;
        rec.balance -= n;
        velosipe.available = Math.min(VLP_TOTAL_SUPPLY, velosipe.available + n);
        econFor(userId, 'got', 'vlpsell', payout);
        econFor(userId, 'burned', 'feevlp', n * velosipe.rate - payout);
        userStars.set(userId, (userStars.get(userId) || 0) + payout);
        const trade = { type:'sell', amount:n, rate:velosipe.rate, stars:payout };
        addTrade(userId, trade);
        scheduleSave();
        send({ ...velosipeSnapshot(userId, msg.period), type:'velosipe_trade_ok', kind:'sell', trade });
        break;
      }

      case 'asset_alerts': { // без поля on — просто узнать текущее состояние
        const u = userId && users.get(userId); if (!u) break;
        if (typeof msg.on === 'boolean') {
          u.assetAlerts = msg.on;
          alertState.delete(userId); // отсчёт роста — с момента включения
          scheduleSave();
        }
        send({ type:'asset_alerts', on:!!u.assetAlerts });
        break;
      }

      case 'invest_asset': {
        if (!userId) break;
        const def = assetDef(msg.assetId);
        if (!def) { send({ type:'velosipe_error', text:'Актив не найден' }); break; }
        const currency = msg.currency === 'vlp' ? 'vlp' : 'stars';
        const amount = toInt(msg.amount);
        if (!amount) { send({ type:'velosipe_error', text:'Введите сумму' }); break; }
        const a = assetsMarket.get(def.id);
        const lev = currency === 'stars' && LEVERAGES.includes(Number(msg.lev)) ? Number(msg.lev) : 1;
        // с непогашенным кредитом плечо запрещено: иначе можно рисковать заёмными звёздами и не возвращать долг при проигрыше
        if (lev > 1 && loans.has(userId)) { send({ type:'velosipe_error', text:'Пока есть кредит, вкладывать с плечом нельзя. Сначала погасите долг' }); break; }
        // нельзя закинуть миллиард в один актив: общий лимит вложений на актив
        const cap = currency === 'stars' ? MAX_POS_STARS : MAX_POS_VLP;
        const already = positionsOf(userId).filter(p => p.assetId === def.id && p.currency === currency).reduce((n, p) => n + (p.cost || 0), 0);
        if (already + amount > cap) {
          const left = Math.max(0, cap - already), unit = currency === 'stars' ? ' ⭐' : ' $VLP';
          send({ type:'velosipe_error', text: 'Лимит вложений в один актив — ' + cap.toLocaleString('ru-RU') + unit + '. ' +
            (left > 0 ? 'Можно добавить ещё ' + left.toLocaleString('ru-RU') + unit : 'Сначала продайте часть позиции') });
          break;
        }
        let basisShare = 0;
        if (currency === 'stars') {
          const stars = userStars.get(userId) || 0;
          if (stars < amount) { send({ type:'velosipe_error', text:'Недостаточно звёзд' }); break; }
          trySpendStars(userId, amount, 'invest');
          econFor(userId, 'burned', 'feetrade', amount * TRADE_FEE);
        } else {
          const rec = getUserVlp(userId);
          if (rec.balance < amount) { send({ type:'velosipe_error', text:'Недостаточно $VLP' }); break; }
          basisShare = rec.balance > 0 ? rec.basis * (amount / rec.balance) : 0;
          rec.basis -= basisShare; rec.balance -= amount;
        }
        const list = positionsOf(userId);
        let pos = list.find(p => p.assetId === def.id && p.currency === currency && posLev(p) === lev);
        if (!pos) { pos = { assetId:def.id, currency, lev, units:0, cost:0, debt:0, basis:0, ts:Date.now() }; list.push(pos); }
        const net = amount * (1 - TRADE_FEE);           // комиссия сгорает сразу
        pos.units += net * lev / a.rate; pos.debt = (pos.debt || 0) + net * (lev - 1);
        pos.cost += amount; pos.basis += basisShare;
        addTrade(userId, { type:'invest', assetId:def.id, assetName:def.name, icon:def.icon, currency, amount, lev });
        scheduleSave();
        send({ ...velosipeSnapshot(userId, msg.period), type:'velosipe_trade_ok', kind:'invest' });
        break;
      }

      case 'sell_position': {
        if (!userId) break;
        const def = assetDef(msg.assetId);
        const currency = msg.currency === 'vlp' ? 'vlp' : 'stars';
        const list = positionsOf(userId);
        const wantLev = LEVERAGES.includes(Number(msg.lev)) ? Number(msg.lev) : 1;
        const idx = list.findIndex(p => p.assetId === msg.assetId && p.currency === currency && posLev(p) === wantLev);
        if (!def || idx < 0) { send({ type:'velosipe_error', text:'Позиция не найдена' }); break; }
        const pos = list[idx], rate = assetsMarket.get(def.id).rate, value = posValue(pos, rate);
        let f = msg.all ? 1 : Math.min(1, toInt(msg.amount) / Math.max(value, 1e-9));
        if (!(f > 0)) { send({ type:'velosipe_error', text:'Введите сумму' }); break; }
        if (f > 0.9999) f = 1;
        const unitsPart = f === 1 ? pos.units : pos.units * f;
        const costPart  = f === 1 ? pos.cost  : Math.min(pos.cost, Math.round(pos.cost * f));
        const basisPart = f === 1 ? pos.basis : pos.basis * f;
        const debtPart  = f === 1 ? (pos.debt || 0) : (pos.debt || 0) * f;
        let payout = Math.max(0, Math.floor((unitsPart * rate - debtPart) * (1 - TRADE_FEE)));
        if (payout <= 0 && f < 1) { send({ type:'velosipe_error', text:'Слишком маленькая сумма' }); break; }
        if (currency === 'stars') {
          econFor(userId, 'got', 'divest', payout);
          econFor(userId, 'burned', 'feetrade', Math.max(0, unitsPart * rate - debtPart) - payout);
          userStars.set(userId, (userStars.get(userId) || 0) + payout);
        } else {
          // прибыль/убыток в $VLP проходит через резерв — общий тираж остаётся ровно 500 000
          const delta = payout - costPart;
          if (delta > 0) { const take = Math.min(delta, velosipe.available); payout = costPart + take; velosipe.available -= take; }
          else velosipe.available = Math.min(VLP_TOTAL_SUPPLY, velosipe.available - delta);
          const rec = getUserVlp(userId); rec.balance += payout; rec.basis += basisPart;
        }
        if (f === 1) list.splice(idx, 1);
        else { pos.units -= unitsPart; pos.cost -= costPart; pos.basis -= basisPart; pos.debt = (pos.debt || 0) - debtPart; }
        addTrade(userId, { type:'divest', assetId:def.id, assetName:def.name, icon:def.icon, currency, amount:payout, pnl:payout - costPart, lev:posLev(pos) });
        scheduleSave();
        send({ ...velosipeSnapshot(userId, msg.period), type:'velosipe_trade_ok', kind:'divest' });
        break;
      }
    }
  }
});

server.listen(PORT, () => {
  try { giftsBot.checkNewGifts(); } catch (e) { console.error('Gifts bot:', e.message); }
  console.log('\n🚀 Nethgram сервер запущен!');
  console.log('📱 Открой в браузере: http://localhost:' + PORT);
  console.log('💻 Консольные команды: /setDev @юзернейм | /alogs | /help\n');
});

// ── CONSOLE REPL ──
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', (line) => {
  const cmd = line.trim();
  if (!cmd) return;

  // /help
  if (cmd === '/help') {
    console.log('\n📋 Консольные команды:');
    console.log('  /setDev @юзернейм  — назначить суперпользователя');
    console.log('  /unsetDev @юзернейм — снять суперпользователя');
    console.log('  /alogs             — показать лог авторизаций + включить реал-тайм');
    console.log('  /admins            — список текущих онлайн-админов');
    console.log('  /devlist           — список суперпользователей\n');
    return;
  }

  // /setDev @username
  if (cmd.startsWith('/setDev ')) {
    const uname = cmd.substring(8).trim().replace(/^@/, '').toLowerCase();
    const target = [...users.values()].find(u => u.username && u.username.toLowerCase() === uname);
    if (!target) { console.log('\x1b[31m❌ Пользователь @' + uname + ' не найден\x1b[0m'); return; }
    superUsers.add(target.id);
    // Notify client so their UI updates immediately
    if (target.ws && isSocketOpen(target.ws)) {
      safeSend(target.ws, { type:'user_info', user: sanitizeUser(target) });
    }
    console.log('\x1b[32m✅ @' + uname + ' (' + target.name + ') теперь суперпользователь\x1b[0m');
    return;
  }

  // /unsetDev @username
  if (cmd.startsWith('/unsetDev ')) {
    const uname = cmd.substring(10).trim().replace(/^@/, '').toLowerCase();
    const target = [...users.values()].find(u => u.username && u.username.toLowerCase() === uname);
    if (!target) { console.log('\x1b[31m❌ Пользователь @' + uname + ' не найден\x1b[0m'); return; }
    superUsers.delete(target.id);
    if (target.ws && isSocketOpen(target.ws)) {
      safeSend(target.ws, { type:'user_info', user: sanitizeUser(target) });
    }
    console.log('\x1b[33m🔻 @' + uname + ' (' + target.name + ') больше не суперпользователь\x1b[0m');
    return;
  }

  // /alogs — show admin auth logs + enable realtime
  if (cmd === '/alogs') {
    aLogsActive = !aLogsActive;
    if (adminAuthLogs.length === 0) {
      console.log('\n📋 Логи авторизаций пусты');
    } else {
      console.log('\n📋 Логи авторизаций администраторов:');
      adminAuthLogs.forEach((e, i) => {
        console.log('  ' + (i+1) + '. "' + e.name + '" (@' + e.username + ') — ' + e.ts);
      });
    }
    console.log(aLogsActive ? '\x1b[32m🔔 Реал-тайм логи включены\x1b[0m' : '\x1b[33m🔕 Реал-тайм логи выключены\x1b[0m');
    console.log('');
    return;
  }

  // /devlist — list super users
  if (cmd === '/devlist') {
    if (superUsers.size === 0) { console.log('\n👥 Суперпользователей нет\n'); return; }
    console.log('\n👥 Суперпользователи:');
    for (const uid of superUsers) {
      const u = users.get(uid);
      console.log('  • ' + (u ? u.name + ' (@' + (u.username||'?') + ')' : uid));
    }
    console.log('');
    return;
  }

  // /admins — list current admins
  if (cmd === '/admins') {
    if (nethgramAdminUsers.size === 0) { console.log('\n🔐 Нет авторизованных администраторов\n'); return; }
    console.log('\n🔐 Текущие администраторы:');
    let i = 1;
    for (const uid of nethgramAdminUsers) {
      const u = users.get(uid);
      console.log('  ' + i++ + '. ' + (u ? u.name + ' (@' + (u.username||'?') + ')' : uid));
    }
    console.log('');
    return;
  }

  console.log('\x1b[33m❓ Неизвестная команда. Напишите /help для списка команд.\x1b[0m');
});
