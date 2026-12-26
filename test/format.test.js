import test from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeHtml,
  splitText,
  truncate,
  discordToTelegramHtml,
  telegramSenderName,
  safeFileName,
  formatBytes,
  normalizeInlineKeyboard,
  parseReplyKeyboardMarkup,
  describeTelegramMedia,
} from '../src/format.js';
import { buildTelegramComponents, normalizeTelegramUrl } from '../src/keyboards.js';

test('escapeHtml and truncate', () => {
  assert.equal(escapeHtml('<b>&"x"</b>'), '&lt;b&gt;&amp;"x"&lt;/b&gt;');
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(truncate('abc', 5), 'abc');
  // Суррогатная пара (эмодзи) не разрезается пополам
  const cut = truncate('ай😀😀', 5);
  assert.equal(cut, 'ай😀…');
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut));
  // Если в лимит попадает только половина эмодзи — режем до эмодзи
  assert.equal(truncate('ай😀😀', 4), 'ай…');
});

test('splitText splits long messages and preserves content', () => {
  const text = Array.from({ length: 20 }, (_, i) => `строка ${i} ${'x'.repeat(30)}`).join('\n');
  const parts = splitText(text, 100);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 100));
  assert.equal(parts.join('\n').replace(/\s+/g, ' '), text.replace(/\s+/g, ' '));
});

test('discordToTelegramHtml escapes html, strips mentions, respects maxLen', () => {
  const html = discordToTelegramHtml({ content: 'Привет <@123> и <#456>! <script>alert(1)</script>' });
  assert.equal(html, 'Привет  и ! &lt;script&gt;alert(1)&lt;/script&gt;');
  assert.ok(!html.includes('<@123>'));
  assert.ok(!html.includes('<script>'));
  // Без подписи автора «Ник (Discord):» — в Telegram выглядит как обычное сообщение
  assert.ok(!html.includes('(Discord)'));
  assert.equal(discordToTelegramHtml({ content: 'привет', authorName: 'Vasya', replyAuthor: 'B: текст' }), 'привет');

  const short = discordToTelegramHtml({ content: 'x'.repeat(5000), maxLen: 1024 });
  assert.ok(short.length <= 1024);
  assert.ok(short.endsWith('…'));
});

test('discordToTelegramHtml never cuts an HTML entity when truncating', () => {
  // Много символов '&' превращаются в &amp; — обрезка не должна давать «&am…»
  const html = discordToTelegramHtml({ content: '&'.repeat(400), maxLen: 1024 });
  assert.ok(html.length <= 1024);
  assert.ok(html.endsWith('…'));
  assert.ok(!/&[a-z]*…$/.test(html), `оборванная сущность: ${html.slice(-20)}`);
  // Каждая '&' должна быть частью &amp;
  assert.equal((html.match(/&/g) || []).length, (html.match(/&amp;/g) || []).length);
  // Длинный текст не превышает лимит
  const long = discordToTelegramHtml({ content: 'Привет'.repeat(1000), maxLen: 1024 });
  assert.ok(long.length <= 1024);
});

test('telegramSenderName handles users, titles and fallbacks', () => {
  assert.equal(telegramSenderName({ sender: { title: 'Chat Title' } }), 'Chat Title');
  assert.equal(telegramSenderName({ sender: { firstName: 'Ivan', lastName: 'Petrov', username: 'ivan' } }), 'Ivan Petrov (@ivan)');
  assert.equal(telegramSenderName({ sender: { firstName: 'Ivan' } }), 'Ivan');
  assert.equal(telegramSenderName({ senderId: 42 }), 'ID 42');
  assert.equal(telegramSenderName({}), 'Неизвестный');
});

test('safeFileName and formatBytes', () => {
  assert.equal(safeFileName('a/b:c*d?.png'), 'a_b_c_d_.png');
  assert.equal(safeFileName('', 'fallback.bin'), 'fallback.bin');
  assert.equal(formatBytes(0), '0 Б');
  assert.equal(formatBytes(1536), '1.5 КБ');
  assert.equal(formatBytes(3 * 1024 * 1024), '3.0 МБ');
});

test('normalizeInlineKeyboard parses callback, url and unsupported buttons', () => {
  const msg = {
    replyMarkup: {
      rows: [
        {
          buttons: [
            { className: 'KeyboardButtonCallback', text: '❤️ Нравится', data: Buffer.from('like:1') },
            { className: 'KeyboardButtonUrl', text: 'Открыть', url: 'https://t.me/x' },
          ],
        },
        { buttons: [{ className: 'KeyboardButton', text: 'Обычная' }] },
      ],
    },
  };
  const rows = normalizeInlineKeyboard(msg);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].buttons[0].kind, 'callback');
  assert.equal(Buffer.from(rows[0].buttons[0].data, 'base64').toString(), 'like:1');
  assert.equal(rows[0].buttons[1].kind, 'url');
  assert.equal(rows[1].buttons[0].kind, 'other');
  assert.deepEqual(normalizeInlineKeyboard({}), []);
});

