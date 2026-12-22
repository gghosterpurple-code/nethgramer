/**
 * Каталог ботов (@bots) — виден всем в списке чатов. На /start (и любое сообщение) показывает список
 * ботов Nethgram с кнопками «Открыть»: кнопка с полем open открывает чат с ботом прямо в приложении.
 */
'use strict';

const BOT_ID = 'bot_bots';
const BOT = {
  id: BOT_ID, name: 'Боты Nethgram', username: '@bots', verifiedOrg: 'Nethgram',
  desc: 'Каталог ботов: игры, подарки и розыгрыши', type: 'bot',
  initials: '🤖', color: 'linear-gradient(135deg,#00b894,#0984e3)', online: true, status: 'бот',
};

module.exports = function createBotsBot(d) {
  const { users } = d;
  // что показывать в каталоге: карточка бота + строка описания
  const card = b => ({ id: b.id, name: b.name, username: b.username, initials: b.initials, color: b.color,
    avatarUrl: b.avatarUrl || null, avatarType: b.avatarType || null, type: b.type || 'bot', desc: b.desc || '', status: b.status || 'бот', verifiedOrg: b.verifiedOrg || null });

  function catalog() {
    return d.list().map(x => ({ ...x, open: card(x.bot) }));
  }
  function show(uid) {
    const u = users.get(uid); if (!u) return;
    const items = catalog();
    const text = '🤖 Боты Nethgram\n\n' + items.map(x => x.emoji + ' ' + x.bot.name + ' ' + x.bot.username + '\n' + x.about).join('\n\n') +
      '\n\nНажмите на бота, чтобы открыть чат с ним.';
    const kb = [];
    for (let i = 0; i < items.length; i += 2) kb.push(items.slice(i, i + 2).map(x => ({ text: x.emoji + ' ' + x.bot.name, open: x.open })));
    const m = { ...d.botReply(BOT_ID, text), kb };
    d.pushBotMsg(d.chatKey(uid, BOT_ID), m);
    d.safeSend(u.ws, { type: 'message', chatWith: BOT_ID, message: { ...m, fromName: BOT.name, fromInitials: BOT.initials, fromColor: BOT.color } });
    d.scheduleSave();
  }

  return {
    BOT_ID, BOT,
    onMessage(uid) { setTimeout(() => show(uid), 250); },
  };
};
