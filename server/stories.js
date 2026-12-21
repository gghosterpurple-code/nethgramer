/**
 * Истории — как в Telegram.
 *
 * Фото или видео с подписью живут 24 часа, потом уходят в архив автора (их видит только он).
 * Закреплённые истории остаются в профиле («Публикации») и после 24 часов.
 * Кто видит: все / контакты (те, с кем есть личная переписка) / выбранные люди.
 * Автор видит, кто посмотрел и какие реакции поставил; ответ на историю уходит в личный чат автору.
 *
 * Сами фото и видео лежат в /media (server/media.js), здесь — только ссылка.
 * Хранилище: Map id -> история (коллекция stories в базе, по строке на историю).
 */
'use strict';

const LIFE_MS = 24 * 3600e3;
const CAPTION_MAX = 1024;
const ALLOW_MAX = 200;                 // «выбранные люди» — не больше
const PER_DAY_MAX = 50;                // защита от спама: не больше 50 историй за сутки
const REACTIONS = new Set(['❤️', '🔥', '👍', '😂', '😮', '😢', '🎉', '👎', '😍', '🤯']);
const PRIVACY = new Set(['all', 'contacts', 'selected']);

module.exports = function createStories(d) {
  const { users, store, isContact, genId, safeSend, isSocketOpen, scheduleSave } = d;

  // подпись хранится как есть (без HTML-экранирования): клиент экранирует все входящие строки сам
  const plain = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
  const live = s => s.exp > Date.now();
  /** Может ли viewer видеть историю (без учёта срока) */
  function allowed(s, viewer) {
    if (!viewer) return false;
    if (s.uid === viewer) return true;
    if (s.privacy === 'contacts') return isContact(s.uid, viewer);
    if (s.privacy === 'selected') return (s.allow || []).includes(viewer);
    return true;
  }
  /** Видна ли сейчас: живая или закреплённая в профиле */
  const visible = (s, viewer) => allowed(s, viewer) && (s.uid === viewer || live(s) || s.pinned);

  function ownerView(uid) {
    const u = users.get(uid);
    return u ? { id:u.id, name:u.name, initials:u.initials, color:u.color, avatarUrl:u.avatarUrl || null } : { id:uid, name:'Удалённый аккаунт', initials:'?', color:'#888' };
  }
  function view(s, viewer) {
    const v = { id:s.id, uid:s.uid, ts:s.ts, exp:s.exp, media:s.media, kind:s.kind, caption:s.caption || '',
                pinned:!!s.pinned, seen:!!(s.views && s.views[viewer]), myReaction:(s.reactions && s.reactions[viewer]) || null };
    if (s.uid === viewer) {
      v.privacy = s.privacy; v.allowCount = (s.allow || []).length;
      v.views = Object.keys(s.views || {}).length;
      v.reactions = Object.keys(s.reactions || {}).length;
    }
    return v;
  }

  /** Лента: у кого из видимых людей есть живые истории. Свои — первыми, потом непросмотренные */
  function feed(viewer) {
    const by = new Map();
    for (const s of store.values()) {
      if (!live(s) || !allowed(s, viewer)) continue;
      if (!by.has(s.uid)) by.set(s.uid, []);
      by.get(s.uid).push(s);
    }
    const out = [];
    for (const [uid, list] of by) {
      list.sort((a, b) => a.ts - b.ts);
      const stories = list.map(s => view(s, viewer));
      out.push({ owner:ownerView(uid), stories, unseen:stories.some(x => !x.seen), last:list[list.length - 1].ts });
    }
    out.sort((a, b) => (b.owner.id === viewer) - (a.owner.id === viewer) || (b.unseen - a.unseen) || (b.last - a.last));
    return out;
  }

  function sendTo(uid, obj) {
    const u = users.get(uid);
    if (u && isSocketOpen(u.ws)) safeSend(u.ws, obj);
  }
  /** Разослать новую/изменённую историю всем, кто её видит (они онлайн) */
  function pushStory(s) {
    const owner = ownerView(s.uid);
    for (const [uid, u] of users) {
      if (!isSocketOpen(u.ws) || !allowed(s, uid)) continue;
      safeSend(u.ws, { type:'story_new', owner, story:view(s, uid) });
    }
  }
  function statsToAuthor(s) {
    sendTo(s.uid, { type:'story_stats', id:s.id, views:Object.keys(s.views || {}).length, reactions:Object.keys(s.reactions || {}).length });
  }

  function cleanAllow(list, author) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const x of list) {
      const id = String(x || '');
      if (id && id !== author && users.has(id) && !out.includes(id)) out.push(id);
      if (out.length >= ALLOW_MAX) break;
    }
    return out;
  }

  function post(uid, msg, send) {
    const fail = text => send({ type:'story_error', text });
    const mediaUrl = String(msg.media || '');
    if (!/^\/media\/[a-f0-9]{32}$/.test(mediaUrl)) return fail('Сначала загрузите фото или видео');
    const kind = msg.kind === 'video' ? 'video' : 'photo';
    const privacy = PRIVACY.has(msg.privacy) ? msg.privacy : 'all';
    const allow = privacy === 'selected' ? cleanAllow(msg.allow, uid) : [];
    if (privacy === 'selected' && !allow.length) return fail('Выберите, кому показать историю');
    const dayAgo = Date.now() - LIFE_MS;
    let n = 0;
    for (const s of store.values()) if (s.uid === uid && s.ts > dayAgo) n++;
    if (n >= PER_DAY_MAX) return fail('Не больше ' + PER_DAY_MAX + ' историй за сутки');
    const now = Date.now();
    const s = { id:genId(), uid, ts:now, exp:now + LIFE_MS, media:mediaUrl, kind,
                caption:plain(msg.caption, CAPTION_MAX), privacy, allow,
                views:{}, reactions:{}, pinned:!!msg.pinned };
    store.set(s.id, s);
    scheduleSave();
    pushStory(s);
    send({ type:'story_posted', id:s.id });
  }

  function viewers(uid, id, send) {
    const s = store.get(String(id || ''));
    if (!s || s.uid !== uid) return;
    const list = Object.entries(s.views || {}).map(([vid, ts]) => {
      const o = ownerView(vid);
      return { ...o, ts, reaction:(s.reactions || {})[vid] || null };
    });
    // реакции без просмотра (не бывает, но на всякий случай) — тоже в список
    for (const [vid, r] of Object.entries(s.reactions || {})) if (!(s.views || {})[vid]) list.push({ ...ownerView(vid), ts:0, reaction:r });
    list.sort((a, b) => (!!b.reaction - !!a.reaction) || (b.ts - a.ts));
    send({ type:'story_viewers', id:s.id, viewers:list.slice(0, 500), total:list.length });
  }

  function handle(uid, msg, send) {
    const t = msg && msg.type;
    if (typeof t !== 'string' || !(t.startsWith('story_') || t.startsWith('stories_'))) return false;
    if (!uid) return true;
    const s = msg.id ? store.get(String(msg.id)) : null;
    switch (t) {
      case 'stories_get':
        send({ type:'stories_feed', feed:feed(uid) });
        break;
      case 'story_post':
        post(uid, msg, send);
        break;
      case 'story_view': {
        if (!s || s.uid === uid || !visible(s, uid)) break;
        if (!s.views) s.views = {};
        if (s.views[uid]) break;
        s.views[uid] = Date.now();
        scheduleSave();
        statsToAuthor(s);
        break;
      }
      case 'story_react': {
        if (!s || s.uid === uid || !visible(s, uid)) break;
        const e = String(msg.emoji || '');
        if (!s.reactions) s.reactions = {};
        if (!s.views) s.views = {};
        if (!s.views[uid]) s.views[uid] = Date.now();
        if (!e || s.reactions[uid] === e) delete s.reactions[uid];
        else if (REACTIONS.has(e)) s.reactions[uid] = e;
        else break;
        scheduleSave();
        send({ type:'story_reacted', id:s.id, myReaction:s.reactions[uid] || null });
        statsToAuthor(s);
        break;
      }
      case 'story_viewers':
        viewers(uid, msg.id, send);
        break;
      case 'story_delete': {
        if (!s || s.uid !== uid) break;
        store.delete(s.id);
        scheduleSave();
        for (const u of users.values()) if (isSocketOpen(u.ws)) safeSend(u.ws, { type:'story_deleted', id:s.id, uid });
        break;
      }
      case 'story_pin': {
        if (!s || s.uid !== uid) break;
        s.pinned = !!msg.pinned;
        scheduleSave();
        send({ type:'story_updated', story:view(s, uid) });
        break;
      }
      case 'story_privacy': {
        if (!s || s.uid !== uid) break;
        const privacy = PRIVACY.has(msg.privacy) ? msg.privacy : 'all';
        const allow = privacy === 'selected' ? cleanAllow(msg.allow, uid) : [];
        if (privacy === 'selected' && !allow.length) { send({ type:'story_error', text:'Выберите, кому показать историю' }); break; }
        s.privacy = privacy; s.allow = allow;
        scheduleSave();
        send({ type:'story_updated', story:view(s, uid) });
        if (live(s)) pushStory(s);
        break;
      }
      case 'stories_profile': { // закреплённые истории человека (вкладка «Публикации»)
        const owner = String(msg.uid || '');
        const list = [...store.values()].filter(x => x.uid === owner && x.pinned && allowed(x, uid))
          .sort((a, b) => b.ts - a.ts).map(x => view(x, uid));
        send({ type:'stories_profile', uid:owner, owner:ownerView(owner), stories:list });
        break;
      }
      case 'stories_archive': { // все свои истории, и живые, и истёкшие (как «Архив историй» в Telegram)
        const list = [...store.values()].filter(x => x.uid === uid).sort((a, b) => b.ts - a.ts).map(x => view(x, uid));
        send({ type:'stories_archive', owner:ownerView(uid), stories:list });
        break;
      }
      case 'story_get': { // открыть одну историю (из ответа в чате)
        if (!s || !visible(s, uid)) { send({ type:'story_error', text:'История больше недоступна' }); break; }
        send({ type:'story_one', owner:ownerView(s.uid), story:view(s, uid) });
        break;
      }
      default: return false;
    }
    return true;
  }

  /** Ответ на историю в личном чате: короткая ссылка на неё (только если история того, кому пишут) */
  function ref(storyId, toId) {
    const s = store.get(String(storyId || ''));
    if (!s || s.uid !== toId) return null;
    return { id:s.id, media:s.media, kind:s.kind };
  }

  /** Аккаунт удалён — его истории тоже */
  function dropUser(uid) {
    let n = 0;
    for (const [id, s] of store) if (s.uid === uid) { store.delete(id); n++; }
    if (n) scheduleSave();
  }

  return { handle, ref, dropUser, feed };
};
