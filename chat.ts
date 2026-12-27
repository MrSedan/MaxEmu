import type { Database } from 'bun:sqlite';
import { check } from './delivery';
import { bot, profiles, historyLimit, itemTime, type Profile, type ChatItem, type Notice, type Message, type Update, type Change } from './protocol';

const dialogId = "COALESCE(json_extract(data, '$.chat_id'), json_extract(data, '$.recipient.chat_id'))";

function content({ text = null, attachments = [] }: Record<string, unknown>) {
  check(text === null || (typeof text === 'string' && text.length <= 4000), 'Invalid message text');
  const keyboard = attachments ?? [];
  check(Array.isArray(keyboard) && keyboard.length <= 1, 'Expected one inline keyboard at most');
  for (const attachment of keyboard) {
    const buttons = attachment?.payload?.buttons;
    check(attachment?.type === 'inline_keyboard' && Array.isArray(buttons) && buttons.length,
      'Only inline_keyboard attachments are supported');
    for (const row of buttons) {
      check(Array.isArray(row) && row.length, 'Empty keyboard row');
      for (const button of row) {
        check(typeof button?.text === 'string' && button.text.length, 'Invalid button text');
        check((button.type === 'callback' && typeof button.payload === 'string') ||
          (button.type === 'open_app' && (button.payload == null || typeof button.payload === 'string')) ||
          (button.type === 'link' && typeof button.url === 'string' &&
            URL.canParse(button.url) && ['http:', 'https:'].includes(new URL(button.url).protocol)),
        'Expected a callback, open_app or HTTP link button');
      }
    }
  }
  check(text?.trim() || keyboard.length, 'Message is empty');
  return { text, attachments: keyboard };
}

