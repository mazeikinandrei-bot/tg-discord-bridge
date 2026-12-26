/**
 * Плагин «анти-сон» для Render.
 *
 * Render засыпает бесплатный Web Service после ~15 минут без входящих HTTP-запросов.
 * Плагин поднимает периодический self-ping на собственный /healthz (по умолчанию каждые 600 с)
 * и, опционально, пинг внешнего монитора (healthchecks.io / cron-job.org / UptimeRobot).
 * Вместе с GitHub Actions workflow и внешним пингером (см. README) это не даёт боту уснуть.
 */

export function createKeepalivePlugin({ config, logger, getStatus }) {
  const cfg = config.keepalive;
  const stats = {
    enabled: cfg.enabled,
    intervalSec: cfg.intervalSec,
    url: cfg.url,
    externalPingUrl: cfg.externalPingUrl || null,
    startedAt: null,
    ticks: 0,
    okCount: 0,
    failCount: 0,
    lastTickAt: null,
    lastOkAt: null,
    lastHttpStatus: null,
    lastError: null,
  };
  let timer = null;
  let stopped = false;

  async function ping(url, timeoutMs) {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'user-agent': 'tg-discord-bridge-keepalive/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Drain body to free the socket.
    await res.arrayBuffer().catch(() => {});
    return res.status;
  }

  async function tick() {
    if (stopped) return;
    stats.ticks += 1;
    stats.lastTickAt = new Date().toISOString();
    let allOk = true;
    try {
      const healthUrl = `${cfg.url}/healthz`;
      const status = await ping(healthUrl, cfg.timeoutMs);
      stats.lastHttpStatus = status;
      if (status >= 200 && status < 400) {
        stats.okCount += 1;
        stats.lastOkAt = new Date().toISOString();
        stats.lastError = null;
        logger.debug(`Keepalive: ${healthUrl} → HTTP ${status}`);
      } else {
        allOk = false;
        stats.failCount += 1;
        stats.lastError = `HTTP ${status}`;
        logger.warn(`Keepalive: ${healthUrl} вернул HTTP ${status}`);
      }
    } catch (err) {
      allOk = false;
      stats.failCount += 1;
      stats.lastError = err?.message || String(err);
      logger.warn(`Keepalive: не удалось пропинговать себя: ${stats.lastError}`);
    }

    if (cfg.externalPingUrl) {
      try {
        const status = await ping(cfg.externalPingUrl, cfg.timeoutMs);
        if (status < 200 || status >= 400) logger.warn(`Keepalive внешний пинг: HTTP ${status}`);
      } catch (err) {
        logger.warn(`Keepalive внешний пинг не удался: ${err?.message || err}`);
      }
    }
    return allOk;
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(async () => {
      await tick().catch(() => {});
      schedule();
    }, Math.max(30, cfg.intervalSec) * 1000);
    timer.unref?.();
  }

  function start() {
    if (!cfg.enabled) {
      logger.info('Keepalive-плагин выключен (KEEPALIVE_ENABLED=false)');
      return;
    }
    stopped = false;
    stats.startedAt = new Date().toISOString();
    logger.info(`Keepalive-плагин запущен: self-ping ${cfg.url}/healthz каждые ${cfg.intervalSec} с`);
    // Первый пинг чуть позже старта, чтобы сервер успел подняться.
    timer = setTimeout(async () => {
      await tick().catch(() => {});
      schedule();
    }, 15000);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  }

  return {
    name: 'keepalive',
    start,
    stop,
    tick,
    getStatus() {
      return { ...stats, process: getStatus ? getStatus() : undefined };
    },
  };
}
