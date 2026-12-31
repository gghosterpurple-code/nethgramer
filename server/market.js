/**
 * Маркетплейс Nethgram: красивые номера (+888, +999, +555) и редкие юзернеймы.
 * Лоты бывают системные (продаёт Nethgram, список ниже) и от игроков (перепродажа купленного).
 * Номера с кодами +888/+999/+555 больше нельзя получить бесплатно при регистрации — только купить здесь.
 */

// Коды «анонимных» номеров. +99966 — отдельный код страны в списке регистрации, его не трогаем
const PREMIUM_CODES = ['888', '999', '555'];
const isPremiumPhone = phone => {
  const s = String(phone || '').replace(/[^\d+]/g, '');
  return PREMIUM_CODES.some(c => s.startsWith('+' + c)) && !s.startsWith('+99966');
};

// Цена номера по красоте: повторы цифр, «зеркала», короткие
function numberPrice(local) {
  const uniq = new Set(local).size, len = local.length;
  let p = len <= 4 ? 40000 : len === 5 ? 25000 : 15000;
  if (uniq === 1) p *= len >= 7 ? 12 : len === 5 ? 6 : 5;          // 8888, 88888, 8888888
  else if (uniq === 2) p *= 2.5;                                    // 8080, 1001
  if (local === local.split('').reverse().join('') && uniq > 1) p *= 1.5; // палиндром
  if (/^(0123|1234|2345|3456|4567|5678|6789)/.test(local)) p *= 2;  // лесенка
  return Math.round(p / 1000) * 1000;
}

const SYSTEM_NUMBERS = [
  '+888 8888', '+888 88888', '+888 8888888', '+888 0001', '+888 1234', '+888 7777', '+888 6969', '+888 4200', '+888 1001', '+888 0888',
  '+999 9999', '+999 99999', '+999 9999999', '+999 1111', '+999 0000', '+999 1337', '+999 2025', '+999 5050', '+999 7007', '+999 4040',
  '+555 5555', '+555 55555', '+555 5555555', '+555 3333', '+555 0555', '+555 1000', '+555 7070', '+555 1212', '+555 2222', '+555 6666',
].map(n => { const [code, local] = n.split(' '); return { phone:code + local, view:n, price:numberPrice(local) }; });

// Редкие и «культовые» юзернеймы. Перед показом каждый проверяется на занятость
const SYSTEM_USERNAMES = [
  ['durov', 1000000], ['telegram', 500000], ['admin', 300000], ['database', 150000], ['femboy', 100000],
  ['sigma', 200000], ['bitcoin', 200000], ['based', 150000], ['alpha', 150000], ['satoshi', 150000], ['crypto', 150000],
  ['gigachad', 120000], ['wallet', 120000], ['casino', 120000], ['batman', 100000], ['anime', 90000], ['shrek', 90000],
  ['skibidi', 80000], ['hacker', 80000], ['matrix', 80000], ['joker', 80000], ['jackpot', 80000],
  ['amogus', 70000], ['stonks', 70000], ['thanos', 70000], ['pikachu', 70000], ['naruto', 70000],
  ['rizzler', 60000], ['cringe', 60000], ['herobrine', 60000], ['rickroll', 60000], ['nyancat', 60000], ['dogecoin', 60000], ['memes', 60000],
  ['creeper', 50000], ['trollface', 50000], ['hamster', 50000], ['kawaii', 50000], ['potato', 40000], ['banana', 40000],
].map(([u, price]) => ({ username:u, price }));

const UN_RE = /^[a-zA-Z0-9_]{5,32}$/;
const MAX_PRICE = 1e9;