export function createChat(db: Database, publish: (update: Update) => void, broadcast: (change: Change) => void) {
  db.run(`
    CREATE TABLE IF NOT EXISTS chat_items (id INTEGER PRIMARY KEY, mid TEXT UNIQUE, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_history ON chat_items (${dialogId}, id);
    CREATE TABLE IF NOT EXISTS callbacks (id TEXT PRIMARY KEY, mid TEXT NOT NULL REFERENCES chat_items(mid) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS message_sequence (seq INTEGER PRIMARY KEY);
    INSERT INTO message_sequence SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM message_sequence);
  `);
  const rows = db.query<{ id: number; data: string }, [number, number, number]>(
    `SELECT id, data FROM chat_items WHERE ${dialogId} = ? ORDER BY id DESC LIMIT ? OFFSET ?`);
  const byMid = db.query<{ data: string }, [string | null]>('SELECT data FROM chat_items WHERE mid = ?');
  const next = db.query<{ seq: number }, []>('UPDATE message_sequence SET seq = seq + 1 RETURNING seq');

  function chatItem(item: Message | Notice, id: number): ChatItem {
    return 'body' in item ? item : { ...item, id };
  }

  function snapshot(): ChatItem[] {
    return profiles.flatMap(({ chatId }) => rows.all(chatId, historyLimit, 0))
      .sort((a, b) => a.id - b.id).map(row => chatItem(JSON.parse(row.data), row.id));
  }

  function append(item: Message | Notice) {
    const mid = 'body' in item ? item.body.mid : null;
    const result = db.run('INSERT INTO chat_items (mid, data) VALUES (?, ?)', [mid, JSON.stringify(item)]);
    broadcast({ append: chatItem(item, Number(result.lastInsertRowid)) });
  }

  function botEvent({ chatId, user }: Profile, update_type: 'bot_started' | 'bot_stopped') {
    const timestamp = Date.now();
    append(update_type === 'bot_started'
      ? { started: timestamp, chat_id: chatId } : { stopped: timestamp, chat_id: chatId });
    publish({ update_type, timestamp, chat_id: chatId, user, user_locale: 'ru' });
  }

  function send({ chatId, user }: Profile, fromBot: boolean, data: Record<string, unknown>) {
    const timestamp = Date.now();
    const message: Message = {
      sender: { ...(fromBot ? bot : user), last_activity_time: timestamp },
      recipient: { chat_id: chatId, chat_type: 'dialog', user_id: fromBot ? user.user_id : bot.user_id },
      timestamp,
      body: { ...content(data), mid: 'mid.' + crypto.randomUUID(), seq: next.get()!.seq },
    };
    append(message);
    if (!fromBot) publish({ update_type: 'message_created', timestamp, message, user_locale: 'ru' });
    return { message };
  }

  function dialog(id: string) {
    const profile = profiles.find(({ chatId }) => String(chatId) === id);
    check(profile, 'Chat not found', 404);
    const row = rows.get(profile.chatId, 1, 0);
    const last = row && chatItem(JSON.parse(row.data), row.id);
    return {
      chat_id: profile.chatId, type: 'dialog', status: 'active', title: null, icon: null, description: null,
      participants_count: 2, is_public: false, dialog_with_user: profile.user,
      last_event_time: last ? itemTime(last) : 0,
    };
  }

  function get(mid: string | null) {
    const row = byMid.get(mid);
    check(row, 'Message not found', 404);
    return JSON.parse(row.data) as Message;
  }

  function edit(mid: string | null, data: Record<string, unknown>) {
    const message = get(mid);
    check(message.sender.is_bot, 'Cannot edit a user message', 403);
    const body = content({
      text: data.text ?? message.body.text,
      attachments: data.attachments ?? message.body.attachments,
    });
    const updated = { ...message, body: { ...message.body, ...body } };
    db.run('UPDATE chat_items SET data = ? WHERE mid = ?', [JSON.stringify(updated), mid]);
    broadcast({ edit: updated });
  }

  function remove(mid: string | null) {
    const message = get(mid);
    const chatId = message.recipient.chat_id;
    db.run('DELETE FROM chat_items WHERE mid = ?', [mid]);
    const previous = rows.get(chatId, 1, historyLimit - 1);
    const prepend = previous ? chatItem(JSON.parse(previous.data), previous.id) : undefined;
    broadcast({ remove: { chatId, mid: message.body.mid, prepend } });
  }

  function clear({ chatId }: Profile) {
    db.run(`DELETE FROM chat_items WHERE ${dialogId} = ?`, [chatId]);
    broadcast({ clear: chatId });
  }

  function click({ chatId, user }: Profile, mid: string | null, payload: unknown) {
    const message = get(mid);
    check(message.recipient.chat_id === chatId, 'Button belongs to another chat', 403);
    check(typeof payload === 'string' && message.body.attachments[0]?.payload.buttons.flat()
      .some(button => button.type === 'callback' && button.payload === payload), 'Unknown button');
    const timestamp = Date.now();
    const callback_id = crypto.randomUUID();
    db.run('INSERT INTO callbacks (id, mid) VALUES (?, ?)', [callback_id, message.body.mid]);
    publish({
      update_type: 'message_callback', timestamp, message, user_locale: 'ru',
      callback: { timestamp, callback_id, payload, user },
    });
  }

  function answer(id: string | null, { message, notification }: Record<string, unknown>) {
    const mid = id && db.query<{ mid: string }, [string]>('SELECT mid FROM callbacks WHERE id = ?').get(id)?.mid;
    check(id && mid, 'Unknown callback_id', 404);
    check(notification == null || typeof notification === 'string', 'Invalid notification');
    if (message != null) {
      check(typeof message === 'object' && !Array.isArray(message), 'Invalid message');
      edit(mid, message as Record<string, unknown>);
    }
    if (notification) broadcast({ notification, chatId: get(mid).recipient.chat_id });
    db.run('DELETE FROM callbacks WHERE id = ?', [id]);
  }

  return {
    get items() { return snapshot(); },
    dialog, get, edit, remove, clear,
    start: db.transaction((profile: Profile) => botEvent(profile, 'bot_started')),
    stop: db.transaction((profile: Profile) => botEvent(profile, 'bot_stopped')),
    send: db.transaction(send), click: db.transaction(click), answer: db.transaction(answer),
  };
}
