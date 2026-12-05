import { config, log } from './config.js';
import { getSetting, setSetting } from './db.js';
import { emit } from './events.js';
import { startThread, onTelegramReply } from './orchestrator.js';

/**
 * Telegram bot via native long polling (no external SDK needed).
 * Token comes from env or dashboard settings; bot hot-starts when a token is saved.
 */
const state = {
  running: false,
  botInfo: null,
  lastError: null,
  offset: 0,
  abort: null,
  messagesIn: 0,
  messagesOut: 0,
};

const token = () => getSetting('telegram_token', config.telegram.token) || '';
const allowedUser = () => getSetting('telegram_allowed_user', config.telegram.allowedUserId) || '';

const api = (method, body) =>
  fetch(`https://api.telegram.org/bot${token()}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(65000),
  }).then(r => r.json());

export async function sendMessage(chatId, text) {
  if (!state.running) return;
  state.messagesOut++;
  const chunks = String(text).match(/[\s\S]{1,3900}/g) || [''];
  for (const chunk of chunks) {
    await api('sendMessage', { chat_id: chatId, text: chunk });
  }
  emit('telegram', { direction: 'out', chatId, preview: String(text).slice(0, 120) });
}

export function telegramStatus() {
  return {
    configured: !!token(),
    running: state.running,
    bot: state.botInfo ? { username: state.botInfo.username, id: state.botInfo.id } : null,
    allowedUserId: allowedUser() || null,
    lastError: state.lastError,
    messagesIn: state.messagesIn,
    messagesOut: state.messagesOut,
  };
}

export async function configureTelegram({ botToken, allowedUserId }) {
  if (botToken !== undefined) setSetting('telegram_token', botToken);
  if (allowedUserId !== undefined) setSetting('telegram_allowed_user', allowedUserId);
  stopTelegram();
  if (token()) await startTelegram();
  return telegramStatus();
}

export function stopTelegram() {
  state.running = false;
  state.abort?.abort();
}

export async function startTelegram() {
  if (!token()) { state.lastError = 'No bot token configured'; return; }
  try {
    const me = await api('getMe');
    if (!me.ok) { state.lastError = `getMe failed: ${me.description}`; return; }
    state.botInfo = me.result;
    state.running = true;
    state.lastError = null;
    log('info', `Telegram bot @${me.result.username} online (long polling)`);
    emit('telegram', { direction: 'system', preview: `Bot @${me.result.username} connected` });
    pollLoop();
  } catch (e) {
    state.lastError = e.message;
    log('error', 'Telegram start failed:', e.message);
  }
}

async function pollLoop() {
  while (state.running) {
    try {
      state.abort = new AbortController();
      const res = await fetch(
        `https://api.telegram.org/bot${token()}/getUpdates?timeout=50&offset=${state.offset}&allowed_updates=["message"]`,
        { signal: state.abort.signal },
      );
      const body = await res.json();
      if (!body.ok) { await sleep(3000); continue; }
      for (const upd of body.result) {
        state.offset = upd.update_id + 1;
        handleUpdate(upd).catch(e => log('error', 'telegram update failed', e));
      }
    } catch (e) {
      if (!state.running) break;
      log('warn', 'Telegram poll error:', e.message);
      await sleep(3000);
    }
  }
}

async function handleUpdate(upd) {
  const msg = upd.message;
  if (!msg?.text) return;
  const fromId = String(msg.from?.id || '');
  const allow = allowedUser();
  if (allow && fromId !== String(allow)) {
    await api('sendMessage', { chat_id: msg.chat.id, text: '⛔ Unauthorized. This bot is restricted to its owner.' });
    return;
  }
  state.messagesIn++;
  emit('telegram', { direction: 'in', chatId: msg.chat.id, from: msg.from?.username || fromId, preview: msg.text.slice(0, 120) });

  if (msg.text === '/start') {
    await api('sendMessage', {
      chat_id: msg.chat.id,
      text: '👑 INTENT — CEO Agent online.\n\nSend me any request and I will delegate it through the org (CTO/CMO → specialist agents) and report back with a consolidated answer.\n\nEvery delegation hop is auditable on the dashboard.',
    });
    return;
  }

  await api('sendChatAction', { chat_id: msg.chat.id, action: 'typing' });
  const { threadId } = startThread({
    message: msg.text,
    source: 'telegram',
    chatId: msg.chat.id,
    user: msg.from?.username ? `@${msg.from.username}` : 'user',
  });
  await api('sendMessage', { chat_id: msg.chat.id, text: `✅ Diterima. CEO Agent sedang mendelegasikan… (thread ${threadId})` });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Wire orchestrator's final replies back to Telegram
onTelegramReply(async (chatId, text) => {
  await sendMessage(chatId, `👑 CEO Agent — hasil akhir:\n\n${text}`);
});
