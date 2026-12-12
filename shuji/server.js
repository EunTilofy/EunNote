'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { Server } = require('socket.io');
const { createAccounts } = require('./src/accounts');
const {
  calculateRoundLimit, createPlayer, generateSecrets, playerRank, publicPlayer,
  submitGuess, validateConfig, validateRoundLimit
} = require('./src/game');

const PORT = Number(process.env.PORT) || 6357;
const HOST = process.env.HOST || '127.0.0.1';
const dataDir = process.env.SHUJI_DATA_DIR || path.join(__dirname, 'data');
const pairFile = process.env.PAIR_FILE || path.join(dataDir, 'pair.json');
const REQUIRE_FUNCTION_ACCESS = process.env.REQUIRE_FUNCTION_ACCESS === '1';
const functionKey = process.env.FUNCTION_KEY_FILE
  ? fs.readFileSync(process.env.FUNCTION_KEY_FILE, 'utf8').trim() : '';
if (REQUIRE_FUNCTION_ACCESS && !functionKey) throw new Error('Missing gateway key');
const publicBasePath = (process.env.PUBLIC_BASE_PATH || '').replace(/\/$/, '');
if (publicBasePath && !/^\/[a-zA-Z0-9_-]+$/.test(publicBasePath)) throw new Error('Invalid PUBLIC_BASE_PATH');
const reconnectMs = Math.max(100, Number(process.env.SHUJI_RECONNECT_MS) || 60_000);
const rooms = new Map();
// Exactly one active seat per account. A lobby/board token alone never grants access.
const activeSeats = new Map();

function validGateway(request) {
  const remote = String(request.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const actual = Buffer.from(request.headers['x-eunnote-gateway-key'] || '');
  const expected = Buffer.from(functionKey);
  return ['127.0.0.1', '::1'].includes(remote) && expected.length > 0 &&
    actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 1024 * 1024,
  allowRequest: (req, done) => done(null, !REQUIRE_FUNCTION_ACCESS || validGateway(req))
});
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const accounts = createAccounts({
  dataDir, pairFile, basePath: publicBasePath,
  secure: REQUIRE_FUNCTION_ACCESS || Boolean(process.env.PUBLIC_ORIGIN?.startsWith('https://')),
  onLogout: expireSessions
});

app.disable('x-powered-by');
app.use((req, res, next) => {
  if (REQUIRE_FUNCTION_ACCESS && req.path !== '/api/health' && !validGateway(req)) {
    return res.status(401).json({ error: '请通过数迹入口访问。' });
  }
  next();
});
app.use(express.json({ limit: '16kb' }));
app.use('/api', accounts.router);
app.get('/api/health', (_req, res) => res.json({ ok: true }));

// Keep uploaded avatars out of frequent broadcasts and stored match records.
app.get('/api/rooms/:code/avatars/:playerId', (req, res) => {
  const user = accounts.resolve(req);
  const room = rooms.get(req.params.code);
  const player = room?.players.get(req.params.playerId);
  if (!user || !player?.avatar || ![...room.players.values()].some(p => p.userId === user.id)) {
    return res.sendStatus(404);
  }
  const match = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(player.avatar);
  if (!match) return res.sendStatus(404);
  res.set('Cache-Control', 'private, max-age=300');
  res.type('image/' + match[1]).send(Buffer.from(match[2], 'base64'));
});
const indexPage = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8')
  .replace(/(\b(?:href|src)=")\/(?!\/)/g, '$1' + publicBasePath + '/');
app.get(['/', '/index.html'], (_req, res) => res.type('html').send(indexPage));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

function cleanName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!name || name.length > 24) throw new Error('昵称需要为 1 到 24 个字符');
  return name;
}

function cleanAvatar(value) {
  if (value === '') return '';
  if (typeof value !== 'string') throw new Error('头像格式不正确');
  const match = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw new Error('头像仅支持 PNG、JPG、GIF 或 WebP');
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > 512 * 1024) throw new Error('头像不能超过 512 KB');
  const signatures = {
    png: bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    jpeg: bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
    gif: ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')),
    webp: bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  };
  if (!signatures[match[1]]) throw new Error('头像图片内容无效');
  return value;
}

