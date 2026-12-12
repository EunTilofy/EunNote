'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { promisify } = require('node:util');
const express = require('express');

const scrypt = promisify(crypto.scrypt);
const random = () => crypto.randomBytes(32).toString('hex');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const SESSION_SECONDS = 30 * 86400;
const HOUR = 3600000;
const SIDES = ['left', 'right'];
const COOKIE = 'shuji_session';
const USER_FIELDS = 'id, username, name, avatar';

class AccountError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function usernameOf(input) {
  const name = typeof input === 'string' ? input.normalize('NFKC').trim() : '';
  if (!/^[a-zA-Z0-9\p{Script=Han}][a-zA-Z0-9\p{Script=Han}._-]{0,23}$/u.test(name)) {
    throw new AccountError(400, '账号需为 1–24 位汉字、字母、数字或 . _ -，以汉字、字母或数字开头');
  }
  return name;
}

function sessionHash(request) {
  const item = (request.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE + '='));
  const value = item?.slice(COOKIE.length + 1);
  return /^[a-f0-9]{64}$/.test(value) ? digest(value) : null;
}

function legacyData(file) {
  if (!file) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function summarize(record) {
  const { id, matchId, mode, createdAt, startedAt, finishedAt, targetCount, length, roundLimit,
    won, failed, solvedCount, guessesUsed, rank, playerCount, participants, ranking } = record;
  const opponent = record.opponent && { ...record.opponent, avatar: undefined };
  return { id, matchId, mode, createdAt, startedAt: startedAt || createdAt, finishedAt, targetCount,
    length, roundLimit, won, failed, solvedCount, guessesUsed, rank, playerCount, participants, ranking, opponent };
}

function createAccounts({ dataDir, pairFile, basePath = '', secure = true, onLogout = () => {} }) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const legacy = legacyData(pairFile);
  const filename = path.join(dataDir, 'accounts.sqlite');
  const db = new DatabaseSync(filename);
  fs.chmodSync(filename, 0o600);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE NOT NULL, name TEXT NOT NULL,
      avatar TEXT NOT NULL, salt TEXT NOT NULL, password_hash TEXT NOT NULL,
      legacy_side TEXT UNIQUE, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS owner (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), user_id TEXT NOT NULL UNIQUE REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS invitations (
      id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE, legacy_side TEXT, kind TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, used_at INTEGER, revoked_at INTEGER,
      owner_link INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_owner ON sessions(user_id,expires_at);
    CREATE TABLE IF NOT EXISTS histories (
      user_id TEXT NOT NULL REFERENCES users(id), id TEXT NOT NULL, finished_at INTEGER NOT NULL,
      summary TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(user_id,id)
    );
    CREATE INDEX IF NOT EXISTS history_owner ON histories(user_id,finished_at DESC);
  `);
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const readUser = db.prepare('SELECT ' + USER_FIELDS + ' FROM users WHERE id=?');
  const readSession = db.prepare('SELECT ' + USER_FIELDS +
    ' FROM users JOIN sessions ON users.id=sessions.user_id WHERE token_hash=? AND expires_at>?');
  function resolve(request) {
    const hash = sessionHash(request);
    return hash ? readSession.get(hash, Date.now()) || null : null;
  }

  const saveHistory = db.prepare('INSERT INTO histories(user_id,id,finished_at,summary,record) VALUES(?,?,?,?,?) ' +
    'ON CONFLICT(user_id,id) DO NOTHING');
  function saveEntries(entries) {
    for (const { userId, record } of entries) {
      saveHistory.run(userId, record.id, record.finishedAt || record.createdAt || Date.now(),
        JSON.stringify(summarize(record)), JSON.stringify(record));
    }
  }
  function listHistory(userId, offset = 0, limit = 50) {
    const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
    const count = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 100) : 50;
    return db.prepare('SELECT summary FROM histories WHERE user_id=? ORDER BY finished_at DESC,rowid DESC LIMIT ? OFFSET ?')
      .all(userId, count, start).map(row => JSON.parse(row.summary));
  }
  function findHistory(userId, id) {
    const row = db.prepare('SELECT record FROM histories WHERE user_id=? AND id=?').get(userId, id);
    return row ? JSON.parse(row.record) : null;
  }
  function deleteHistory(userId, id) {
    return db.prepare('DELETE FROM histories WHERE user_id=? AND id=?').run(userId, id).changes === 1;
  }
  function updateProfile(userId, { name, avatar }) {
    db.prepare('UPDATE users SET name=?, avatar=? WHERE id=?').run(name, avatar, userId);
    return readUser.get(userId);
  }

  const pending = 'used_at IS NULL AND revoked_at IS NULL AND expires_at>?';
  function invitation(token) {
    const row = typeof token === 'string' && /^[a-f0-9]{64}$/.test(token) &&
      db.prepare('SELECT * FROM invitations WHERE token_hash=? AND ' + pending).get(digest(token), Date.now());
    if (!row) throw new AccountError(410, '链接已失效或已使用，请联系邀请人重新生成');
    return row;
  }
  function legacyAvailable(side) {
    return SIDES.includes(side) && Boolean(legacy.slots?.[side]) &&
      !db.prepare('SELECT 1 FROM users WHERE legacy_side=?').get(side) &&
      !db.prepare('SELECT 1 FROM invitations WHERE legacy_side=? AND ' + pending).get(side, Date.now());
  }
  function issue({ username, kind = 'register', legacySide = null }, ownerLink = false) {
    username = usernameOf(username);
    if (!['register', 'reset'].includes(kind) || (kind === 'reset' && legacySide !== null)) {
      throw new AccountError(400, '邀请类型不正确');
    }
    const existing = db.prepare('SELECT username FROM users WHERE username=?').get(username);
    if (kind === 'register' && existing) throw new AccountError(409, '账号已注册');
    if (kind === 'reset' && !existing) throw new AccountError(404, '找不到该账号');
    if (legacySide !== null && !legacyAvailable(legacySide)) throw new AccountError(409, '旧档案不可用或已分配');
    if (db.prepare('SELECT 1 FROM invitations WHERE username=? AND ' + pending).get(username, Date.now())) {
      throw new AccountError(409, '已有有效链接，请先撤销原链接');
    }
    const token = random();
    const expiresAt = Date.now() + (kind === 'register' ? 72 * HOUR : HOUR / 2);
    username = existing?.username || username;
    db.prepare('INSERT INTO invitations(id,username,legacy_side,kind,token_hash,expires_at,owner_link) VALUES(?,?,?,?,?,?,?)')
      .run(crypto.randomUUID(), username, legacySide, kind, digest(token), expiresAt, Number(ownerLink));
    return { token, expiresAt, username, kind };
  }
  function bootstrapOwner(username) {
    return transaction(() => {
      if (db.prepare('SELECT 1 FROM owner').get()) throw new AccountError(409, '管理员账号已激活');
      db.prepare('UPDATE invitations SET revoked_at=? WHERE owner_link=1 AND used_at IS NULL AND revoked_at IS NULL').run(Date.now());
      return issue({ username }, true);
    });
  }
  function importSide(userId, side) {
    if (db.prepare('SELECT legacy_side FROM users WHERE id=?').get(userId).legacy_side) {
      throw new AccountError(409, '当前账号已经导入过旧档案');
    }
    if (!legacyAvailable(side)) throw new AccountError(409, '旧档案不可用或已分配');
    const slot = legacy.slots[side];
    db.prepare('UPDATE users SET legacy_side=?, name=?, avatar=? WHERE id=?')
      .run(side, slot.name, slot.avatar || '', userId);
    saveEntries((legacy.histories?.[side] || []).map(record => ({ userId, record })));
    return readUser.get(userId);
  }
  function consume(token, salt, passwordHash) {
    // Check after scrypt inside the write transaction. Another client may have won the race.
    const row = invitation(token);
    let userId;
    if (row.kind === 'reset') {
      userId = db.prepare('SELECT id FROM users WHERE username=?').get(row.username).id;
      db.prepare('UPDATE users SET salt=?,password_hash=? WHERE id=?').run(salt, passwordHash, userId);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
    } else {
      const slot = row.legacy_side && legacy.slots?.[row.legacy_side];
      userId = crypto.randomUUID();
      db.prepare('INSERT INTO users(id,username,name,avatar,salt,password_hash,legacy_side,created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(userId, row.username, slot?.name || Array.from(row.username).slice(0, 16).join(''),
          slot?.avatar || '', salt, passwordHash, row.legacy_side, Date.now());
      if (row.owner_link) db.prepare('INSERT INTO owner(singleton,user_id) VALUES(1,?)').run(userId);
      if (row.legacy_side) {
        saveEntries((legacy.histories?.[row.legacy_side] || []).map(record => ({ userId, record })));
      }
    }
    db.prepare('UPDATE invitations SET used_at=? WHERE id=?').run(Date.now(), row.id);
    return userId;
  }
  function adminState(userId) {
    const rows = db.prepare('SELECT id,username,legacy_side AS legacySide,kind,expires_at AS expiresAt,' +
      "CASE WHEN used_at IS NOT NULL THEN 'used' WHEN revoked_at IS NOT NULL THEN 'revoked' " +
      "WHEN expires_at<=? THEN 'expired' ELSE 'pending' END AS status " +
      "FROM invitations ORDER BY rowid DESC").all(Date.now());
    return {
      invitations: rows,
      canImport: !db.prepare('SELECT legacy_side FROM users WHERE id=?').get(userId).legacy_side,
      users: db.prepare('SELECT username,name FROM users ORDER BY created_at DESC').all(),
      legacy: SIDES.filter(side => legacy.slots?.[side]).map(side => ({
        side, name: legacy.slots[side].name, count: legacy.histories?.[side]?.length || 0,
        available: legacyAvailable(side)
      }))
    };
  }

  const cookieOptions = { httpOnly: true, sameSite: 'strict', secure, path: basePath + '/shuji/' };
  const isOwner = user => Boolean(user && db.prepare('SELECT 1 FROM owner WHERE user_id=?').get(user.id));
  function requireOwner(request, _response, next) {
    const user = resolve(request);
    if (!isOwner(user)) throw new AccountError(403, '需要数迹管理员权限');
    request.shujiOwnerId = user.id;
    next();
  }
  function startSession(request, response, getUserId) {
    const token = random();
    const previous = sessionHash(request);
    const user = transaction(() => {
      const userId = getUserId();
      db.prepare('DELETE FROM sessions WHERE token_hash=? OR expires_at<=?').run(previous, Date.now());
      db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)')
        .run(digest(token), userId, Date.now() + SESSION_SECONDS * 1000);
      return readUser.get(userId);
    });
    response.cookie(COOKIE, token, { ...cookieOptions, maxAge: SESSION_SECONDS * 1000 });
    onLogout(request);
    response.json({ user, admin: isOwner(user) });
  }

  // Constrain both memory used by concurrent scrypt calls and online guesses.
  let hashing = 0;
  const waiting = [];
  const failures = new Map();
  const dummySalt = random();
  async function derive(password, salt) {
    const length = typeof password === 'string' ? Array.from(password).length : 0;
    if (length < 8 || length > 128 || !password.trim()) {
      throw new AccountError(400, '密码需要 8–128 个字符');
    }
    // A whole room may sign in at once. Limit native memory without turning away
    // the fourth player; each finishing worker passes its slot directly to the FIFO.
    if (waiting.length >= 30) throw new AccountError(429, '当前登录人数较多，请稍后再试');
    if (hashing < 3) hashing += 1;
    else await new Promise(resolve => waiting.push(resolve));
    try {
      const key = await scrypt(password, salt, 32, { N: 32768, r: 8, p: 2, maxmem: 64 * 1024 * 1024 });
      return key.toString('hex');
    } finally {
      if (waiting.length) waiting.shift()();
      else hashing -= 1;
    }
  }
  const router = express.Router();
  router.use(['/account', '/admin'], (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.method !== 'DELETE' && !req.is('application/json')) {
      return res.status(415).json({ error: '请提交 JSON 格式的数据' });
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') return res.status(403).json({ error: '请在数迹页面操作' });
    next();
  });
  router.use('/admin', requireOwner);
  router.get('/admin/invitations', (req, res) => res.json(adminState(req.shujiOwnerId)));
  router.post('/account/import', requireOwner, (req, res) => {
    const user = transaction(() => importSide(req.shujiOwnerId, req.body?.legacySide));
    res.json({ user, admin: true });
  });
  router.post('/admin/invitations', (req, res) => res.json(transaction(() => issue(req.body || {}))));
  router.delete('/admin/invitations/:id', (req, res) => {
    const result = db.prepare('UPDATE invitations SET revoked_at=? WHERE id=? AND ' + pending)
      .run(Date.now(), req.params.id, Date.now());
    if (!result.changes) throw new AccountError(404, '链接已失效或不存在');
    res.json({ ok: true });
  });
  router.get('/account', (req, res) => {
    const user = resolve(req);
    res.json({ user, admin: isOwner(user) });
  });
  // Only these endpoints accept unauthenticated credentials. Share an IP budget for
  // bad links and bad passwords, without blocking successful logins behind one NAT.
  router.post(['/account/login', '/account/register', '/account/invitation'], (req, res, next) => {
    const ip = req.get('x-forwarded-for') || req.socket.remoteAddress;
    const now = Date.now();
    if (failures.size >= 10000) {
      for (const [address, item] of failures) if (item.until <= now) failures.delete(address);
    }
    let attempts = failures.get(ip);
    if (!attempts) {
      if (failures.size >= 10000) throw new AccountError(429, '请稍后再试');
      attempts = { count: 0, until: now + HOUR / 4 };
      failures.set(ip, attempts);
    }
    if (attempts.until <= now) {
      attempts.count = 0;
      attempts.until = now + HOUR / 4;
    }
    if (attempts.count >= 12) throw new AccountError(429, '尝试过多，请在 15 分钟后重试');
    res.once('finish', () => {
      if (res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 429) attempts.count += 1;
    });
    next();
  });
  router.post('/account/invitation', (req, res) => {
    const { username, kind, expires_at: expiresAt } = invitation(req.body?.token);
    res.json({ username, kind, expiresAt });
  });
  router.post('/account/register', async (req, res) => {
    const { token, password } = req.body || {};
    invitation(token);
    const salt = random();
    const passwordHash = await derive(password, salt);
    startSession(req, res, () => consume(token, salt, passwordHash));
  });
  router.post('/account/login', async (req, res) => {
    const username = usernameOf(req.body?.username);
    const row = db.prepare('SELECT id,salt,password_hash FROM users WHERE username=?').get(username);
    const hash = await derive(req.body.password, row?.salt || dummySalt);
    if (!row || !crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(row.password_hash, 'hex')) ||
        !db.prepare('SELECT 1 FROM users WHERE id=? AND salt=?').get(row.id, row.salt)) {
      throw new AccountError(401, '账号或密码不正确');
    }
    startSession(req, res, () => row.id);
  });
  router.post('/account/logout', (req, res) => {
    db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sessionHash(req));
    res.clearCookie(COOKIE, cookieOptions);
    onLogout(req);
    res.json({ ok: true });
  });
  router.use((error, _req, res, _next) => {
    if (error instanceof AccountError) return res.status(error.status).json({ error: error.message });
    console.error('Shuji account request failed:', error.code || error.name);
    res.status(500).json({ error: '暂时无法处理账号请求，请稍后再试' });
  });
  return { router, bootstrapOwner, resolve, updateProfile, addHistories: entries => transaction(() => saveEntries(entries)),
    listHistory, findHistory, deleteHistory, close: () => db.close() };
}

module.exports = { createAccounts };
