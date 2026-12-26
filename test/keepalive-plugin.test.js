import test from 'node:test';
import assert from 'node:assert/strict';
import { createKeepalivePlugin } from '../src/plugins/keepalive.js';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function makeConfig(overrides = {}) {
  return {
    keepalive: {
      enabled: true,
      intervalSec: 240,
      url: 'https://bridge.example.test',
      externalPingUrl: '',
      timeoutMs: 5000,
      ...overrides,
    },
  };
}

test('keepalive plugin: tick pings /healthz and records ok status', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return { status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const plugin = createKeepalivePlugin({ config: makeConfig(), logger: silentLogger });
  try {
    const ok = await plugin.tick();
    assert.equal(ok, true);
    assert.deepEqual(calls, ['https://bridge.example.test/healthz']);
    const status = plugin.getStatus();
    assert.equal(status.ticks, 1);
    assert.equal(status.okCount, 1);
    assert.equal(status.failCount, 0);
    assert.equal(status.lastHttpStatus, 200);
    assert.equal(status.lastError, null);
    assert.ok(status.lastOkAt);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('keepalive plugin: HTTP error and network error both count as failures', async () => {
  const originalFetch = globalThis.fetch;
  let mode = 'http';
  globalThis.fetch = async () => {
    if (mode === 'throw') throw new Error('ECONNRESET');
    return { status: 503, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const plugin = createKeepalivePlugin({ config: makeConfig(), logger: silentLogger });
  try {
    assert.equal(await plugin.tick(), false);
    assert.equal(plugin.getStatus().failCount, 1);
    assert.equal(plugin.getStatus().lastError, 'HTTP 503');

    mode = 'throw';
    assert.equal(await plugin.tick(), false);
    const status = plugin.getStatus();
    assert.equal(status.failCount, 2);
    assert.equal(status.lastError, 'ECONNRESET');
    assert.equal(status.ticks, 2);
    assert.equal(status.lastHttpStatus, 503);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('keepalive plugin: externalPingUrl is pinged too; start/stop are safe', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return { status: 204, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const plugin = createKeepalivePlugin({
    config: makeConfig({ externalPingUrl: 'https://monitor.example.test/ping' }),
    logger: silentLogger,
    getStatus: () => ({ telegram: true }),
  });
  try {
    await plugin.tick();
    assert.deepEqual(calls, ['https://bridge.example.test/healthz', 'https://monitor.example.test/ping']);
    assert.deepEqual(plugin.getStatus().process, { telegram: true });

    plugin.start();
    plugin.start();
    plugin.stop();
    plugin.stop();
    assert.ok(plugin.getStatus().startedAt);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('keepalive plugin: disabled plugin does not call fetch', async () => {
  const originalFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => {
    called += 1;
    return { status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const plugin = createKeepalivePlugin({ config: makeConfig({ enabled: false }), logger: silentLogger });
  try {
    plugin.start();
    plugin.stop();
    assert.equal(called, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
