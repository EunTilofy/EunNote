'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const { createAccounts } = require('../src/accounts');

const password = 'Tests-only!48';
const record = id => ({
  id, targetCount: 1, length: 3, roundLimit: 4, finishedAt: 12345, mode: 'multi',
  rank: 2, playerCount: 5, guessesUsed: 1, solvedCount: 1, won: true,
  player: { guesses: [{ value: '007' }] }, secrets: ['007']
});

async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuji-account-'));
  const pairFile = path.join(dataDir, 'pair.json');
  const legacy = JSON.stringify({
    slots: { left: { name: '旧左', avatar: 'example-avatar' }, right: { name: '旧右' } },
    histories: { left: [record('old-left')], right: [record('old-right')] }
  });
  fs.writeFileSync(pairFile, legacy);
  const accounts = createAccounts({ dataDir, pairFile, basePath: '/test', secure: true });
  const app = express();
  app.use(express.json(), accounts.router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    accounts.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  async function request(route, { body, cookie, method = body ? 'POST' : 'GET', headers = {} } = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + route, {
      method,
      headers: { 'Content-Type': 'application/json', cookie: cookie || '', ...headers },
      body: body ? JSON.stringify(body) : undefined
    });
    const setCookie = response.headers.get('set-cookie');
    return { status: response.status, json: await response.json(), setCookie, cookie: setCookie?.split(';')[0] };
  }
  function activate(token, overrides) {
    return request('/account/register', { body: { token, password, ...overrides } });
  }
  async function owner() {
    return activate(accounts.bootstrapOwner('EunTilofy').token);
  }
  const issue = (cookie, username, legacySide = null, kind = 'register') =>
    request('/admin/invitations', { cookie, body: { username, legacySide, kind } });
  return { dataDir, pairFile, legacy, request, accounts, activate, owner, issue };
}

