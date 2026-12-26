import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createKeepalivePlugin } from '../src/plugins/keepalive.js';

function silentLogger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

async function withServer(handler, fn) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

test('keepalive tick self-pings /healthz and records success', async () => {
  let hits = 0;
  await withServer(
    (req, res) => {
      hits += 1;
      assert.equal(req.url, '/healthz');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
    async (url) => {
      const plugin = createKeepalivePlugin({
        config: { keepalive: { enabled: true, intervalSec: 600, url, externalPingUrl: '', timeoutMs: 3000 } },
        logger: silentLogger(),
        getStatus: () => ({ telegram: true }),
      });
      assert.equal(plugin.name, 'keepalive');
      const ok = await plugin.tick();
      assert.equal(ok, true);
      assert.equal(hits, 1);
      const st = plugin.getStatus();
      assert.equal(st.ticks, 1);
      assert.equal(st.okCount, 1);
      assert.equal(st.failCount, 0);
      assert.equal(st.lastHttpStatus, 200);
      assert.equal(st.lastError, null);
      assert.deepEqual(st.process, { telegram: true });
    }
  );
});

test('keepalive tick records failures without throwing and also pings external URL', async () => {
  let extHits = 0;
  await withServer(
    (req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(503);
        res.end('down');
      } else {
        extHits += 1;
        res.writeHead(200);
        res.end('ok');
      }
    },
    async (url) => {
      const plugin = createKeepalivePlugin({
        config: { keepalive: { enabled: true, intervalSec: 600, url, externalPingUrl: `${url}/ping`, timeoutMs: 3000 } },
        logger: silentLogger(),
      });
      const ok = await plugin.tick();
      assert.equal(ok, false);
      assert.equal(extHits, 1);
      const st = plugin.getStatus();
      assert.equal(st.failCount, 1);
      assert.match(st.lastError, /503/);
    }
  );
});

test('keepalive start with unreachable URL does not crash and stop clears timer', async () => {
  const plugin = createKeepalivePlugin({
    config: { keepalive: { enabled: false, intervalSec: 600, url: 'http://127.0.0.1:1', externalPingUrl: '', timeoutMs: 500 } },
    logger: silentLogger(),
  });
  plugin.start();
  plugin.stop();
  assert.equal(plugin.getStatus().startedAt, null);
});