test('normalizeTelegramUrl converts tg:// resolve links', () => {
  assert.equal(normalizeTelegramUrl('tg://resolve?domain=leomatchbot'), 'https://t.me/leomatchbot');
  assert.equal(normalizeTelegramUrl('https://example.com'), 'https://example.com');
});

test('buildTelegramComponents builds callback buttons, remembers data, skips unsupported', () => {
  const remembered = [];
  const fakeStore = { rememberButtons: (chatId, msgId, list) => remembered.push({ chatId, msgId, list }) };
  const msg = {
    id: 99,
    chatId: '-100123',
    replyMarkup: {
      rows: [
        {
          buttons: [
            { className: 'KeyboardButtonCallback', text: '❤️', data: Buffer.from('like') },
            { className: 'KeyboardButtonCallback', text: '👎', data: Buffer.from('skip') },
            { className: 'KeyboardButtonUrl', text: 'Профиль', url: 'https://t.me/leomatchbot' },
            { className: 'KeyboardButton', text: 'Игнор' },
          ],
        },
      ],
    },
  };
  const rows = buildTelegramComponents(msg, '-100123', fakeStore);
  assert.equal(rows.length, 1);
  const json = rows[0].toJSON();
  assert.equal(json.components.length, 3);
  assert.ok(json.components[0].custom_id.startsWith('tgb:'));
  assert.equal(json.components[0].style, 3, '❤️ → Success');
  assert.equal(json.components[1].style, 4, '👎 → Danger');
  assert.equal(json.components[2].style, 5, 'URL → Link');
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0].list.length, 2);
});

test('parseReplyKeyboardMarkup: reply-клавиатура, удаление и inline не путаются', () => {
  const reply = {
    replyMarkup: {
      className: 'ReplyKeyboardMarkup',
      rows: [
        { buttons: [{ className: 'KeyboardButton', text: '❤️' }, { className: 'KeyboardButton', text: '👎' }] },
        { buttons: [{ className: 'KeyboardButton', text: '💤' }] },
      ],
    },
  };
  assert.deepEqual(parseReplyKeyboardMarkup(reply), [['❤️', '👎'], ['💤']]);
  assert.deepEqual(parseReplyKeyboardMarkup({ replyMarkup: { className: 'ReplyKeyboardRemove' } }), []);
  assert.equal(parseReplyKeyboardMarkup({ replyMarkup: { className: 'ReplyInlineMarkup', rows: [] } }), null);
  assert.equal(parseReplyKeyboardMarkup({}), null);
});

test('describeTelegramMedia classifies photo, voice, document and ignores webpage', () => {
  assert.equal(describeTelegramMedia({ media: { className: 'MessageMediaWebPage' } }), null);
  assert.equal(describeTelegramMedia({}), null);

  const photo = describeTelegramMedia({ id: 7, media: { className: 'MessageMediaPhoto' }, photo: {}, file: { size: 1000 } });
  assert.equal(photo.kind, 'photo');
  assert.equal(photo.filename, 'photo_7.jpg');
  assert.equal(photo.downloadable, true);

  const voice = describeTelegramMedia({ id: 8, media: { className: 'MessageMediaDocument' }, voice: {}, file: { size: 2000, mimeType: 'audio/ogg' } });
  assert.equal(voice.kind, 'voice');
  assert.equal(voice.filename, 'voice_8.ogg');

  const doc = describeTelegramMedia({ id: 9, media: { className: 'MessageMediaDocument' }, file: { size: 5000, name: 'report.pdf', mimeType: 'application/pdf' } });
  assert.equal(doc.kind, 'document');
  assert.equal(doc.filename, 'report.pdf');

  const sticker = describeTelegramMedia({ id: 10, media: { className: 'MessageMediaDocument' }, sticker: {}, file: { size: 100, mimeType: 'image/webp' } });
  assert.equal(sticker.kind, 'sticker');
  assert.equal(sticker.filename, 'sticker_10.webp');

  const geo = describeTelegramMedia({ id: 11, media: { className: 'MessageMediaGeo' } });
  assert.equal(geo.kind, 'geo');
  assert.equal(geo.downloadable, false);
});