test('offline bootstrap is single-use and owner privileges come only from a valid game session', async t => {
  const { dataDir, accounts, activate, owner, request, issue } = await fixture(t);
  const obsolete = accounts.bootstrapOwner('先前账号').token;
  const admin = await owner();
  assert.equal((await activate(obsolete)).status, 410);
  assert.equal(admin.json.admin, true);
  assert.match(admin.setCookie, /^shuji_session=[a-f0-9]{64};/);
  assert.match(admin.setCookie, /HttpOnly/);
  assert.match(admin.setCookie, /Secure/);
  assert.match(admin.setCookie, /SameSite=Strict/);
  assert.match(admin.setCookie, /Path=\/test\/shuji\//);
  assert.throws(() => accounts.bootstrapOwner('Other'), /已激活/);
  const noteOnly = { cookie: 'note_session=' + 'a'.repeat(64), headers: { 'x-eunnote-admin': '1' } };
  assert.deepEqual((await request('/account', noteOnly)).json, { user: null, admin: false });
  assert.equal((await request('/admin/invitations', noteOnly)).status, 403);
  assert.equal((await issue(admin.cookie, 'eUnTiLoFy')).status, 409);
  const invite = await issue(admin.cookie, '玩家_A');
  const guest = await activate(invite.json.token, { username: '管理员', admin: true, owner_link: 1, legacySide: 'right' });
  assert.equal(guest.json.user.username, '玩家_A');
  assert.equal(guest.json.admin, false);
  assert.equal((await issue(guest.cookie, 'other')).status, 403);
  assert.equal((await request('/account/import', { cookie: guest.cookie, body: { legacySide: 'right' } })).status, 403);
  assert.deepEqual(accounts.listHistory(guest.json.user.id), []);
  assert.equal((await activate(invite.json.token)).status, 410);
  const adminList = await request('/admin/invitations', { cookie: admin.cookie });
  assert.ok(!JSON.stringify(adminList.json).includes(invite.json.token));
  const file = path.join(dataDir, 'accounts.sqlite');
  const bytes = fs.readFileSync(file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const secret of [password, invite.json.token, guest.cookie.split('=')[1]]) assert.ok(!bytes.includes(secret));
});

test('revocation and expiry release reserved names and legacy slots, double redemption has one winner', async t => {
  const { dataDir, owner, issue, request, activate } = await fixture(t);
  const { cookie } = await owner();
  const first = await issue(cookie, '小明', 'left');
  assert.equal((await issue(cookie, '小明')).status, 409);
  assert.equal((await issue(cookie, '别人', 'left')).status, 409);
  const state = (await request('/admin/invitations', { cookie })).json;
  const id = state.invitations.find(item => item.username === '小明').id;
  assert.equal((await request('/admin/invitations/' + id, { cookie, method: 'DELETE' })).status, 200);
  assert.equal((await activate(first.json.token)).status, 410);
  const expires = await issue(cookie, '小明', 'left');
  const db = new DatabaseSync(path.join(dataDir, 'accounts.sqlite'));
  db.exec("UPDATE invitations SET expires_at=0 WHERE username='小明' AND revoked_at IS NULL");
  db.close();
  assert.equal((await activate(expires.json.token)).status, 410);
  const valid = await issue(cookie, '小明', 'left');
  const token = valid.json.token;
  assert.equal((await request('/account/invitation', { body: { token } })).json.username, '小明');
  assert.equal((await activate(token, { password: 'short' })).status, 400);
  const answers = await Promise.all([activate(token), activate(token)]);
  assert.deepEqual(answers.map(x => x.status).sort(), [200, 410]);
});

test('owner and designated players import each legacy profile once, without overwriting recent matches', async t => {
  const { dataDir, owner, pairFile, legacy, accounts, request, issue, activate } = await fixture(t);
  const admin = await owner();
  const { cookie } = admin;
  const userId = admin.json.user.id;
  accounts.addHistories([{ userId, record: record('new-match') }]);
  const bound = await issue(cookie, '朋友', 'right');
  const ownImport = legacySide => request('/account/import', { cookie, body: { legacySide } });
  assert.equal((await ownImport('right')).status, 409);
  const imported = await ownImport('left');
  assert.equal(imported.json.user.name, '旧左');
  assert.equal(imported.json.user.avatar, 'example-avatar');
  assert.equal((await ownImport('left')).status, 409);
  const friend = await activate(bound.json.token);
  const friendId = friend.json.user.id;
  assert.equal(friend.json.user.name, '旧右');
  assert.equal((await issue(cookie, '换个人', 'right')).status, 409);
  const adminState = (await request('/admin/invitations', { cookie })).json;
  assert.equal(adminState.canImport, false);
  assert.ok(adminState.legacy.every(item => !item.available));
  assert.equal(fs.readFileSync(pairFile, 'utf8'), legacy);
  const second = createAccounts({ dataDir, pairFile });
  t.after(() => second.close());
  const summaries = second.listHistory(userId);
  assert.equal(summaries.length, 2);
  assert.equal(summaries[0].rank, 2);
  assert.equal(summaries[0].playerCount, 5);
  assert.ok(!summaries[0].secrets && !summaries[0].player);
  assert.deepEqual(second.findHistory(userId, 'new-match'), record('new-match'));
  assert.deepEqual(second.findHistory(friendId, 'old-right'), record('old-right'));
  assert.equal(second.findHistory(userId, 'old-right'), null);
  assert.equal(second.deleteHistory(friendId, 'old-left'), false);
  assert.equal(second.deleteHistory(userId, 'old-left'), true);
  assert.equal(accounts.findHistory(userId, 'old-left'), null);
});

test('password reset revokes all old game sessions and preserves account history and identity', async t => {
  const { owner, issue, request, activate, accounts } = await fixture(t);
  const admin = await owner();
  const first = await activate((await issue(admin.cookie, 'Alice')).json.token);
  const signIn = password => request('/account/login', { body: { username: 'alice', password } });
  const parallel = await Promise.all(Array.from({ length: 5 }, () => signIn(password)));
  for (const response of parallel) assert.equal(first.json.user.id, response.json.user.id);
  accounts.addHistories([{ userId: first.json.user.id, record: record('before-reset') }]);
  const link = await issue(admin.cookie, 'Alice', null, 'reset');
  const nextPassword = 'REPLACED-123';
  const reset = await activate(link.json.token, { password: nextPassword });
  assert.equal(reset.json.user.id, first.json.user.id);
  assert.equal(accounts.listHistory(reset.json.user.id)[0].id, 'before-reset');
  for (const { cookie } of [first, ...parallel]) assert.equal((await request('/account', { cookie })).json.user, null);
  assert.equal((await signIn(password)).status, 401);
  assert.equal((await signIn(nextPassword)).status, 200);
  assert.equal((await request('/account/logout', { cookie: reset.cookie, body: {} })).status, 200);
  assert.equal((await request('/account', { cookie: reset.cookie })).json.user, null);
});

test('failed invitation and sign-in attempts share a bounded IP budget', async t => {
  const { request } = await fixture(t);
  for (let i = 0; i < 12; i += 1) {
    const response = await request(i % 2 ? '/account/invitation' : '/account/register', { body: { token: 'invalid' } });
    assert.equal(response.status, 410);
  }
  assert.equal((await request('/account/login', { body: { username: 'someone', password } })).status, 429);
  const other = await request('/account/invitation', {
    body: { token: 'invalid' }, headers: { 'x-forwarded-for': '192.0.2.2' }
  });
  assert.equal(other.status, 410);
});
