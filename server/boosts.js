/**
 * Бусты каналов и групп — как в Telegram.
 *
 * Каждый пользователь может отдать каналу 1 буст бесплатно (с Nethgram Premium — 4) и докупить
 * сколько угодно бустов за звёзды. Буст действует 30 дней. Свой буст можно перенести на другой канал.
 * Чем больше бустов, тем выше уровень канала; уровни открывают оформление:
 *   1 — цвет названия и профиля, 2 — фон профиля, 3 — эмодзи-статус, 4 — носить NFT-подарок, 5 — обои канала.
 * Менять оформление могут только владелец и админы (canManageChannelGifts).
 *
 * Хранилище: store.list = [{ id, uid, ch, ts, exp, paid }], оформление — ch.custom { color, bg, emoji, nft, wallpaper }.
 */
'use strict';

const BOOST_MS = 30 * 86400e3;
const FREE_SLOTS = 1, PREMIUM_SLOTS = 4;
const BUY_PRICE = 500;                                   // ⭐ за один дополнительный буст на 30 дней
const LEVELS = [0, 1, 3, 5, 8, 12, 17, 23, 30, 40, 50];  // сколько бустов нужно для уровня i
const UNLOCKS = { color:1, bg:2, emoji:3, nft:4, wallpaper:5 };
const COLORS = 7;                                        // палитра цветов (индексы, сами цвета — в клиенте)
const WALLPAPERS = new Set(['tg_dark', 'sunset', 'forest', 'ocean', 'purple', 'gold', 'mint', 'rose']);
const EMOJI_RE = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f){1,10}$/u;
// поля NFT, которые нужны для вида (фон, узор, модель)
const NFT_LOOK = ['giftId', 'giftName', 'nftModel', 'nftModelName', 'nftGradient', 'nftGradientName', 'nftTag', 'nftNumber',
                  'nftPattern', 'nftPatternName', 'nftPatternColor', 'ts'];