function randomId(bytes = 12) {
  return crypto.randomBytes(bytes).toString('hex');
}

function createRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) code += alphabet[crypto.randomInt(alphabet.length)];
    if (!rooms.has(code)) return code;
  }
  throw new Error('暂时无法创建房间，请稍后再试');
}

function roomPlayer(room, player, reveal) {
  const data = publicPlayer(player, reveal);
  data.avatar = player.avatar
    ? publicBasePath + '/shuji/api/rooms/' + room.code + '/avatars/' + player.id + '?v=' + player.avatarVersion
    : '';
  return data;
}

function serializeRoom(room, viewer) {
  const reveal = room.status === 'finished';
  return {
    code: room.code, mode: room.mode, status: room.status, hostId: room.hostId,
    targetCount: room.targetCount, length: room.length, roundLimit: room.roundLimit,
    createdAt: room.createdAt, startedAt: room.startedAt, finishedAt: room.finishedAt,
    viewerId: viewer.id, viewer: { ...roomPlayer(room, viewer, true), token: viewer.token },
    players: playerRank(room.players.values()).map(p => roomPlayer(room, p, reveal || p === viewer)),
    secrets: reveal ? room.secrets : undefined
  };
}

function emitRoom(room) {
  for (const player of room.players.values()) {
    if (player.socketId) io.to(player.socketId).emit('room:update', serializeRoom(room, player));
  }
}

function releaseSeat(player) {
  if (activeSeats.get(player.userId)?.player === player) activeSeats.delete(player.userId);
  clearTimeout(player.disconnectTimer);
  player.disconnectTimer = null;
}

function saveRoomHistory(room) {
  const players = playerRank(room.players.values());
  const participants = players.map((p, index) => ({
    name: p.name, rank: index + 1, solvedCount: p.solved.filter(Boolean).length,
    guessesUsed: p.guesses.length, won: p.solved.every(Boolean), failed: p.failed
  }));
  const entries = players.map((p, index) => ({
    userId: p.userId,
    record: {
      id: randomId(), matchId: room.matchId, mode: room.mode,
      createdAt: room.createdAt, startedAt: room.startedAt, finishedAt: room.finishedAt,
      targetCount: room.targetCount, length: room.length, roundLimit: room.roundLimit,
      playerCount: players.length, rank: index + 1, participants,
      won: participants[index].won, failed: p.failed,
      solvedCount: participants[index].solvedCount, guessesUsed: p.guesses.length,
      secrets: room.secrets, player: { ...publicPlayer(p, true), avatar: '' }
    }
  }));
  accounts.addHistories(entries);
  for (const p of players) io.to('account:' + p.userId).emit('history:update');
}

function maybeFinishRoom(room) {
  if (room.status !== 'playing' || ![...room.players.values()].every(p => p.finishedAt)) return;
  room.finishedAt = Date.now();
  saveRoomHistory(room);
  room.status = 'finished';
  for (const player of room.players.values()) releaseSeat(player);
  // Keep result boards and their avatar URLs available briefly, not active seats.
  setTimeout(() => {
    if (rooms.get(room.code) === room) rooms.delete(room.code);
  }, 300_000).unref();
}

function requireFreeSeat(user) {
  if (activeSeats.has(user.id)) throw new Error('你还有一局游戏，请先返回或退出那一局');
}

function attachPlayer(room, player, socket) {
  if (player.socketId && player.socketId !== socket.id) {
    io.to(player.socketId).emit('room:replaced', { code: room.code });
  }
  clearTimeout(player.disconnectTimer);
  player.disconnectTimer = null;
  player.socketId = socket.id;
  player.connected = true;
  player.token = randomId();
  activeSeats.set(player.userId, { room, player });
}

function addPlayer(room, user, socket) {
  requireFreeSeat(user);
  if (room.status !== 'lobby') throw new Error('游戏已经开始，无法加入');
  if (room.players.size >= 30) throw new Error('房间人数已满');
  const player = createPlayer(randomId(8), user.name, room.targetCount);
  player.userId = user.id;
  player.avatar = user.avatar;
  player.avatarVersion = 0;
  room.players.set(player.id, player);
  attachPlayer(room, player, socket);
  return player;
}

