/**
 * Локальная авторизация Telegram-аккаунта (userbot) и генерация TELEGRAM_SESSION.
 * Запуск: npm run login
 * Потребуются TELEGRAM_API_ID и TELEGRAM_API_HASH (можно из .env).
 * Полученную строку StringSession положите в переменную TELEGRAM_SESSION на Render.
 */
import 'dotenv/config';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import tgPkg from 'telegram';
import sessionsPkg from 'telegram/sessions/index.js';

const { TelegramClient } = tgPkg;
const { StringSession } = sessionsPkg;

const apiId = Number.parseInt(process.env.TELEGRAM_API_ID || process.env.TG_API_ID || '', 10);
const apiHash = process.env.TELEGRAM_API_HASH || process.env.TG_API_HASH || '';
if (!apiId || !apiHash) {
  console.error('Задайте TELEGRAM_API_ID и TELEGRAM_API_HASH (в .env или переменных окружения).');
  process.exit(1);
}

const rl = readline.createInterface({ input, output });

async function askHidden(query) {
  // readline не умеет скрывать ввод без сторонних пакетов — предупреждаем, что 2FA-пароль виден при вводе.
  return rl.question(query);
}

async function main() {
  console.log('Вход в Telegram. Телефон в формате +79001234567, код придёт в приложение Telegram.');
  const phoneNumber = (await rl.question('Номер телефона: ')).trim();
  const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
    connectionRetries: 5,
    deviceModel: 'TG-Discord Bridge',
    appVersion: '1.0.0',
  });
  await client.start({
    phoneNumber: async () => phoneNumber,
    password: async () => (await askHidden('Пароль 2FA (если включён, иначе Enter): ')).trim(),
    phoneCode: async () => (await rl.question('Код из Telegram: ')).trim(),
    onError: async (err) => {
      // ВАЖНО: в GramJS возврат true означает «остановить вход» (AUTH_USER_CANCEL),
      // поэтому возвращаем false — тогда при опечатке в коде/пароле можно повторить ввод.
      console.error('Ошибка входа:', err?.message || err);
      return false;
    },
  });
  const session = client.session.save();
  console.log('\n=== TELEGRAM_SESSION (скопируйте целиком в переменную окружения на Render) ===\n');
  console.log(session);
  console.log('\n=== конец ===');
  console.log('Никому не показывайте эту строку: она даёт полный доступ к вашему Telegram.');
  await client.disconnect();
  rl.close();
}

main().catch((err) => {
  console.error(err?.stack || err);
  rl.close();
  process.exit(1);
});