module.exports = function createBoosts(d) {
  const { users, channels, channelGifts, store, PROFILE_BG_IDS, canManage, isPremium, trySpendStars, starsSyncMsg,
          genId, safeSend, isSocketOpen, scheduleSave } = d;
  if (!Array.isArray(store.list)) store.list = [];

  const now = () => Date.now();
  const active = () => store.list.filter(b => b.exp > now());
  function prune() {
    const n = store.list.length;
    store.list = active();
    if (store.list.length !== n) scheduleSave();
  }
  const countFor = chId => store.list.reduce((a, b) => a + (b.ch === chId && b.exp > now() ? 1 : 0), 0);
  function levelOf(n) { let l = 0; for (let i = 0; i < LEVELS.length; i++) if (n >= LEVELS[i]) l = i; return l; }
  const slotsOf = uid => isPremium(uid) ? PREMIUM_SLOTS : FREE_SLOTS;
  const freeUsed = uid => store.list.filter(b => b.uid === uid && !b.paid && b.exp > now());

  /** NFT, который носит канал, — если он ещё у канала */
  function wornNft(ch) {
    const w = ch.custom && ch.custom.nft;
    if (!w) return null;
    const g = (channelGifts.get(ch.id) || []).find(x => x.isNft && String(x.ts) === String(w.ts));
    if (!g) return null;
    const out = {};
    for (const k of NFT_LOOK) if (g[k] != null) out[k] = g[k];
    return out;
  }
  /** Оформление, которое сейчас действует (уровень мог упасть — тогда часть выключается, но не стирается) */
  function effective(ch) {
    const c = ch && ch.custom;
    if (!c) return null;
    const lvl = levelOf(countFor(ch.id)), out = {};
    if (c.color != null && lvl >= UNLOCKS.color) out.color = c.color;
    if (c.bg && lvl >= UNLOCKS.bg) out.bg = c.bg;
    if (c.emoji && lvl >= UNLOCKS.emoji) out.emoji = c.emoji;
    if (c.nft && lvl >= UNLOCKS.nft) { const n = wornNft(ch); if (n) out.nft = n; }
    if (c.wallpaper && lvl >= UNLOCKS.wallpaper) out.wallpaper = c.wallpaper;
    return Object.keys(out).length ? out : null;
  }
  /** Поля для sanitizeChannel */
  function info(ch) {
    const n = countFor(ch.id);
    return { custom:effective(ch), boostLevel:levelOf(n), boosts:n };
  }

  function status(uid, ch) {
    const n = countFor(ch.id), lvl = levelOf(n);
    const mine = store.list.filter(b => b.uid === uid && b.exp > now());
    const free = Math.max(0, slotsOf(uid) - mine.filter(b => !b.paid).length);
    const movable = mine.filter(b => !b.paid && b.ch !== ch.id).sort((a, b) => a.ts - b.ts)[0];
    const mc = movable && channels.get(movable.ch);
    return { type:'boost_status', channelId:ch.id, boosts:n, level:lvl,
      cur:LEVELS[lvl], next:lvl + 1 < LEVELS.length ? LEVELS[lvl + 1] : null, levels:LEVELS, unlocks:UNLOCKS,
      myBoosts:mine.filter(b => b.ch === ch.id).length, myExp:Math.max(0, ...mine.filter(b => b.ch === ch.id).map(b => b.exp)),
      slots:slotsOf(uid), free, premium:isPremium(uid), price:BUY_PRICE,
      move:movable ? { id:movable.id, from:movable.ch, fromName:mc ? mc.name : 'канал' } : null,
      canManage:canManage(ch, uid), custom:ch.custom || null, effective:effective(ch) };
  }

  /** Сообщить участникам новый уровень и оформление */
  function notify(ch) {
    const p = { type:'channel_custom', channelId:ch.id, ...info(ch) };
    for (const mid of ch.members) { const u = users.get(mid); if (u && isSocketOpen(u.ws)) safeSend(u.ws, p); }
  }

  function boost(uid, ch, msg, send) {
    const fail = text => send({ type:'boost_error', channelId:ch.id, text });
    const lvlBefore = levelOf(countFor(ch.id));
    if (msg.type === 'boost_buy') {
      if (!trySpendStars(uid, BUY_PRICE, 'boost')) return fail('Недостаточно звёзд: нужно ' + BUY_PRICE + ' ⭐');
      send(starsSyncMsg(uid));
      store.list.push({ id:genId(), uid, ch:ch.id, ts:now(), exp:now() + BOOST_MS, paid:true });
    } else if (freeUsed(uid).length < slotsOf(uid)) {
      store.list.push({ id:genId(), uid, ch:ch.id, ts:now(), exp:now() + BOOST_MS, paid:false });
    } else if (msg.move) {
      // перенести самый старый бесплатный буст с другого канала
      const b = freeUsed(uid).filter(x => x.ch !== ch.id).sort((a, b2) => a.ts - b2.ts)[0];
      if (!b) return fail('Все ваши бусты уже у этого канала');
      const old = channels.get(b.ch);
      b.ch = ch.id; b.ts = now();
      if (old) notify(old);
    } else {
      return fail('Свободных бустов нет. Перенесите буст с другого канала или купите ещё один');
    }
    scheduleSave();
    const lvl = levelOf(countFor(ch.id));
    notify(ch);
    send({ ...status(uid, ch), boosted:true, levelUp:lvl > lvlBefore ? lvl : 0 });
  }

  function setCustom(uid, ch, msg, send) {
    const fail = text => send({ type:'boost_error', channelId:ch.id, text });
    if (!canManage(ch, uid)) return fail('Оформление меняют только владелец и админы');
    const field = String(msg.field || '');
    if (!(field in UNLOCKS)) return fail('Неизвестная настройка');
    const lvl = levelOf(countFor(ch.id));
    const v = msg.value;
    const clear = v === null || v === undefined || v === '';
    if (!clear && lvl < UNLOCKS[field]) return fail('Нужен уровень ' + UNLOCKS[field] + ' — сейчас ' + lvl + '. Попросите подписчиков забустить канал');
    let val = null;
    if (!clear) {
      if (field === 'color') { val = Math.floor(Number(v)); if (!(val >= 0 && val < COLORS)) return fail('Нет такого цвета'); }
      else if (field === 'bg') { val = String(v); if (!PROFILE_BG_IDS.has(val)) return fail('Нет такого фона'); }
      else if (field === 'wallpaper') { val = String(v); if (!WALLPAPERS.has(val)) return fail('Нет таких обоев'); }
      else if (field === 'emoji') { val = String(v).trim(); if (!EMOJI_RE.test(val)) return fail('Выберите эмодзи'); }
      else if (field === 'nft') {
        const g = (channelGifts.get(ch.id) || []).find(x => x.isNft && String(x.ts) === String(v));
        if (!g) return fail('Этот NFT не принадлежит каналу');
        val = { ts:g.ts };
      }
    }
    if (!ch.custom) ch.custom = {};
    if (val === null) delete ch.custom[field]; else ch.custom[field] = val;
    if (!Object.keys(ch.custom).length) ch.custom = null;
    scheduleSave();
    notify(ch);
    send(status(uid, ch));
  }

  function handle(uid, msg, send) {
    const t = msg && msg.type;
    if (t !== 'boost_status' && t !== 'boost_channel' && t !== 'boost_buy' && t !== 'channel_custom_set') return false;
    if (!uid) return true;
    const ch = channels.get(String(msg.channelId || ''));
    if (!ch || (ch.isPrivate && !ch.members.has(uid))) { send({ type:'boost_error', text:'Канал не найден' }); return true; }
    prune();
    if (t === 'boost_status') send(status(uid, ch));
    else if (t === 'channel_custom_set') setCustom(uid, ch, msg, send);
    else boost(uid, ch, msg, send);
    return true;
  }

  /** Канал удалён — его бусты пропадают */
  function dropChannel(chId) {
    const n = store.list.length;
    store.list = store.list.filter(b => b.ch !== chId);
    if (n !== store.list.length) scheduleSave();
  }

  return { handle, info, notify, dropChannel, levelOf, countFor, LEVELS, UNLOCKS };
};
