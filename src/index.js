import { config, validateRuntimeConfig } from './config.js';
import { createLogger } from './logger.js';
import { StateStore } from './store.js';
import { TelegramService } from './telegram.js';
import { Bridge } from './bridge.js';
import { DiscordService } from './discord.js';
import { createKeepalivePlugin } from './plugins/keepalive.js';
import { createServer } from './server.js';

const logger = createLogger(config.logLevel, 'bridge');
const tgLogger = logger.child('telegram');
const dcLogger = logger.child('discord');
const webLogger = logger.child('web');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryForever(label, fn, { delayMs = 15000, maxDelayMs = 60000 } = {}) {
  let delay = delayMs;
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempt += 1;
    try {
      await fn();
      return;
    } catch (err) {
      logger.error(`${label}: попытка ${attempt} не удалась — ${err?.message || err}`);
      if (attempt === 1 || attempt % 5 === 0) logger.error(err?.stack || String(err));
      await sleep(delay);
      delay = Math.min(maxDelayMs, Math.round(delay * 1.5));
    }
  }
}

async function main() {
  const errors = validateRuntimeConfig(config);
  if (errors.length) {
    for (const e of errors) logger.warn(`Конфигурация: ${e}`);
    logger.warn('Мост запустится в ограниченном режиме: доступны /healthz и /admin, пока нет нужных переменных окружения.');
  }

  const store = new StateStore({ file: config.stateFile, logger: logger.child('store') });
  await store.init();

  let bridge = null;
  const telegram = new TelegramService({
    config,
    logger: tgLogger,
    handlers: {
      onMessage: (msg) => bridge?.handleTelegramMessage(msg),
      onEdit: (msg) => bridge?.handleTelegramEdit(msg),
    },
  });
  bridge = new Bridge({ config, logger: logger.child('bridge-core'), store, telegram });
  const discord = new DiscordService({ config, logger: dcLogger, store, telegram, bridge });

  const keepalive = createKeepalivePlugin({
    config,
    logger: logger.child('keepalive'),
    getStatus: () => ({ telegram: telegram.isConnected(), discord: discord.isReady() }),
  });

  const server = createServer({ config, logger: webLogger, store, telegram, discord, keepalive });
  await server.start();
  keepalive.start();

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Получен ${signal}, останавливаюсь…`);
    keepalive.stop();
    // Сначала сохраняем состояние и отложенный бэкап в Saved Messages, ПОКА Telegram ещё подключён.
    await store.flush().catch(() => {});
    await Promise.allSettled([discord.stop(), telegram.stop()]);
    await server.stop().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => logger.error('unhandledRejection:', reason?.stack || reason));
  process.on('uncaughtException', (err) => logger.error('uncaughtException:', err?.stack || err));

  const tgReady = config.telegram.apiId && config.telegram.apiHash && config.telegram.session;
  const dcReady = Boolean(config.discord.token);

  // --- Telegram ---
  const telegramTask = tgReady
    ? retryForever('Подключение Telegram', async () => {
        await telegram.start();
        if (store.listMappings().length === 0 && config.telegram.stateBackup) {
          const backup = await telegram.loadBackupState();
          if (backup) {
            await store.importBackup(backup);
            logger.info(`Состояние восстановлено из Saved Messages: связок — ${store.listMappings().length}`);
          }
        }
        store.attachBackup((backup) => telegram.saveBackupState(backup), 4000);
      })
    : Promise.resolve(logger.warn('Telegram-мост не запущен: нет TELEGRAM_API_ID / TELEGRAM_API_HASH / TELEGRAM_SESSION'));

  // --- Discord ---
  const discordTask = dcReady
    ? retryForever('Подключение Discord', async () => {
        await discord.start();
      })
    : Promise.resolve(logger.warn('Discord-бот не запущен: нет DISCORD_TOKEN'));

  // Run both without blocking process lifetime.
  Promise.allSettled([telegramTask, discordTask]).then(() => {
    logger.info('Фоновые задачи подключения завершены');
  });
}

main().catch((err) => {
  logger.error('Критическая ошибка запуска:', err?.stack || err);
  process.exit(1);
});
