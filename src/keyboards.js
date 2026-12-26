import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { makeButtonToken } from './store.js';
import { normalizeInlineKeyboard, truncate } from './format.js';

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
  return ButtonStyle.Primary;
}

/**
 * Строит Discord components из inline-клавиатуры Telegram-сообщения.
 * Callback-кнопки сохраняются в store под детерминированным токеном.
 */
export function buildTelegramComponents(msg, chatId, store) {
  const id = String(chatId ?? msg?.chatId ?? '');
  const normalized = normalizeInlineKeyboard(msg);
  if (!normalized.length) return [];

  const rows = [];
  const toRemember = [];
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

  if (toRemember.length && store && typeof store.rememberButtons === 'function') {
    store.rememberButtons(id, msg.id, toRemember);
  }
  return rows;
}
