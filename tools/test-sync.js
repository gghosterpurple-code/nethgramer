// node tools/test-sync.js — только loopback и временные данные, без .env, Neon и Telegram.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { createHash, randomUUID } = require('node:crypto');
const { gunzipSync } = require('node:zlib');

if (process.argv[2] === '--fixture' && process.send) {
  const http = require('node:http');
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (_, ready) {
    return listen.call(this, 0, '127.0.0.1', () => {
      ready();
      process.send(this.address().port);
    });
  };
  process.on('disconnect', () => process.exit());
  require('../server/app');
} else {
  run().catch(e => { console.error(e); process.exitCode = 1; });
}

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nethgram-sync-'));
  const file = path.join(dir, 'data.json');
  const token = randomUUID();
  const hash = createHash('sha256').update(token).digest('hex');
  const users = Array.from({ length:100 }, (_, i) => ({
    id:'u' + i, name:'User ' + i, initials:'U', phone:'+1202555' + String(i).padStart(4, '0'), tokens:[hash],
    color:'#3388cc', username:'test' + i,
  }));
  const channels = [{ id:'room', name:'Room', type:'group', members:['u0','u1'], ownerId:'u0' }];
  const history = Array.from({ length:1000 }, (_, i) => ({
    id:'m' + i, ts:1700000000000 + i, time:'11:25', from:'u1', text:'Message ' + i + ' ' + randomUUID(),
  }));
  const messages = { ch_room:history, 'u0::u1':history, 'bot_nethgram::u0':history };
  const fixture = { users, channels, messages };
  if (process.argv.includes('--gifts')) Object.assign(fixture, giftFixture());
  fs.writeFileSync(file, JSON.stringify(fixture));
  let child, url;
  async function start() {
    child = fork(__filename, ['--fixture'], { silent:true, env:{ ...process.env,
      DATA_DIR:dir, DATABASE_URL:'', TELEGRAM_BOT_TOKEN:'', CDN_OFF:'1', ADMIN_PASSWORD:'', NEWS_POSTER_COMMAND:'' } });
    child.stderr.pipe(process.stderr);
    child.stdout.resume();
    const [port] = await once(child, 'message', { signal:AbortSignal.timeout(8000) });
    url = 'ws://127.0.0.1:' + port;
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  async function login(i, compact = true) {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const frames = [];
    ws.onmessage = ({data}) => {
      const binary = typeof data !== 'string';
      const msg = JSON.parse(binary ? gunzipSync(Buffer.from(data)).toString() : data);
      frames.push({ msg, binary, bytes:binary ? data.byteLength : Buffer.byteLength(data) });
    };
    await once(ws, 'open', { signal:AbortSignal.timeout(4000) });
    const send = (type, fields) => ws.send(JSON.stringify({type,...fields}));
    async function ask(type, fields, reply) {
      const start = frames.length;
      send(type, fields);
      for (let j = 0; j < 200; j++) {
        const f = frames.slice(start).find(f => f.msg.type === reply);
        if (f) return f.msg;
        await new Promise(r => setTimeout(r, 15));
      }
      throw Error('No response: ' + reply);
    }
    const bytes = () => frames.reduce((n,f) => n + f.bytes, 0);
    await ask('register', { phone:users[i].phone, token, syncVersion:compact ? 2 : 1, gzipFrames:compact }, 'users_list');
    await ask('get_my_chats', {}, 'global_sold_out');
    const chats = frames.find(f => f.msg.type === 'my_chats').msg;
    if (!chats.compact) await ask('get_history', { withId:'bot_nethgram' }, 'history');
    return { frames, ask, send, bytes, chats, ws };
  }
  try {
    await start();
    const a = await login(0);
    const startup = a.bytes();
    const page = await a.ask('get_channel_history', { channelId:'room' }, 'channel_history');
    const first = a.bytes() - startup;
    const repeat = await a.ask('get_channel_history', { channelId:'room', tag:page.tag }, 'channel_history');
    console.log('WebSocket payload bytes', { startup, first, repeat:a.bytes() - startup - first });
    if (process.argv.includes('--measure')) return;
    if (process.argv.includes('--gifts')) {
      await testGifts(a, fixture, url);
      return;
    }
    assert(a.chats.compact && a.frames.some(f => f.binary));
    assert(!a.frames.some(f => ['my_channels','channel_messages'].includes(f.msg.type)));
    assert.equal(a.chats.channels.find(c => c.id === 'room').last.text, history.at(-1).text);
    assert.equal(page.messages.length, 50);
    assert(repeat.unchanged);
    const older = await a.ask('get_channel_history', { channelId:'room', beforeId:page.beforeId }, 'channel_history');
    assert.equal(older.messages.at(-1).id, 'm949');
    const dm = await a.ask('get_history', { withId:'u1' }, 'history');
    assert.equal(dm.messages.length, 50);
    const b = await login(1);
    const profile = async () => (await b.ask('get_user_info', { userId:'u0' }, 'user_info')).user;
    assert.equal(a.frames[0].msg.user.phone, users[0].phone);
    assert.equal((await profile()).phone, null);
    assert(!JSON.stringify(b.frames).includes(users[0].phone));
    await a.ask('set_phone_visibility', { showPhone:true }, 'phone_visibility');
    assert.equal((await profile()).phone, users[0].phone);
    const search = await b.ask('search_users', { query:'@test0' }, 'search_results');
    const members = await b.ask('get_channel_members', { channelId:'room' }, 'channel_members');
    assert(!JSON.stringify([search,members]).includes(users[0].phone));
    b.send('send_message', { toId:'u0', text:'test update' });
    await b.ask('get_history', { withId:'u0' }, 'history');
    const changed = await a.ask('get_history', { withId:'u1', tag:dm.tag }, 'history');
    assert.equal(changed.messages.at(-1).text, 'test update');
    const legacy = await login(2, false);
    assert(!legacy.frames.some(f => f.binary));
    assert(!JSON.stringify(legacy.frames).includes(users[0].phone));
    const initial = await a.ask('get_star_taps', {}, 'tap_state');
    assert.equal(initial.taps, 0);
    assert.equal(initial.limit, 20_000);
    for (let i = 1; i <= 13; i++) {
      const reply = await a.ask('star_tap', { amount:500, taps:500 }, i === 1 || i === 10 ? 'tap_state' : 'tap_step');
      assert.equal(reply.taps, i);
      assert.equal(reply.reward || 0, i === 10 ? 1 : 0);
      await new Promise(r => setTimeout(r, 105));
    }
    assert.equal((await b.ask('get_star_taps', {}, 'tap_state')).taps, 0);
    for (let i = 0; i < 60; i++) {
      if (JSON.parse(fs.readFileSync(file)).users[0].tapReward?.taps === 13) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(JSON.parse(fs.readFileSync(file)).tapStars, 1);
    await stop();
    await start();
    const restored = await login(0);
    const taps = await restored.ask('get_star_taps', {}, 'tap_state');
    assert.equal(taps.taps, 13);
    assert.equal(taps.balance, initial.balance + 1);
    console.log('OK: taps, balance, account isolation and restart');
    assert.equal(restored.frames[0].msg.user.showPhone, true);
    const viewer = await login(1);
    assert.equal((await viewer.ask('get_user_info', { userId:'u0' }, 'user_info')).user.phone, users[0].phone);
    await restored.ask('set_phone_visibility', { showPhone:false }, 'phone_visibility');
    assert.equal((await viewer.ask('get_user_info', { userId:'u0' }, 'user_info')).user.phone, null);
    assert(viewer.frames.some(f => f.msg.type === 'phone_visibility_changed'));
    if (process.argv.includes('--market')) {
      await viewer.ask('get_velosipe_market', {}, 'velosipe_market');
      await new Promise(r => setTimeout(r, 15500));
      const ticks = client => client.frames.filter(f => f.msg.type === 'velosipe_tick').length;
      assert(ticks(viewer) > 0);
      assert.equal(ticks(restored), 0);
      const count = ticks(viewer);
      viewer.send('leave_velosipe_market');
      await new Promise(r => setTimeout(r, 15500));
      assert.equal(ticks(viewer), count);
      console.log('OK: market open, idle, closed');
    }
    console.log('OK: privacy, restart, compression, paging, refresh, legacy JSON');
  } finally {
    await stop();
    fs.rmSync(dir, { recursive:true, force:true });
  }
}

// node tools/test-sync.js --gifts — все виды подарков, без реальных пользователей и трат.
function giftFixture() {
  const catalog = require('../static/tgnft/catalog.json').gifts;
  const ids = [...Object.keys(catalog), 'heart', 'duck', 'zombie', 'lime', 'facepalm', 'teddy_bear',
    'test_gift_1', 'test_gift_2', 'test_nft', 'test_nft_1', 'Shard_test', 'Test_flower'];
  const gifts = ids.map((giftId, i) => ({ giftId, giftName:giftId, giftPrice:100, ts:1700000000000+i }));
  const old = { giftId:'rolex_watch', isNft:true, nftNumber:100, nftModel:'agent_007', nftModelName:'007', ts:100 };
  return { userStars:{u0:10000}, userGifts:{u0:[...gifts, old]}, channelGifts:{room:[{ ...gifts.find(g => g.giftId === 'teddy_bear'), ts:101 }]} };
}

async function testGifts(a, fixture, wsUrl) {
  const catalog = require('../static/tgnft/catalog.json').gifts;
  const base = wsUrl.replace('ws:', 'http:');
  const own = fixture.userGifts.u0;
  assert.deepEqual(a.chats.unavailableUpgrades, []);
  assert.deepEqual(new Set(own.map(g => g.giftId)), new Set(Object.keys(a.chats.giftStock)));
  for (const g of own.filter(g => !g.isNft)) {
    const { gift:n } = await a.ask('upgrade_to_nft', { giftTs:g.ts }, 'nft_upgraded');
    assert.equal(n.giftId, g.giftId);
    assert(n.nftModelName && n.nftGradientName && n.nftPatternName && n.isNft);
    assert.match(n.nftPatternColor, /^#[0-9a-f]{6}$/i);
    assert.match(n.nftGradient, /^radial-gradient/);
    const c = catalog[g.giftId];
    if (c) {
      assert(c.models.some(m => n.nftModel === 'tg--' + c.c + '--' + m.f));
      assert(c.patterns.some(p => n.nftPattern === (p.c || c.c) + '/' + p.f));
    } else if (g.giftId === 'duck') assert.match(n.nftModel, /duck/);
    else if (g.giftId === 'teddy_bear') assert.match(n.nftModel, /^teddy_/);
    else assert.equal(n.nftModel, g.giftId);
    const model = await fetch(base + '/gifts/' + n.nftModel + '.json');
    assert(model.ok && (await model.json()).layers.length, n.nftModel);
    const pattern = await fetch(base + '/tgnft/' + n.nftPattern.replace('/', '/p/') + '.svg');
    assert(pattern.ok && (await pattern.text()).includes('<svg'), n.nftPattern);
  }
  const ch = await a.ask('upgrade_to_nft', { channelId:'room', giftTs:101 }, 'channel_nft_upgraded');
  assert(ch.gift.nftPattern && ch.gift.nftOwnerChannel && ch.gift.nftModel.startsWith('teddy_'));
  const { gifts } = await a.ask('get_user_gifts', { userId:'u0' }, 'user_gifts');
  assert.deepEqual(gifts.find(g => g.ts === 100), own.at(-1));
  console.log('OK: upgrades, models and patterns for', own.length - 1, 'gift types, channel and legacy NFT');
}
