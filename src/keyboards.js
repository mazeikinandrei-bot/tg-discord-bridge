import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { makeButtonToken, makeReplyButtonToken } from './store.js';
import { normalizeInlineKeyboard, parseReplyKeyboardMarkup, truncate } from './format.js';

export function normalizeTelegramUrl(url) {
  const raw = String(url || '').trim();
  const tg = raw.match(/^tg:\/\/resolve\?domain=([^&]+)/i);
  if (tg) return `https://t.me/${tg[1]}`;
  const tgUser = raw.match(/^tg:\/\/user\?id=(\d+)/i);
  if (tgUser) return `tg://user?id=${tgUser[1]}`;
  return raw;
}

function styleForLabel(label) {
  const l = String(label || '').toLowerCase();
  if (/❤|♥|💚|💙|💜|like|лайк|нрав|👍|✅/.test(l)) return ButtonStyle.Success;
  if (/👎|👿|dislike|skip|пропуст|далее|дальше|❌|✖/.test(l)) return ButtonStyle.Danger;
  if (/💤|😴|спать|позже|потом|без\s|отмен|назад/.test(l)) return ButtonStyle.Secondary;
  return ButtonStyle.Primary;
}

/**
 * Строит Discord components из клавиатур Telegram-сообщения.
 * - Inline-кнопки (callback) сохраняются в store под детерминированным токеном (tgb:).
 * - Нижняя (reply) клавиатура бота показывается кнопками tgr:: нажатие отправляет
 *   текст кнопки в чат — так же, как нажатие в Telegram. replyKeyboard можно передать
 *   явно (последняя известная клавиатура чата), иначе берётся из самого сообщения.
 */
export function buildTelegramComponents(msg, chatId, store, { replyKeyboard } = {}) {
  const id = String(chatId ?? msg?.chatId ?? '');
  const normalized = normalizeInlineKeyboard(msg);

  const rows = [];
  const toRemember = [];
  const toRememberReply = [];
  outer: for (const row of normalized) {
    if (rows.length >= 5) break;
    const buttons = [];
    for (const b of row.buttons) {
      if (buttons.length >= 5) break;
      const label = truncate(b.text, 80);
      if (b.kind === 'callback') {
        const token = makeButtonToken(id, msg.id, b.data);
        toRemember.push({ token, data: b.data });
        buttons.push(
          new ButtonBuilder()
            .setCustomId(`tgb:${token}`)
            .setLabel(label)
            .setStyle(styleForLabel(label))
        );
      } else if (b.kind === 'url') {
        const url = normalizeTelegramUrl(b.url);
        if (/^https?:\/\//i.test(url)) {
          buttons.push(new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url));
        }
      }
      if (buttons.length === 5) break outer;
    }
    if (buttons.length) rows.push(new ActionRowBuilder().addComponents(...buttons));
  }

  const replyRows = Array.isArray(replyKeyboard) ? replyKeyboard : parseReplyKeyboardMarkup(msg);
  if (Array.isArray(replyRows) && replyRows.length) {
    const usedLabels = new Set(rows.flatMap((r) => r.components.map((c) => c.data?.label || '')));
    for (const texts of replyRows) {
      if (rows.length >= 5) break;
      const buttons = [];
      for (const text of texts) {
        if (buttons.length >= 5) break;
        const label = truncate(text, 80);
        if (usedLabels.has(label)) continue;
        usedLabels.add(label);
        const token = makeReplyButtonToken(id, text);
        toRememberReply.push({ token, text });
        buttons.push(
          new ButtonBuilder()
            .setCustomId(`tgr:${token}`)
            .setLabel(label)
            .setStyle(styleForLabel(label))
        );
      }
      if (buttons.length) rows.push(new ActionRowBuilder().addComponents(...buttons));
    }
  }

  if (toRemember.length && store && typeof store.rememberButtons === 'function') {
    store.rememberButtons(id, msg.id, toRemember);
  }
  if (toRememberReply.length && store && typeof store.rememberReplyButtons === 'function') {
    store.rememberReplyButtons(id, toRememberReply);
  }
  return rows;
}
