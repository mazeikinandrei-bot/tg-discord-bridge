const DISCORD_MENTION_RE = /<@[!&]?\d+>|<#\d+>/g;
const TG_MEDIA_CAPTION_LIMIT = 1024;
const TG_TEXT_LIMIT = 4096;

export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Не разрезать суррогатную пару (эмодзи) при обрезке строки. */
function safeCutIndex(s, index) {
  if (index <= 0 || index >= s.length) return index;
  const code = s.charCodeAt(index - 1);
  if (code >= 0xd800 && code <= 0xdbff) return index - 1;
  return index;
}

export function truncate(text, maxLen) {
  const s = String(text ?? '');
  if (s.length <= maxLen) return s;
  if (maxLen <= 1) return s.slice(0, maxLen);
  return `${s.slice(0, safeCutIndex(s, maxLen - 1))}…`;
}

/** Делит длинный текст на части не длиннее maxLen (стараясь по переносам строк). */
export function splitText(text, maxLen = 4000) {
  const s = String(text ?? '');
  if (!s) return [''];
  if (s.length <= maxLen) return [s];
  const parts = [];
  let rest = s;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n', maxLen);
    if (cut < maxLen * 0.5) cut = rest.lastIndexOf(' ', maxLen);
    if (cut < maxLen * 0.5) cut = maxLen;
    cut = safeCutIndex(rest, cut);
    if (cut <= 0) cut = maxLen;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Обрезает уже экранированную HTML-строку так, чтобы не разрезать сущность
 * (&amp;, &lt;, &gt;) — иначе Telegram отвечает «can't parse entities».
 */
function cutEscapedHtml(escaped, maxChars) {
  if (maxChars <= 0) return '';
  if (escaped.length <= maxChars) return escaped;
  let cut = safeCutIndex(escaped, maxChars);
  // Если обрезка попала внутрь &...; — отступаем до символа '&'.
  const amp = escaped.lastIndexOf('&', cut);
  if (amp !== -1) {
    const semi = escaped.indexOf(';', amp);
    if (semi === -1 || semi >= cut) {
      const tail = escaped.slice(amp, cut);
      if (/^&[a-zA-Z]*$/.test(tail)) cut = amp;
    }
  }
  return escaped.slice(0, cut);
}

/**
 * Текст Discord-сообщения → безопасный HTML для Telegram.
 * Без подписи автора «Ник (Discord):» и без префикса ответа: сообщение уходит
 * с аккаунта оператора и выглядит как обычное сообщение, набранное в Telegram.
 */
export function discordToTelegramHtml({ content, maxLen = TG_TEXT_LIMIT }) {
  const body = String(content ?? '').replace(DISCORD_MENTION_RE, '');
  const escaped = escapeHtml(body);
  const limited = escaped.length > maxLen ? `${cutEscapedHtml(escaped, Math.max(0, maxLen - 1))}…` : escaped;
  return limited.trim();
}

export function captionLimitForMedia() {
  return TG_MEDIA_CAPTION_LIMIT;
}

export function tgTextLimit() {
  return TG_TEXT_LIMIT;
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 Б';
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
}

/** Имя отправителя Telegram-сообщения. */
export function telegramSenderName(msg) {
  const sender = msg.sender;
  if (sender) {
    if (sender.title) return sender.title;
    const first = sender.firstName || '';
    const last = sender.lastName || '';
    const name = `${first} ${last}`.trim();
    if (name) {
      return sender.username ? `${name} (@${sender.username})` : name;
    }
    if (sender.username) return `@${sender.username}`;
  }
  if (msg.senderId) return `ID ${msg.senderId}`;
  return 'Неизвестный';
}

export function safeFileName(name, fallback = 'file.bin') {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

/**
 * Разбор inline-клавиатуры Telegram-сообщения (GramJS) в нормализованный вид.
 * Возвращает массив рядов: [{buttons:[{text, kind, data?, url?}]}]
 */
export function normalizeInlineKeyboard(msg) {
  const markup = msg?.replyMarkup;
  if (!markup || !Array.isArray(markup.rows)) return [];
  const rows = [];
  for (const row of markup.rows) {
    const buttons = [];
    for (const btn of row.buttons || []) {
      const text = String(btn.text ?? '').trim() || '•';
      const cls = btn.className || btn.constructor?.name || '';
      if (cls === 'KeyboardButtonCallback' || (btn.data !== undefined && btn.data !== null)) {
        const data = Buffer.isBuffer(btn.data) ? btn.data : Buffer.from(btn.data || '');
        if (data.length === 0) {
          buttons.push({ text, kind: 'other' });
        } else {
          buttons.push({ text, kind: 'callback', data: data.toString('base64') });
        }
      } else if (cls === 'KeyboardButtonUrl' || btn.url) {
        buttons.push({ text, kind: 'url', url: String(btn.url || '') });
      } else {
        buttons.push({ text, kind: 'other' });
      }
    }
    if (buttons.length) rows.push({ buttons });
  }
  return rows;
}

/**
 * Нижняя (reply) клавиатура Telegram-бота (ReplyKeyboardMarkup): возвращает
 * ряды текстов кнопок [[text, ...], ...]. Пустой массив — клавиатура убрана
 * (ReplyKeyboardRemove/ReplyKeyboardHide), null — сообщение её не меняет.
 */
export function parseReplyKeyboardMarkup(msg) {
  const markup = msg?.replyMarkup;
  if (!markup) return null;
  const cls = markup.className || markup.constructor?.name || '';
  if (cls === 'ReplyKeyboardRemove' || cls === 'ReplyKeyboardHide') return [];
  if (!Array.isArray(markup.rows)) return null;
  const first = markup.rows[0]?.buttons?.[0];
  const btnCls = first?.className || first?.constructor?.name || '';
  const looksLikeReply = cls === 'ReplyKeyboardMarkup' || btnCls === 'KeyboardButton';
  if (!looksLikeReply) return null;
  const rows = [];
  for (const row of markup.rows) {
    const texts = [];
    for (const btn of row.buttons || []) {
      const text = String(btn?.text ?? '').trim();
      if (text) texts.push(text);
    }
    if (texts.length) rows.push(texts);
  }
  return rows;
}

/** Описание медиа в Telegram-сообщении. */
export function describeTelegramMedia(msg) {
  if (!msg || !msg.media) return null;
  const mediaCls = msg.media.className || msg.media.constructor?.name || '';
  if (mediaCls === 'MessageMediaWebPage' || mediaCls === 'MessageMediaEmpty') return null;
  if (mediaCls === 'MessageMediaGeo' || mediaCls === 'MessageMediaGeoLive') {
    return { kind: 'geo', filename: null, mime: null, size: 0, downloadable: false };
  }
  if (mediaCls === 'MessageMediaPoll') {
    return { kind: 'poll', filename: null, mime: null, size: 0, downloadable: false };
  }
  if (mediaCls === 'MessageMediaContact') {
    return { kind: 'contact', filename: null, mime: null, size: 0, downloadable: false };
  }
  if (mediaCls !== 'MessageMediaPhoto' && mediaCls !== 'MessageMediaDocument') return null;

  const file = msg.file || {};
  const size = Number(file.size || 0);
  const isSticker = Boolean(msg.sticker) || file.isSticker;
  const isVoice = Boolean(msg.voice) || file.isVoice;
  const isVideo = Boolean(msg.video) || file.isVideo;
  const isAudio = Boolean(msg.audio) || file.isAudio;
  const isGif = Boolean(msg.gif) || file.isGif;

  if (mediaCls === 'MessageMediaPhoto') {
    return {
      kind: 'photo',
      filename: `photo_${msg.id}.jpg`,
      mime: 'image/jpeg',
      size,
      downloadable: true,
    };
  }
  if (isSticker) {
    const mime = file.mimeType || 'image/webp';
    const ext = mime.includes('webm') ? 'webm' : mime.includes('tgs') ? 'tgs' : 'webp';
    return { kind: 'sticker', filename: `sticker_${msg.id}.${ext}`, mime, size, downloadable: true };
  }
  if (isVoice) return { kind: 'voice', filename: `voice_${msg.id}.ogg`, mime: file.mimeType || 'audio/ogg', size, downloadable: true };
  if (isVideo) return { kind: 'video', filename: safeFileName(file.name, `video_${msg.id}.mp4`), mime: file.mimeType || 'video/mp4', size, downloadable: true };
  if (isAudio) return { kind: 'audio', filename: safeFileName(file.name, `audio_${msg.id}.mp3`), mime: file.mimeType || 'audio/mpeg', size, downloadable: true };
  if (isGif) return { kind: 'gif', filename: safeFileName(file.name, `animation_${msg.id}.mp4`), mime: file.mimeType || 'video/mp4', size, downloadable: true };
  return {
    kind: 'document',
    filename: safeFileName(file.name, `file_${msg.id}.bin`),
    mime: file.mimeType || 'application/octet-stream',
    size,
    downloadable: true,
  };
}

export const MEDIA_KIND_LABELS = {
  photo: '📷 Фото',
  sticker: '🩷 Стикер',
  voice: '🎤 Голосовое',
  video: '🎬 Видео',
  audio: '🎵 Аудио',
  gif: '🎞 GIF',
  document: '📎 Файл',
  geo: '📍 Геолокация',
  poll: '📊 Опрос',
  contact: '👤 Контакт',
};

export function messagePreviewText(msg, maxLen = 4000) {
  let text = String(msg?.message ?? '').trim();
  if (!text && msg?.media?.className === 'MessageMediaGeo') {
    text = '📍 Геолокация';
  }
  if (!text && msg?.media?.className === 'MessageMediaPoll' && msg.media.poll?.question) {
    const q = msg.media.poll.question?.text || '';
    text = `📊 Опрос: ${q}`;
  }
  return truncate(text, maxLen);
}
