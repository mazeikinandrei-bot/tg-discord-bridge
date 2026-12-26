import { EmbedBuilder, AttachmentBuilder } from 'discord.js';
import { splitText, truncate, formatBytes } from './format.js';

const COLORS = {
  telegram: 0x229ed9,
  bot: 0x9b59b6,
  warning: 0xe67e22,
};

export function telegramMessageUrl(chat, chatId, msgId) {
  if (!msgId) return null;
  if (chat?.username) return `https://t.me/${chat.username}/${msgId}`;
  const id = String(chatId || '');
  if (id.startsWith('-100')) return `https://t.me/c/${id.slice(4)}/${msgId}`;
  return null;
}

/**
 * Собирает embeds для сообщения (или альбома) из Telegram.
 * filesMeta: [{name, isPhoto}] — имена уже подготовленных вложений.
 */
export function buildTelegramEmbeds({
  text,
  senderName,
  chatTitle,
  isBot = false,
  filesMeta = [],
  existingPhotoUrls = [],
  notes = [],
  url = null,
  edited = false,
}) {
  const content = String(text ?? '').trim();
  const photoNames = filesMeta.filter((f) => f.isPhoto).map((f) => f.name);
  const safeParts = content ? splitText(content, 3800) : [];

  const embeds = [];
  const first = new EmbedBuilder()
    .setColor(isBot ? COLORS.bot : COLORS.telegram)
    .setAuthor({ name: truncate(senderName || 'Telegram', 256) })
    .setFooter({ text: truncate(`Telegram • ${chatTitle || 'чат'}${edited ? ' • изменено' : ''}`, 2048) })
    .setTimestamp(new Date());

  if (url) first.setURL(url);

  const cover = photoNames[0] || existingPhotoUrls[0] || null;
  if (cover) first.setImage(photoNames[0] ? `attachment://${photoNames[0]}` : cover);

  if (safeParts.length) {
    first.setDescription(safeParts[0] || ' ');
  } else if (cover) {
    first.setDescription('📷 Фото');
  } else if (filesMeta.length) {
    first.setDescription('📎 Вложение');
  } else {
    first.setDescription(' ');
  }

  if (notes.length) {
    const value = notes.map((n) => `• ${n}`).join('\n').slice(0, 1024);
    first.addFields({ name: '⚠️ Вложения', value });
  }
  embeds.push(first);

  for (const part of safeParts.slice(1)) {
    if (embeds.length >= 10) break;
    embeds.push(
      new EmbedBuilder()
        .setColor(isBot ? COLORS.bot : COLORS.telegram)
        .setDescription(part)
    );
  }

  const extraPhotos = photoNames.slice(1).concat(existingPhotoUrls.slice(1));
  for (const photo of extraPhotos) {
    if (embeds.length >= 10) break;
    embeds.push(
      new EmbedBuilder()
        .setColor(isBot ? COLORS.bot : COLORS.telegram)
        .setImage(photo.startsWith('attachment://') || photo.startsWith('http') ? photo : `attachment://${photo}`)
    );
  }
  return embeds;
}

/** Превращает [{buffer, name, mime}] в AttachmentBuilder[]. */
export function buildDiscordFiles(files) {
  return (files || []).map((f) => new AttachmentBuilder(f.buffer, { name: f.name, description: f.mime || undefined }));
}

/** Сколько файлов влезет в лимит Discord; возвращает {kept, skipped}. */
export function fitFilesToLimit(files, limitBytes) {
  const kept = [];
  const skipped = [];
  let total = 0;
  for (const f of files) {
    const size = f.buffer?.length || 0;
    if (total + size <= limitBytes) {
      kept.push(f);
      total += size;
    } else {
      skipped.push(f);
    }
  }
  return { kept, skipped };
}

export function skippedFilesNotes(skipped) {
  return skipped.map((f) => `${f.name || 'файл'} (${formatBytes(f.buffer?.length || f.size || 0)}) — превышен лимит загрузки Discord`);
}

export function buildProfileControlsHint() {
  return null;
}
