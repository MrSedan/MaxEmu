import { check } from './delivery';
import { bot, type Profile, type ChatItem, type Message, type Update, type Change } from './protocol';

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

export function createChat(publish: (update: Update) => void, broadcast: (change: Change) => void) {
  const items: ChatItem[] = [];
  const callbacks = new Map<string, string>();
  let seq = 0;

  function start({ chatId, user }: Profile) {
    const timestamp = Date.now();
    items.push({ started: timestamp, chat_id: chatId });
    broadcast({ items });
    publish({ update_type: 'bot_started', timestamp, chat_id: chatId, user, user_locale: 'ru' });
  }

  function send({ chatId, user }: Profile, fromBot: boolean, data: Record<string, unknown>) {
    const timestamp = Date.now();
    const message: Message = {
      sender: { ...(fromBot ? bot : user), last_activity_time: timestamp },
      recipient: { chat_id: chatId, chat_type: 'dialog', user_id: fromBot ? user.user_id : bot.user_id },
      timestamp,
      body: { ...content(data), mid: 'mid.' + crypto.randomUUID(), seq: ++seq },
    };
    items.push(message);
    broadcast({ items });
    if (!fromBot) publish({ update_type: 'message_created', timestamp, message, user_locale: 'ru' });
    return { message };
  }

  function get(mid: string | null) {
    const item = items.find(item => 'body' in item && item.body.mid === mid);
    check(item && 'body' in item, 'Message not found', 404);
    return item;
  }

  function edit(mid: string | null, data: Record<string, unknown>) {
    const message = get(mid);
    check(message.sender.is_bot, 'Cannot edit a user message', 403);
    const body = content({
      text: data.text ?? message.body.text,
      attachments: data.attachments ?? message.body.attachments,
    });
    items[items.indexOf(message)] = { ...message, body: { ...message.body, ...body } };
    broadcast({ items });
  }

  function remove(mid: string | null) {
    items.splice(items.indexOf(get(mid)), 1);
    broadcast({ items });
  }

  function click({ chatId, user }: Profile, mid: string | null, payload: unknown) {
    const message = get(mid);
    check(message.recipient.chat_id === chatId, 'Button belongs to another chat', 403);
    check(typeof payload === 'string' && message.body.attachments[0]?.payload.buttons.flat()
      .some(button => button.type === 'callback' && button.payload === payload), 'Unknown button');
    const timestamp = Date.now();
    const callback_id = crypto.randomUUID();
    callbacks.set(callback_id, message.body.mid);
    publish({
      update_type: 'message_callback', timestamp, message, user_locale: 'ru',
      callback: { timestamp, callback_id, payload, user },
    });
  }

  function answer(id: string | null, { message, notification }: Record<string, unknown>) {
    const mid = id && callbacks.get(id);
    check(id && mid, 'Unknown callback_id', 404);
    check(notification == null || typeof notification === 'string', 'Invalid notification');
    if (message != null) {
      check(typeof message === 'object' && !Array.isArray(message), 'Invalid message');
      edit(mid, message as Record<string, unknown>);
    }
    if (notification) broadcast({ notification, chatId: get(mid).recipient.chat_id });
    callbacks.delete(id);
  }

  return { items, start, send, get, edit, remove, click, answer };
}
