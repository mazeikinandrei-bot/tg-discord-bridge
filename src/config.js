import 'dotenv/config';
import path from 'node:path';

function toInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

function toBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function toList(value) {
  return String(value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || './data');
  const publicUrl = (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  const discordOwnerIds = toList(env.DISCORD_OWNER_ID || env.DISCORD_OWNER_IDS);

  return {
    port: toInt(env.PORT, 3000),
    dataDir,
    stateFile: path.join(dataDir, 'state.json'),
    publicUrl,
    logLevel: env.LOG_LEVEL || 'info',
    admin: {
      password: env.ADMIN_PASSWORD || '',
      passwordHash: env.ADMIN_PASSWORD_HASH || '',
      sessionSecret: env.SESSION_SECRET || '',
      sessionTtlSec: toInt(env.ADMIN_SESSION_TTL_SEC, 12 * 60 * 60),
    },
    telegram: {
      apiId: toInt(env.TELEGRAM_API_ID || env.TG_API_ID, 0),
      apiHash: env.TELEGRAM_API_HASH || env.TG_API_HASH || '',
      session: env.TELEGRAM_SESSION || env.TG_SESSION || '',
      useWSS: toBool(env.TELEGRAM_WSS, false),
      stateBackup: toBool(env.STATE_BACKUP_TO_TELEGRAM, true),
      interactiveBots: toList(env.INTERACTIVE_BOTS || 'leomatchbot,bibinto_bot').map((s) =>
        s.replace(/^@/, '').toLowerCase()
      ),
      maxUploadMb: toInt(env.TELEGRAM_MAX_UPLOAD_MB, 50),
    },
    discord: {
      token: env.DISCORD_TOKEN || '',
      ownerIds: discordOwnerIds,
      guildId: env.DISCORD_GUILD_ID || '',
      maxUploadMb: toInt(env.DISCORD_MAX_UPLOAD_MB, 10),
    },
    defaults: {
      incoming: toBool(env.DEFAULT_INCOMING, true),
      outgoing: toBool(env.DEFAULT_OUTGOING, true),
    },
    keepalive: {
      enabled: toBool(env.KEEPALIVE_ENABLED, true),
      intervalSec: toInt(env.KEEPALIVE_INTERVAL_SEC, 600),
      url: (env.KEEPALIVE_URL || publicUrl || `http://127.0.0.1:${toInt(env.PORT, 3000)}`).replace(/\/+$/, ''),
      externalPingUrl: env.KEEPALIVE_EXTERNAL_PING_URL || '',
      timeoutMs: toInt(env.KEEPALIVE_TIMEOUT_MS, 15000),
    },
  };
}

export function validateRuntimeConfig(config) {
  const errors = [];
  if (!config.telegram.apiId) errors.push('TELEGRAM_API_ID не задан');
  if (!config.telegram.apiHash) errors.push('TELEGRAM_API_HASH не задан');
  if (!config.telegram.session) errors.push('TELEGRAM_SESSION не задан (сгенерируйте: npm run login)');
  if (!config.discord.token) errors.push('DISCORD_TOKEN не задан');
  if (!config.admin.password && !config.admin.passwordHash) {
    errors.push('ADMIN_PASSWORD или ADMIN_PASSWORD_HASH не задан (специальный пароль настройки)');
  }
  if (!config.discord.ownerIds.length) {
    errors.push('DISCORD_OWNER_ID не задан — команда /bridge в Discord будет недоступна (веб-админка /admin работает по паролю)');
  }
  return errors;
}

export const config = loadConfig();
