export const profiles = [
  'Алексей', 'Мария', 'Иван', 'Сергей Елпашев', 'Сотрудник',
  'Ксения', 'Никита', 'Ольга', 'Артём', 'Софья', 'Павел', 'Полина', 'Роман', 'Алина', 'Максим',
  'Анна', 'Даниил', 'Вера', 'Михаил', 'Лиза', 'Тимур', 'Дарья', 'Илья', 'Виктория', 'Егор',
  'Надежда', 'Матвей', 'Амина', 'Андрей', 'Таисия', 'Глеб', 'Екатерина', 'Лев',
].map((first_name, index) => ({
  chatId: 1001 + index, user: { user_id: 101 + index, first_name, is_bot: false },
}));
export type Profile = typeof profiles[number];
type User = Profile['user'];
export const bot = { user_id: 9001, first_name: 'Тестовый бот', name: 'Тестовый бот', username: 'local_bot', is_bot: true };

function effectivePort({ port, protocol }: URL) {
  return port ? Number(port) : protocol === 'https:' ? 443 : 80;
}

export function miniAppUrl(value: string, emulator: URL) {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    ['http:', 'https:'].includes(url.protocol) && url.origin !== emulator.origin &&
    effectivePort(url) !== effectivePort(emulator) && !url.username && !url.password ? url : null;
}

export type Button = { text: string } & (
  { type: 'callback'; payload: string } | { type: 'link'; url: string } |
  { type: 'open_app'; payload?: string; web_app?: string; contact_id?: number }
);

export type Message = {
  sender: User & { last_activity_time: number };
  recipient: { chat_id: number; chat_type: 'dialog'; user_id: number };
  timestamp: number;
  body: {
    mid: string;
    seq: number;
    text: string | null;
    attachments: { type: 'inline_keyboard'; payload: { buttons: Button[][] } }[];
  };
};

export type Update = { timestamp: number; user_locale: string } & (
  { update_type: 'message_created'; message: Message } |
  { update_type: 'bot_started' | 'bot_stopped'; chat_id: number; user: User } |
  { update_type: 'message_callback'; message: Message; callback: {
    callback_id: string; timestamp: number; payload: string; user: User;
  } }
);

export type Subscription = { url: string; time: number; update_types: string[] | null };
export type LogEntry = { title: string; time: number; data: unknown; failed?: boolean };
export type Notice = { started: number; chat_id: number } | { stopped: number; chat_id: number };
export type ChatItem = Message | (Notice & { id: number });
export function itemTime(item: ChatItem) {
  return 'body' in item ? item.timestamp : 'started' in item ? item.started : item.stopped;
}

export const historyLimit = 100;
export type Fixture = 'normal' | 'blocked' | 'rate_limit' | 'disconnect';
export type View = {
  isolated: boolean;
  fixtures: Partial<Record<number, Fixture>>;
  items: ChatItem[];
  events: LogEntry[];
  subscriptions: Subscription[];
  settings: { user_id: number | null; app_url: string | null };
};
export type Change = Partial<View> & {
  append?: ChatItem;
  edit?: Message;
  remove?: { chatId: number; mid: string; prepend?: ChatItem };
  clear?: number;
  app_url?: string;
  notification?: string;
  chatId?: number;
  event?: LogEntry;
};