function startRoom(room) {
  room.status = 'playing';
  room.startedAt = Date.now();
}

function createRoom(user, socket, config, mode, secrets = null) {
  requireFreeSeat(user);
  const targetCount = Number(config.targetCount);
  const length = Number(config.length);
  validateConfig(targetCount, length);
  const roundLimit = Number(config.roundLimit ?? calculateRoundLimit(targetCount, length));
  validateRoundLimit(roundLimit);
  const room = {
    code: mode === 'solo' ? 'SOLO-' + randomId(12).toUpperCase() : createRoomCode(),
    mode, targetCount, length, roundLimit, status: 'lobby', players: new Map(),
    secrets: secrets || generateSecrets(targetCount, length), matchId: randomId(),
    createdAt: Date.now(), startedAt: null, finishedAt: null
  };
  const player = addPlayer(room, user, socket);
  room.hostId = player.id;
  if (mode === 'solo') startRoom(room);
  rooms.set(room.code, room);
  return { room: serializeRoom(room, player) };
}

function leaveRoom(room, player) {
  releaseSeat(player);
  player.connected = false;
  player.socketId = null;
  if (room.status === 'lobby') {
    room.players.delete(player.id);
    if (room.hostId === player.id) room.hostId = room.players.keys().next().value;
    if (!room.players.size) rooms.delete(room.code);
  } else if (room.status === 'playing' && !player.finishedAt) {
    player.failed = true;
    player.finishedAt = Date.now();
    maybeFinishRoom(room);
  }
  if (rooms.has(room.code)) emitRoom(room);
}

function disconnectPlayer(socket) {
  const seat = activeSeats.get(socket.data.userId);
  if (!seat || seat.player.socketId !== socket.id) return;
  const { room, player } = seat;
  player.socketId = null;
  player.connected = false;
  player.disconnectTimer = setTimeout(() => {
    if (!player.connected && room.status !== 'finished') leaveRoom(room, player);
  }, reconnectMs);
  player.disconnectTimer.unref();
  emitRoom(room);
}

function getCode(payload) {
  return String(payload.code || '').trim().toUpperCase();
}

function verifiedSeat(socket, payload) {
  const seat = activeSeats.get(socket.data.userId);
  if (!seat || seat.room.code !== getCode(payload) || seat.player.socketId !== socket.id ||
      seat.player.token !== payload.token) throw new Error('房间验证失败，请重新进入');
  return seat;
}

function expireSessions() {
  for (const socket of io.sockets.sockets.values()) {
    if (accounts.resolve(socket.request)?.id !== socket.data.userId) {
      socket.emit('account:expired');
      socket.disconnect(true);
    }
  }
}
setInterval(expireSessions, 60_000).unref();

io.use((socket, next) => {
  const user = accounts.resolve(socket.request);
  if (!user) {
    const error = new Error('请先登录数迹');
    error.data = { code: 'AUTH_REQUIRED' };
    return next(error);
  }
  socket.data.userId = user.id;
  next();
});