module.exports = function createMarket(d) {
  const { users, channels, premiumUsernames, BOTS, store } = d;
  // store: { listings:[{id,kind,value,price,sellerId,sellerName,ts}], sold:[ключи проданных системных лотов] }
  if (!Array.isArray(store.listings)) store.listings = [];
  if (!Array.isArray(store.sold)) store.sold = [];
  const digits = p => String(p || '').replace(/\D/g, '');
  const phonesOf = u => [u.phone, ...(u.extraPhones || [])].filter(Boolean);
  const lower = s => String(s || '').toLowerCase();

  function phoneOwner(phone) {
    const dg = digits(phone); if (!dg) return null;
    for (const u of users.values()) if (phonesOf(u).some(p => digits(p) === dg)) return u;
    return null;
  }
  /** Кому принадлежит юзернейм (основной или дополнительный), либо 'taken' для каналов/ботов */
  function usernameOwner(name) {
    const l = lower(name);
    for (const u of users.values()) if (lower(u.username) === l) return { user:u, main:true };
    for (const [uid, list] of premiumUsernames) if ((list || []).some(x => lower(x.username) === l)) return { user:users.get(uid) || null, main:false, uid };
    for (const ch of channels.values()) if (lower(ch.username).replace(/^@/, '') === l) return { taken:true };
    for (const b of Object.values(BOTS)) if (lower(b.username).replace(/^@/, '') === l) return { taken:true };
    return null;
  }
  const soldKey = (kind, v) => kind + ':' + (kind === 'number' ? digits(v) : lower(v));
  const isSold = (kind, v) => store.sold.includes(soldKey(kind, v));
  const fmtPhone = p => { const s = '+' + digits(p), c = PREMIUM_CODES.find(x => s.startsWith('+' + x)); return c ? '+' + c + ' ' + s.slice(c.length + 1) : s; };

  /** Юзернейм выставлен системой и ещё не продан — свободно занять его нельзя */
  function isReservedUsername(name) {
    const l = lower(name).replace(/^@/, '');
    return SYSTEM_USERNAMES.some(x => x.username === l) && !isSold('username', l);
  }

  function systemLots() {
    const out = [];
    for (const n of SYSTEM_NUMBERS) {
      if (isSold('number', n.phone) || phoneOwner(n.phone)) continue;
      out.push({ id:'sys:n:' + digits(n.phone), kind:'number', value:n.view, price:n.price, seller:'Nethgram', system:true });
    }
    for (const u of SYSTEM_USERNAMES) {
      if (isSold('username', u.username) || usernameOwner(u.username)) continue;   // занятые не показываем
      out.push({ id:'sys:u:' + u.username, kind:'username', value:'@' + u.username, price:u.price, seller:'Nethgram', system:true });
    }
    return out;
  }
  // Лот игрока действителен, пока продавец всё ещё владеет товаром
  function stillOwns(l) {
    const u = users.get(l.sellerId); if (!u) return false;
    if (l.kind === 'number') return phonesOf(u).some(p => digits(p) === digits(l.value)) && phonesOf(u).length > 1;
    const o = usernameOwner(l.value);
    return !!(o && !o.taken && ((o.user && o.user.id === u.id) || o.uid === u.id));
  }
  function view(uid) {
    store.listings = store.listings.filter(stillOwns);
    const u = users.get(uid);
    const lots = systemLots().concat(store.listings.map(l => ({ id:l.id, kind:l.kind, value:l.kind === 'number' ? fmtPhone(l.value) : '@' + l.value,
      price:l.price, seller:l.sellerName, mine:l.sellerId === uid })));
    // что пользователь может выставить: доп. номера (основной номер должен остаться) и юзернеймы
    const mine = [];
    if (u) {
      const ph = phonesOf(u);
      if (ph.length > 1) ph.filter(isPremiumPhone).forEach(p => mine.push({ kind:'number', value:fmtPhone(p), raw:digits(p), main:digits(p) === digits(u.phone) }));
      if (u.username) mine.push({ kind:'username', value:'@' + u.username, raw:u.username, main:true });
      (premiumUsernames.get(uid) || []).forEach(x => mine.push({ kind:'username', value:'@' + x.username, raw:x.username, main:false }));
    }
    const lots2 = store.listings.filter(l => l.sellerId === uid);
    mine.forEach(m => { const l = lots2.find(x => x.kind === m.kind && lower(x.value) === lower(m.raw)); if (l) { m.listed = l.id; m.price = l.price; } });
    return { type:'market_state', lots, mine, phone:u ? fmtPhone(u.phone) : null, codes:PREMIUM_CODES };
  }

  /** Передать номер: становится основным у покупателя, старый основной остаётся для входа */
  function giveNumber(u, phone) {
    if (!u.extraPhones) u.extraPhones = [];
    const old = u.phone;
    u.phone = phone;
    if (old && digits(old) !== digits(phone) && !u.extraPhones.some(p => digits(p) === digits(old))) u.extraPhones.push(old);
    u.extraPhones = u.extraPhones.filter(p => digits(p) !== digits(phone));
  }
  function takeNumber(u, phone) {
    const dg = digits(phone);
    if (digits(u.phone) === dg) { u.phone = (u.extraPhones || []).shift() || u.phone; }
    u.extraPhones = (u.extraPhones || []).filter(p => digits(p) !== dg);
  }
  /** Юзернейм: если у покупателя ещё нет основного — станет основным, иначе дополнительным */
  function giveUsername(u, name, price) {
    if (!u.username) { u.username = name; return 'main'; }
    if (!premiumUsernames.has(u.id)) premiumUsernames.set(u.id, []);
    premiumUsernames.get(u.id).push({ username:name, price, grantedAt:Date.now() });
    return 'extra';
  }
  function takeUsername(uid, name) {
    const u = users.get(uid), l = lower(name);
    if (u && lower(u.username) === l) {
      // основной уходит — на его место встаёт первый дополнительный
      const ex = premiumUsernames.get(uid) || [];
      u.username = ex.length ? ex.shift().username : null;
      return;
    }
    const list = premiumUsernames.get(uid);
    if (list) premiumUsernames.set(uid, list.filter(x => lower(x.username) !== l));
  }

  function notifyProfile(u, phoneChanged) {
    d.safeSend(u.ws, { type:'profile_updated', username:u.username || null });
    if (phoneChanged) {
      d.safeSend(u.ws, { type:'phone_changed', phone:u.phone });
      d.refreshPhoneVisibility(u.id);
    }
    d.safeSend(u.ws, { type:'premium_usernames_list', usernames:premiumUsernames.get(u.id) || [] });
    d.safeSend(u.ws, { type:'user_premium_usernames', userId:u.id, usernames:premiumUsernames.get(u.id) || [] });
    d.broadcastAll(u.id, { type:'user_profile_updated', userId:u.id, name:u.name, initials:u.initials, avatarUrl:u.avatarUrl || null,
                           username:u.username || null, wornNft:u.wornNft || null, nameBadge:u.nameBadge || null });
  }

  function buy(uid, msg, send) {
    const me = users.get(uid); if (!me) return;
    const id = String(msg.id || '');
    let lot, sys = null, l = null;
    if (id.startsWith('sys:')) {
      sys = systemLots().find(x => x.id === id);
      if (!sys) return send({ type:'market_error', text:'Этот лот уже купили' });
      lot = sys;
    } else {
      l = store.listings.find(x => x.id === id);
      if (!l || !stillOwns(l)) { store.listings = store.listings.filter(stillOwns); return send({ type:'market_error', text:'Лот больше недоступен' }); }
      if (l.sellerId === uid) return send({ type:'market_error', text:'Это ваш лот' });
      lot = l;
    }
    if (!d.trySpendStars(uid, lot.price, 'market')) return send({ type:'market_error', text:'Недостаточно звёзд: нужно ' + lot.price.toLocaleString('ru-RU') + ' ⭐' });
    let text;
    if (lot.kind === 'number') {
      const phone = sys ? '+' + digits(sys.value) : '+' + digits(l.value);
      if (l) { const s = users.get(l.sellerId); takeNumber(s, phone); }
      giveNumber(me, phone);
      text = 'Номер ' + fmtPhone(phone) + ' теперь ваш — он стал основным, войти можно и по старому';
      if (sys) store.sold.push(soldKey('number', phone));
    } else {
      const name = (sys ? sys.value : l.value).replace(/^@/, '');
      if (l) takeUsername(l.sellerId, name);
      const how = giveUsername(me, name, lot.price);
      text = '@' + name + (how === 'main' ? ' стал вашим основным юзернеймом' : ' добавлен как дополнительный юзернейм');
      if (sys) store.sold.push(soldKey('username', name));
    }
    if (l) {
      store.listings = store.listings.filter(x => x !== l);
      d.addStarsTo(l.sellerId, l.price);
      const s = users.get(l.sellerId);
      if (s) {
        d.safeSend(s.ws, d.starsSyncMsg(l.sellerId));
        d.safeSend(s.ws, { type:'market_sold', text:(l.kind === 'number' ? fmtPhone(l.value) : '@' + l.value) + ' купили за ' + l.price.toLocaleString('ru-RU') + ' ⭐' });
        notifyProfile(s, l.kind === 'number');
      }
    }
    d.econFor(uid, 'spent', 'market', lot.price);
    d.scheduleSave();
    send(d.starsSyncMsg(uid));
    notifyProfile(me, lot.kind === 'number');
    send({ type:'market_bought', text });
    send(view(uid));
  }

  function list(uid, msg, send) {
    const me = users.get(uid); if (!me) return;
    const price = Math.floor(Number(msg.price));
    if (!(price >= 1 && price <= MAX_PRICE)) return send({ type:'market_error', text:'Укажите цену в звёздах' });
    let value;
    if (msg.kind === 'number') {
      const p = phonesOf(me).find(x => digits(x) === digits(msg.value));
      if (!p || !isPremiumPhone(p)) return send({ type:'market_error', text:'Продавать можно только номера +888, +999 и +555' });
      if (phonesOf(me).length < 2) return send({ type:'market_error', text:'Это ваш единственный номер для входа' });
      value = digits(p);
    } else if (msg.kind === 'username') {
      const name = String(msg.value || '').replace(/^@/, '');
      const o = UN_RE.test(name) && usernameOwner(name);
      if (!o || o.taken || !((o.user && o.user.id === uid) || o.uid === uid)) return send({ type:'market_error', text:'Это не ваш юзернейм' });
      value = name;
    } else return;
    const key = msg.kind + ':' + lower(value);
    const ex = store.listings.find(l => l.sellerId === uid && l.kind + ':' + lower(l.value) === key);
    if (ex) ex.price = price;
    else store.listings.unshift({ id:require('crypto').randomBytes(6).toString('hex'), kind:msg.kind, value, price, sellerId:uid, sellerName:me.name || 'Игрок', ts:Date.now() });
    d.scheduleSave();
    send({ type:'market_bought', text:'Выставлено за ' + price.toLocaleString('ru-RU') + ' ⭐' });
    send(view(uid));
  }

  function unlist(uid, msg, send) {
    store.listings = store.listings.filter(l => !(l.id === msg.id && l.sellerId === uid));
    d.scheduleSave();
    send(view(uid));
  }

  function handle(uid, msg, send) {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('market_')) return false;
    if (!uid) return true;
    if (msg.type === 'market_get') send(view(uid));
    else if (msg.type === 'market_buy') buy(uid, msg, send);
    else if (msg.type === 'market_list') list(uid, msg, send);
    else if (msg.type === 'market_unlist') unlist(uid, msg, send);
    return true;
  }

  return { handle, isPremiumPhone, isReservedUsername, phoneOwner, phonesOf, _sys:{ SYSTEM_NUMBERS, SYSTEM_USERNAMES, usernameOwner } };
};
