import { createHmac } from 'node:crypto';
import type { Profile } from './protocol';

// This public test key is only for local Mini App development.
const testKey = createHmac('sha256', 'WebAppData').update('local').digest();

export function launchParams({ user, chatId }: Profile, start: string | null) {
  const data = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    chat: JSON.stringify({ id: chatId, type: 'DIALOG' }),
    ip: '127.0.0.1',
    query_id: crypto.randomUUID(),
    user: JSON.stringify({
      id: user.user_id, first_name: user.first_name, last_name: '', username: null,
      language_code: 'ru', photo_url: null,
    }),
  });
  if (start) data.set('start_param', start);
  data.sort();
  const signed = [...data].map(([key, value]) => key + '=' + value).join('\n');
  data.set('hash', createHmac('sha256', testKey).update(signed).digest('hex'));
  return { WebAppData: data.toString(), WebAppPlatform: 'web', WebAppVersion: '26.2.8' };
}
