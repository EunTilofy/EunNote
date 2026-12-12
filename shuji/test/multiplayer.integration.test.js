'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { io } = require('socket.io-client');
const { createAccounts } = require('../src/accounts');

const config = { targetCount: 1, length: 3, roundLimit: 4 };
const credentials = room => ({ code: room.code, token: room.viewer.token });
const emit = (socket, event, payload = {}) => socket.timeout(3000).emitWithAck(event, payload);

async function successful(socket, event, payload) {
  const reply = await emit(socket, event, payload);
  assert.equal(reply.ok, true, event + ': ' + reply.error);
  return reply;
}

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuji-accounts-'));
  const db = createAccounts({ dataDir: dir });
  const ownerInvite = db.bootstrapOwner('管理员');
  db.close();
  const key = 'test-only-gateway';
  const keyFile = path.join(dir, 'key');
  fs.writeFileSync(keyFile, key);
  const sockets = [];
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  await once(probe, 'close');
  const base = 'http://127.0.0.1:' + port;
  let child;
  const start = async () => {
    child = spawn(process.execPath, ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        HOST: '127.0.0.1', PORT: String(port), FUNCTION_KEY_FILE: keyFile,
        SHUJI_DATA_DIR: dir, PAIR_FILE: path.join(dir, 'pair.json'),
        REQUIRE_FUNCTION_ACCESS: '1', SHUJI_RECONNECT_MS: '600'
      },
      stdio: ['ignore', 'pipe', 'inherit']
    });
    await Promise.race([
      once(child.stdout, 'data'),
      once(child, 'exit').then(() => { throw new Error('Server exited before launch'); })
    ]);
  };
  const stop = async () => {
    sockets.forEach(s => s.close());
    if (child?.exitCode === null && !child.signalCode) {
      child.kill();
      await once(child, 'exit');
    }
  };
  t.after(async () => {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await start();
  const headers = cookie => ({ 'x-eunnote-gateway-key': key, Cookie: cookie || '' });
  const post = async (endpoint, body, cookie) => {
    const response = await fetch(base + '/api/' + endpoint, {
      method: 'POST', headers: { ...headers(cookie), 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const reply = await response.json();
    assert.ok(response.ok, endpoint + ': ' + reply.error);
    return { ...reply, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const connect = async cookie => {
    const socket = io(base, {
      transports: ['websocket'], extraHeaders: headers(cookie), forceNew: true,
      reconnection: false, timeout: 2500, autoConnect: false
    });
    sockets.push(socket);
    return new Promise((resolve, reject) => {
      socket.once('connect', () => resolve(socket));
      socket.once('connect_error', reject);
      socket.connect();
    });
  };
  const register = token => post('account/register', { token, password: 'test-passphrase' });
  const owner = await register(ownerInvite.token);
  const invite = async username => {
    const { token } = await post('admin/invitations', { username, kind: 'register' }, owner.cookie);
    return register(token);
  };
  return { connect, invite, post, owner, base, headers, start, stop };
}

test('three accounts play on one IP, with seat ownership, concealed guesses and private durable history', { timeout: 20_000 }, async t => {
  const { connect, invite, owner, base, headers, stop, start, post } = await fixture(t);
  await assert.rejects(connect(''), error => error.data?.code === 'AUTH_REQUIRED');
  assert.equal((await fetch(base + '/api/account', { headers: { Cookie: owner.cookie } })).status, 401);
  const guest = await invite('访客一');
  const third = await invite('访客二');
  const host = await connect(owner.cookie);
  const peer = await connect(guest.cookie);
  const player = await connect(third.cookie);
  const avatar = 'data:image/png;base64,iVBORw0KGgo=';
  await successful(host, 'account:profile', { name: '主场', avatar });
  const created = (await successful(host, 'room:create', config)).room;
  assert.match(created.code, /^[A-Z0-9]{6}$/);
  assert.equal(created.viewer.name, '主场');
  assert.equal((await emit(host, 'room:start', credentials(created))).ok, false);
  const otherLogin = await post('account/login', { username: owner.user.username, password: 'test-passphrase' });
  const duplicate = await connect(otherLogin.cookie);
  assert.equal((await successful(host, 'account:get')).activeRoom.code, created.code,
    'A login on a second device must not drop the original session or take its seat');
  assert.equal((await emit(duplicate, 'room:join', { code: created.code })).ok, false);
  assert.equal((await emit(duplicate, 'game:solo', config)).ok, false);
  const joined = (await successful(peer, 'room:join', { code: created.code.toLowerCase(), name: '伪造名字' })).room;
  assert.equal(joined.viewer.name, guest.user.name);
  assert.equal((await emit(peer, 'room:start', credentials(joined))).ok, false);
  assert.equal((await emit(peer, 'room:start', credentials(created))).ok, false);
  assert.equal((await emit(player, 'room:resume', credentials(created))).ok, false);
  const url = base + created.viewer.avatar.replace(/^\/shuji/, '');
  assert.equal((await fetch(url, { headers: headers(third.cookie) })).status, 404);
  assert.equal((await fetch(url, { headers: headers(guest.cookie) })).status, 200);
  const other = (await successful(player, 'room:join', { code: created.code })).room;
  assert.equal(other.players.length, 3);
  await successful(host, 'room:start', credentials(created));
  assert.equal((await emit(peer, 'game:guess', { ...credentials(created), guess: '001' })).ok, false);
  const nextRoom = once(host, 'room:update');
  await successful(peer, 'game:guess', { ...credentials(joined), guess: '001' });
  const [progress] = await nextRoom;
  assert.equal(progress.status, 'playing');
  assert.equal(progress.secrets, undefined);
  const visible = progress.players.find(p => p.id === joined.viewerId);
  assert.equal(visible.guessesUsed, 1);
  assert.equal(visible.guesses, undefined);
  assert.equal(visible.token, undefined);
  const takeover = once(host, 'room:replaced');
  const resumed = (await successful(duplicate, 'room:resume', { code: created.code })).room;
  await takeover;
  assert.notEqual(resumed.viewer.token, created.viewer.token);
  assert.equal((await emit(host, 'room:leave', credentials(created))).ok, false);
  assert.equal((await emit(host, 'game:guess', { ...credentials(resumed), guess: '002' })).ok, false);
  await successful(duplicate, 'room:leave', credentials(resumed));
  await successful(player, 'room:leave', credentials(other));
  if (!visible.finishedAt) {
    assert.equal((await successful(host, 'history:list')).records.length, 0);
    const finished = once(peer, 'room:update');
    const result = await successful(peer, 'game:guess', { ...credentials(joined), guess: '001' });
    await finished;
    assert.equal(result.result.finished, false);
    await successful(peer, 'game:guess', { ...credentials(joined), guess: '001' });
    const final = once(peer, 'room:update');
    await successful(peer, 'game:guess', { ...credentials(joined), guess: '001' });
    const [end] = await final;
    assert.equal(end.status, 'finished');
    assert.ok(end.secrets.length);
    assert.ok(end.players.every(p => Array.isArray(p.guesses)));
  }
  const histories = await Promise.all([peer, host, player].map(s => successful(s, 'history:list')));
  const records = histories.map(h => h.records[0]);
  assert.equal(new Set(records.map(r => r.id)).size, 3);
  assert.equal(new Set(records.map(r => r.matchId)).size, 1);
  assert.equal(records[0].rank, 1);
  assert.equal(records[0].playerCount, 3);
  assert.equal(records[1].failed, true);
  assert.equal(records[0].secrets, undefined);
  for (const event of ['history:get', 'history:replay', 'history:delete']) {
    assert.equal((await emit(host, event, { owner: guest.user.id, id: records[0].id })).ok, false);
  }
  const { record } = await successful(peer, 'history:get', { id: records[0].id });
  assert.equal(record.participants.length, 3);
  assert.equal(record.player.guesses[0].value, '001');
  assert.equal(record.mode, 'multi');
  assert.equal(record.player.token, undefined);
  assert.equal(record.player.userId, undefined);
  assert.equal(record.participants[0].name, guest.user.name);
  await stop();
  await start();
  const again = await connect(guest.cookie);
  assert.deepEqual((await successful(again, 'history:get', { id: record.id })).record, record);
  const replay = (await successful(again, 'history:replay', { id: record.id })).room;
  assert.equal(replay.mode, 'solo');
  const solve = await successful(again, 'game:guess', { ...credentials(replay), guess: record.secrets[0] });
  assert.equal(solve.result.won, true);
  const recent = await successful(again, 'history:list', { offset: 0, limit: 1 });
  assert.equal(recent.hasMore, true);
  assert.equal(recent.records[0].mode, 'solo');
  const earlier = await successful(again, 'history:list', { offset: 1, limit: 1 });
  assert.equal(earlier.hasMore, false);
  assert.equal(earlier.records[0].id, record.id);
  await successful(again, 'history:delete', { id: record.id });
  assert.equal((await successful(again, 'history:list')).records.length, 1);
  const expired = once(again, 'account:expired');
  await post('account/logout', {}, guest.cookie);
  await expired;
  await assert.rejects(connect(guest.cookie), error => error.data?.code === 'AUTH_REQUIRED');
});

test('lobby host transfer and disconnected seat recovery in play, with abandoned matches recorded', { timeout: 15_000 }, async t => {
  const { owner, invite, connect } = await fixture(t);
  const guest = await invite('同桌');
  const first = await connect(owner.cookie);
  const second = await connect(guest.cookie);
  // One guess cannot solve two distinct targets before the disconnect.
  const room = (await successful(first, 'room:create', { ...config, targetCount: 2 })).room;
  const guestRoom = (await successful(second, 'room:join', { code: room.code })).room;
  const transfer = once(second, 'room:update');
  await successful(first, 'room:leave', credentials(room));
  assert.equal((await transfer)[0].hostId, guestRoom.viewerId);
  const rejoined = (await successful(first, 'room:join', { code: room.code })).room;
  await successful(second, 'room:start', credentials(guestRoom));
  await successful(first, 'game:guess', { ...credentials(rejoined), guess: '333' });
  first.close();
  const next = await connect(owner.cookie);
  const active = (await successful(next, 'account:get')).activeRoom;
  assert.equal(active.code, room.code);
  const resumed = (await successful(next, 'room:resume', { code: active.code })).room;
  assert.equal(resumed.viewer.guesses[0].value, '333');
  await successful(next, 'room:leave', credentials(resumed));
  second.close();
  await delay(950);
  const check = await connect(guest.cookie);
  const record = (await successful(check, 'history:list')).records[0];
  assert.equal(record.failed, true);
  assert.equal((await successful(check, 'account:get')).activeRoom, null);
  const solo = (await successful(check, 'game:solo', config)).room;
  await successful(check, 'room:leave', credentials(solo));
  const records = (await successful(check, 'history:list')).records;
  assert.equal(records.length, 2);
  assert.equal(records[0].mode, 'solo');
  assert.equal(records[0].failed, true);
});
