const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger(level = 'info', scope = '') {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const prefix = scope ? `[${scope}] ` : '';

  const write = (lvl, method, args) => {
    if (LEVELS[lvl] < threshold) return;
    const ts = new Date().toISOString();
    method(`${ts} ${lvl.toUpperCase().padEnd(5)} ${prefix}`, ...args);
  };

  const logger = {
    debug: (...a) => write('debug', console.debug, a),
    info: (...a) => write('info', console.log, a),
    warn: (...a) => write('warn', console.warn, a),
    error: (...a) => write('error', console.error, a),
    child: (childScope) => createLogger(level, scope ? `${scope}:${childScope}` : childScope),
  };
  return logger;
}