io.on('connection', socket => {
  const userId = socket.data.userId;
  socket.join('account:' + userId);
  let period = Date.now();
  let requests = 0;
  function on(event, action) {
    socket.on(event, (payload, callback) => {
      if (typeof callback !== 'function') return;
      try {
        if (Date.now() - period >= 10_000) {
          requests = 0;
          period = Date.now();
        }
        if (++requests > 100) throw new Error('操作过于频繁，请稍后再试');
        const user = accounts.resolve(socket.request);
        if (user?.id !== userId) {
          callback({ ok: false, error: '请重新登录数迹' });
          socket.emit('account:expired');
          socket.disconnect(true);
          return;
        }
        const result = action(payload || {}, user);
        callback({ ok: true, ...result });
      } catch (error) {
        const message = error.code ? '暂时无法处理，请稍后再试' : error.message;
        callback({ ok: false, error: message || '操作失败' });
      }
    });
  }

  on('account:get', (_payload, user) => {
    const room = activeSeats.get(userId)?.room;
    return { user, activeRoom: room ? { code: room.code, mode: room.mode, status: room.status } : null };
  });
  on('account:profile', (payload, user) => {
    const name = cleanName(payload.name);
    const avatar = cleanAvatar(payload.avatar ?? user.avatar ?? '');
    const profile = accounts.updateProfile(userId, { name, avatar });
    const seat = activeSeats.get(userId);
    if (seat) {
      Object.assign(seat.player, { name, avatar });
      seat.player.avatarVersion++;
      emitRoom(seat.room);
    }
    return { user: profile };
  });
  on('history:list', payload => {
    const offset = Number(payload.offset ?? 0);
    const limit = Number(payload.limit ?? 20);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new Error('页码无效');
    }
    const records = accounts.listHistory(userId, offset, limit + 1);
    return { records: records.slice(0, limit), hasMore: records.length > limit };
  });
  function ownHistory(payload) {
    const record = accounts.findHistory(userId, String(payload.id || ''));
    if (!record) throw new Error('找不到这局记录');
    return record;
  }
  on('history:get', payload => ({ record: ownHistory(payload) }));
  on('history:delete', payload => {
    if (!accounts.deleteHistory(userId, String(payload.id || ''))) throw new Error('找不到这局记录');
    io.to('account:' + userId).emit('history:update');
  });
  on('history:replay', (payload, user) => {
    const record = ownHistory(payload);
    if (!Array.isArray(record.secrets) || record.secrets.length !== record.targetCount ||
        !record.secrets.every(s => typeof s === 'string' && s.length === record.length && /^\d+$/.test(s))) {
      throw new Error('这局记录无法重玩');
    }
    return createRoom(user, socket, record, 'solo', record.secrets);
  });
  on('game:solo', (payload, user) => createRoom(user, socket, payload, 'solo'));
  on('room:create', (payload, user) => createRoom(user, socket, payload, 'multi'));
  on('room:join', (payload, user) => {
    const room = rooms.get(getCode(payload));
    if (!room || room.mode !== 'multi') throw new Error('房间不存在或已失效');
    const player = addPlayer(room, user, socket);
    emitRoom(room);
    return { room: serializeRoom(room, player) };
  });
  on('room:resume', payload => {
    const seat = activeSeats.get(userId);
    if (!seat || seat.room.code !== getCode(payload)) throw new Error('没有可恢复的对局');
    attachPlayer(seat.room, seat.player, socket);
    emitRoom(seat.room);
    return { room: serializeRoom(seat.room, seat.player) };
  });
  on('room:start', payload => {
    const { room, player } = verifiedSeat(socket, payload);
    if (room.hostId !== player.id) throw new Error('只有房主可以开始');
    if (room.status !== 'lobby') throw new Error('游戏已经开始');
    if (room.players.size < 2) throw new Error('至少需要两位玩家');
    if ([...room.players.values()].some(p => !p.connected)) throw new Error('有玩家正在重新连接，请稍候');
    startRoom(room);
    emitRoom(room);
  });
  on('game:guess', payload => {
    const { room, player } = verifiedSeat(socket, payload);
    const result = submitGuess(room, player, String(payload.guess || ''));
    maybeFinishRoom(room);
    emitRoom(room);
    return { result };
  });
  on('room:leave', payload => {
    const room = rooms.get(getCode(payload));
    if (room?.status === 'finished' && [...room.players.values()].some(p => p.userId === userId)) return;
    const seat = verifiedSeat(socket, payload);
    leaveRoom(seat.room, seat.player);
  });
  socket.on('disconnect', () => disconnectPlayer(socket));
});

setInterval(() => {
  const deadline = Date.now() - 12 * 60 * 60 * 1000;
  for (const room of rooms.values()) {
    if (room.status === 'finished' || room.createdAt >= deadline) continue;
    for (const player of room.players.values()) {
      if (room.status === 'playing' && !player.finishedAt) {
        player.failed = true;
        player.finishedAt = Date.now();
      }
      if (room.status === 'lobby') {
        releaseSeat(player);
        if (player.socketId) io.to(player.socketId).emit('room:replaced', { code: room.code });
      }
    }
    if (room.status === 'lobby') rooms.delete(room.code);
    else {
      maybeFinishRoom(room);
      emitRoom(room);
    }
  }
}, 60_000).unref();

server.listen(PORT, HOST, () => {
  console.log('数迹已启动：http://' + HOST + ':' + PORT);
});
