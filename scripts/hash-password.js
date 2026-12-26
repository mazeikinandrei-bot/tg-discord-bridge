/**
 * Генерация хэша специального пароля для ADMIN_PASSWORD_HASH.
 * Использование: node scripts/hash-password.js "мой-секретный-пароль"
 */
import { hashPassword } from '../src/auth.js';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

async function main() {
  let password = process.argv[2];
  if (!password) {
    const rl = readline.createInterface({ input, output });
    password = (await rl.question('Введите специальный пароль: ')).trim();
    rl.close();
  }
  if (!password) {
    console.error('Пароль не задан.');
    process.exit(1);
  }
  try {
    console.log(hashPassword(password));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

main();
