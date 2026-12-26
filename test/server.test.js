import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StateStore } from '../src/store.js';
import { createServer } from '../src/server.js';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-server-'));
  const store = new StateStore({ file: path.join(dir, 'state.json'), logger: null });
  await store.init();
  const fakeTelegram = {
    isConnected: () => true,
    getDialogs: async () => [
      { id: '-1001234567890', title: 'Test Chat', type: 'supergroup', username: 'testchat', isBot: false },
      { id: '555666', title: 'Leomatch', type: 'bot', username: 'leomatchbot', isBot: true },
    ],
  };
  const fakeDiscord = { isReady: () => true, client: null };
  const config = {
    port: 0,
    logLevel: 'silent',
    admin: { password: 'test-password', passwordHash: '', sessionSecret: 'secret', sessionTtlSec: 3600 },
    telegram: { interactiveBots: ['leomatchbot'] },
    discord: {},
  };
  const server = createServer({ config, logger: silentLogger, store, telegram: fakeTelegram, discord: fakeDiscord, keepalive: { getStatus: () => ({ enabled: true }) } });
  const httpServer = await server.start();
  const base = `http://127.0.0.1:${httpServer.address().port}`;
  return { server, base, store };
}

function cookieFrom(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  return (raw || []).filter(Boolean).map((c) => c.split(';')[0]).join('; ');
}

test('health endpoint is public and returns status JSON', async () => {
  const { server, base } = await setup();
  try {
    const res = await fetch(`${base}/healthz`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.telegram, true);
    assert.equal(data.discord, true);
  } finally {
    await server.stop();
  }
});

test('admin API is password protected; login, CRUD mappings, settings', async () => {
  const { server, base } = await setup();
  try {
    // Unauthenticated
    assert.equal((await fetch(`${base}/admin/api/state`)).status, 401);
    assert.equal((await fetch(`${base}/admin/api/me`)).status, 200);

    // Wrong password
    const bad = await fetch(`${base}/admin/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'wrong' }) });
    assert.equal(bad.status, 401);
    assert.equal(bad.headers.get('set-cookie'), null);

    // Correct password
    const ok = await fetch(`${base}/admin/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'test-password' }) });
    assert.equal(ok.status, 200);
    const cookie = cookieFrom(ok);
    assert.match(cookie, /^bridge_admin=/);
    const headers = { cookie, 'content-type': 'application/json' };

    const me = await (await fetch(`${base}/admin/api/me`, { headers })).json();
    assert.equal(me.authenticated, true);

    // Chats
    const chatsRes = await fetch(`${base}/admin/api/chats?refresh=1`, { headers });
    const chats = await chatsRes.json();
    assert.equal(chats.ok, true);
    assert.equal(chats.chats.length, 2);

    // Add mapping validation
    const invalid = await fetch(`${base}/admin/api/mappings`, { method: 'POST', headers, body: JSON.stringify({ discordChannelId: 'abc', telegramChatId: '-1001' }) });
    assert.equal(invalid.status, 400);

    const created = await fetch(`${base}/admin/api/mappings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ discordChannelId: '123456789012345678', telegramChatId: '-1001234567890', incoming: true, outgoing: false, interactive: true }),
    });
    assert.equal(created.status, 200);
    const { mapping } = await created.json();
    assert.equal(mapping.title, 'Test Chat');
    assert.equal(mapping.outgoing, false);
    assert.equal(mapping.interactive, true);

    // Patch
    const patched = await fetch(`${base}/admin/api/mappings/123456789012345678`, { method: 'PATCH', headers, body: JSON.stringify({ outgoing: true }) });
    const patchedData = await patched.json();
    assert.equal(patchedData.mapping.outgoing, true);
    assert.equal(patchedData.mapping.incoming, true);
    assert.equal(patchedData.mapping.telegramChatId, '-1001234567890');

    // State includes mapping
    const state = await (await fetch(`${base}/admin/api/state`, { headers })).json();
    assert.equal(state.mappings.length, 1);

    // Settings
    const settings = await fetch(`${base}/admin/api/settings`, { method: 'PATCH', headers, body: JSON.stringify({ interactiveBots: '@LeomatchBot, bibinto_bot' }) });
    const settingsData = await settings.json();
    assert.deepEqual(settingsData.interactiveBots, ['leomatchbot', 'bibinto_bot']);

    // Delete
    const del = await fetch(`${base}/admin/api/mappings/123456789012345678`, { method: 'DELETE', headers });
    assert.equal((await del.json()).removed, true);
    assert.equal((await fetch(`${base}/admin/api/mappings/123456789012345678`, { method: 'DELETE', headers }).then((r) => r.json())).removed, false);

    // Logout invalidates cookie
    await fetch(`${base}/admin/api/logout`, { method: 'POST', headers });
  } finally {
    await server.stop();
  }
});

test('admin HTML page is served', async () => {
  const { server, base } = await setup();
  try {
    const res = await fetch(`${base}/admin`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Специальный пароль'));
    assert.ok(html.includes('/admin/api/login'));
  } finally {
    await server.stop();
  }
});
