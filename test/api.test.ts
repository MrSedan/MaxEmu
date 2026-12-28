import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createEmulator } from '../server';
import { miniAppUrl, type Message, type Update } from '../protocol';

let server: ReturnType<typeof createEmulator>;
beforeEach(() => { server = createEmulator(0); });
afterEach(() => server.stop(true));

function request(path: string, method = 'GET', body?: unknown) {
  return fetch(new URL(path, server.url), {
    method,
    headers: { authorization: 'local', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function api<T>(path: string, method?: string, body?: unknown) {
  const response = await request(path, method, body);
  expect(response.status).toBe(200);
  return await response.json() as T;
}

test('user, chat and bot IDs match in both directions, bot replies do not loop', async () => {
  const me = await api<{ user_id: number; is_bot: boolean }>('/me');
  expect(me.is_bot).toBe(true);
  const { message } = await api<{ message: Message }>('/ui/messages', 'POST', { text: 'Привет!' });
  expect(message.recipient.user_id).toBe(me.user_id);
  expect(message.recipient.chat_type).toBe('dialog');
  for (const target of ['chat_id=' + message.recipient.chat_id, 'user_id=' + message.sender.user_id]) {
    const { message: reply } = await api<{ message: Message }>('/messages?' + target, 'POST', { text: 'Hello' });
    expect(reply.sender.user_id).toBe(me.user_id);
    expect(reply.recipient.user_id).toBe(message.sender.user_id);
    expect(reply.body.seq).toBeGreaterThan(message.body.seq);
  }
  const { updates } = await api<{ updates: Update[] }>('/updates?marker=0&timeout=0');
  expect(updates).toHaveLength(1);
  expect(updates[0]).toMatchObject({ update_type: 'message_created', message });
});

test('chat lookup returns the private dialog for the requested chat ID', async () => {
  expect(await api('/chats/1002')).toMatchObject({
    chat_id: 1002, type: 'dialog', status: 'active', title: null, icon: null, description: null,
    participants_count: 2, is_public: false, last_event_time: 0,
    dialog_with_user: { user_id: 102, first_name: 'Мария', is_bot: false },
  });
  expect((await request('/chats/102')).status).toBe(404);
  expect((await request('/chats/1002/members')).status).toBe(404);
});

test('last_event_time follows starts and messages in the requested dialog only', async () => {
  await api('/ui/start?user_id=101', 'POST', {});
  const { updates } = await api<{ updates: Update[] }>('/updates?timeout=0');
  const { message } = await api<{ message: Message }>('/messages?chat_id=1003', 'POST', { text: 'Hi' });
  expect(await api('/chats/1001')).toMatchObject({ last_event_time: updates[0].timestamp });
  expect(await api('/chats/1003')).toMatchObject({ last_event_time: message.timestamp });
  expect(await api('/chats/1002')).toMatchObject({ last_event_time: 0 });
});

test('bot_stopped identifies the selected user for polling and webhook delivery', async () => {
  await api('/ui/start?user_id=102', 'POST', {});
  await api('/ui/stop?user_id=102', 'POST', {});
  const { updates } = await api<{ updates: Update[] }>('/updates?marker=0&types=bot_stopped&timeout=0');
  expect(updates).toMatchObject([{ update_type: 'bot_stopped', user: { user_id: 102 }, chat_id: 1002 }]);
  expect(await api('/chats/1002')).toMatchObject({ last_event_time: updates[0].timestamp });
  const received = Promise.withResolvers<unknown>();
  const hook = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      received.resolve(await request.json());
      return new Response('OK');
    },
  });
  try {
    await api('/subscriptions', 'POST', { url: hook.url.href, update_types: ['bot_stopped'] });
    await api('/ui/start?user_id=103', 'POST', {});
    await api('/ui/stop?user_id=103', 'POST', {});
    expect(await received.promise).toMatchObject({
      update_type: 'bot_stopped', user: { user_id: 103 }, chat_id: 1003,
    });
  } finally {
    await hook.stop(true);
  }
});

test('blocking applies only to bot sends for the named profile until explicitly reset', async () => {
  const fixture = '/ui/fixture?user_id=102';
  expect((await request('/ui/fixture', 'POST', { mode: 'blocked' })).status).toBe(400);
  expect((await request(fixture, 'POST', { mode: 'typo' })).status).toBe(400);
  expect((await request('/ui/fixture?user_id=999', 'POST', { mode: 'blocked' })).status).toBe(404);
  await api(fixture, 'POST', { mode: 'blocked' });
  for (const target of ['user_id=102', 'chat_id=1002']) {
    const response = await request('/messages?' + target, 'POST', { text: 'Blocked' });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'user.blocked' });
  }
  expect(await api('/chats/1002')).toMatchObject({ last_event_time: 0 });
  await api('/messages?user_id=101', 'POST', { text: 'Other dialog' });
  await api('/ui/messages?user_id=102', 'POST', { text: 'From Maria' });
  expect(await api('/updates?timeout=0&marker=0')).toMatchObject({ updates: [{ update_type: 'message_created' }] });
  await api(fixture, 'POST', { mode: 'normal' });
  await api('/messages?user_id=102', 'POST', { text: 'Allowed' });
});

test('the 429 fixture rejects one concurrent send and supplies Retry-After', async () => {
  await api('/ui/fixture?user_id=103', 'POST', { mode: 'rate_limit' });
  await api('/messages?user_id=102', 'POST', { text: 'Other dialog' });
  const attempts = await Promise.all(['One', 'Two'].map(text =>
    request('/messages?chat_id=1003', 'POST', { text })));
  expect(attempts.map(r => r.status).sort()).toEqual([200, 429]);
  const limited = attempts.find(r => r.status === 429)!;
  expect(limited.headers.get('Retry-After')).toBe('45');
  expect(await limited.json()).toMatchObject({ code: 'too.many.requests' });
  const accepted = await attempts.find(r => r.status === 200)!.json() as { message: Message };
  expect(accepted.message.body.seq).toBe(2);
});

test('inline callback and answer, message edits and deletion', async () => {
  const button = { type: 'callback', text: 'Next', payload: 'page-2' };
  const { message } = await api<{ message: Message }>('/messages?chat_id=1001', 'POST', {
    text: 'Page 1', attachments: [{ type: 'inline_keyboard', payload: { buttons: [[button]] } }],
  });
  const mid = message.body.mid;
  await api('/ui/callback?message_id=' + mid, 'POST', { payload: button.payload });
  const { updates } = await api<{ updates: Update[] }>('/updates?timeout=0');
  const update = updates[0];
  if (update.update_type !== 'message_callback') throw new Error('Expected message_callback');
  expect(update.message).toEqual(message);
  expect(update.callback.payload).toBe('page-2');
  const answer = '/answers?callback_id=' + update.callback.callback_id;
  await api(answer, 'POST', { notification: 'OK', message: { text: 'Page 2', attachments: [] } });
  expect((await api<Message>('/messages/' + mid)).body).toMatchObject({ text: 'Page 2', attachments: [] });
  expect((await request(answer, 'POST', {})).status).toBe(404);
  await api('/messages?message_id=' + mid, 'PUT', { text: 'Edited' });
  expect((await api<Message>('/messages/' + mid)).body.text).toBe('Edited');
  await api('/messages?message_id=' + mid, 'DELETE');
  expect((await request('/messages/' + mid)).status).toBe(404);
});

test('webhook delivers only matching updates, keeps secret private and disables polling', async () => {
  const received = Promise.withResolvers<{ req: Request; body: unknown }>();
  const hook = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      received.resolve({ req, body: await req.json() });
      return new Response('OK');
    },
  });
  try {
    const url = new URL('/hook', hook.url).href;
    const secret = 'local_test';
    const update_types = ['message_created'];
    await api('/subscriptions', 'POST', { url, secret, update_types });
    const data = await api<{ subscriptions: unknown[] }>('/subscriptions');
    expect(data.subscriptions).toEqual([{ url, time: expect.any(Number), update_types }]);
    expect((await request('/updates?timeout=0')).status).toBe(405);
    await api('/ui/start', 'POST', {});
    const { message } = await api<{ message: Message }>('/ui/messages', 'POST', { text: 'Webhook' });
    const { req, body } = await received.promise;
    expect(req.method).toBe('POST');
    expect(req.url).toBe(url);
    expect(req.headers.get('X-Max-Bot-Api-Secret')).toBe(secret);
    expect(body).toMatchObject({ update_type: 'message_created', message });
    await api('/subscriptions?url=' + encodeURIComponent(url), 'DELETE');
    expect(await api('/updates?timeout=0&marker=0')).toMatchObject({ updates: [] });
    await api('/ui/start', 'POST', {});
    expect(await api('/updates?timeout=0')).toMatchObject({ updates: [{ update_type: 'bot_started' }] });
  } finally {
    await hook.stop(true);
  }
});

test('bad URLs, secret, target, text, button and JSON are rejected', async () => {
  const url = 'http://localhost:3000/hook';
  for (const body of [{ url: 'http://example.org/hook' }, { url, secret: 'abc' }, { url, update_types: 'all' }]) {
    expect((await request('/subscriptions', 'POST', body)).status).toBe(400);
  }
  expect((await request('/messages?chat_id=0', 'POST', { text: 'hello' })).status).toBe(404);
  const button = { type: 'link', url: 'javascript:alert(1)', text: 'link' };
  const keyboard = { type: 'inline_keyboard', payload: { buttons: [[button]] } };
  for (const body of [null, {}, { text: 'x'.repeat(4001) }, { attachments: [keyboard] }]) {
    expect((await request('/messages?user_id=101', 'POST', body)).status).toBe(400);
  }
});

test('Mini App URLs use a different port after HTTP and HTTPS defaults are applied', () => {
  const http = new URL('http://127.0.0.1/');
  const https = new URL('https://localhost/');
  expect(miniAppUrl('https://localhost:80/', http)).toBeNull();
  expect(miniAppUrl('http://127.0.0.1:443/', https)).toBeNull();
  expect(miniAppUrl(http.href, new URL('https://localhost:80/'))).toBeNull();
  expect(miniAppUrl(https.href, new URL('http://127.0.0.1:443/'))).toBeNull();
  expect(miniAppUrl(https.href, http)?.href).toBe(https.href);
  expect(miniAppUrl(http.href, https)?.href).toBe(http.href);
});

test('the shared Mini App URL must use a separate loopback HTTP origin', async () => {
  for (const app_url of [
    server.url.href, 'http://localhost:' + server.port, 'https://example.org/', 'file:///tmp/app',
    'http://user:pass@127.0.0.1/', 'javascript:alert(1)',
  ]) {
    expect((await request('/ui/settings', 'POST', { app_url })).status).toBe(400);
  }
  const response = await fetch(new URL('/ui/settings', server.url), {
    method: 'POST', headers: { origin: 'http://localhost' },
    body: JSON.stringify({ app_url: 'http://127.0.0.1/' }),
  });
  expect(response.status).toBe(403);
});

test('one waiting poll blocks other polls and subscriptions, abort releases it', async () => {
  const abort = new AbortController();
  const waiting = fetch(new URL('/updates?timeout=10', server.url), { signal: abort.signal }).catch(() => null);
  await Bun.sleep(50);
  expect((await request('/updates?timeout=0')).status).toBe(405);
  expect((await request('/subscriptions', 'POST', { url: 'http://localhost:3000/hook' })).status).toBe(405);
  abort.abort();
  await waiting;
  await Bun.sleep(50);
  expect((await request('/updates?timeout=0')).status).toBe(200);
});

test('poll times out with a usable marker, ignoring unrelated events', async () => {
  await api('/ui/start', 'POST', {});
  const start = Date.now();
  const page = await api<{ updates: Update[]; marker: number }>('/updates?types=message_created&timeout=1');
  expect(Date.now() - start).toBeGreaterThanOrEqual(950);
  expect(page.updates).toEqual([]);
  await api('/ui/messages', 'POST', { text: 'Next' });
  expect(await api('/updates?marker=' + page.marker + '&timeout=0')).toMatchObject({
    updates: [{ update_type: 'message_created' }],
  });
});

test('switching users changes event IDs and keeps callbacks in the original dialog', async () => {
  await api('/ui/start?user_id=102', 'POST', {});
  await api('/ui/messages?user_id=103', 'POST', { text: 'Hello' });
  const { message } = await api<{ message: Message }>('/messages?user_id=102', 'POST', {
    text: 'Menu',
    attachments: [{ type: 'inline_keyboard', payload: { buttons: [[
      { type: 'callback', text: 'Select', payload: 'choose' },
      { type: 'open_app', text: 'Open', web_app: 'local_bot', payload: 'order_42' },
    ]] } }],
  });
  expect(message.recipient.chat_id).toBe(1002);
  const click = '/ui/callback?message_id=' + message.body.mid;
  expect((await request(click + '&user_id=103', 'POST', { payload: 'choose' })).status).toBe(403);
  await api(click + '&user_id=102', 'POST', { payload: 'choose' });
  expect(await api('/updates?marker=0&timeout=0')).toMatchObject({ updates: [
    { update_type: 'bot_started', user: { user_id: 102 }, chat_id: 1002 },
    { update_type: 'message_created', message: { sender: { user_id: 103 }, recipient: { chat_id: 1003 } } },
    { update_type: 'message_callback', callback: { user: { user_id: 102 }, payload: 'choose' } },
  ] });
});

test('Mini App launch data is signed with local and matches the selected profile', async () => {
  const launch = await api<{ WebAppData: string }>('/ui/launch?user_id=103&startapp=order_42');
  const data = new URLSearchParams(launch.WebAppData);
  expect(JSON.parse(data.get('user')!)).toMatchObject({ id: 103, first_name: 'Иван' });
  expect(JSON.parse(data.get('chat')!)).toEqual({ id: 1003, type: 'DIALOG' });
  expect(data.get('start_param')).toBe('order_42');
  const key = createHmac('sha256', 'WebAppData').update('local').digest();
  const fields = ['auth_date', 'chat', 'ip', 'query_id', 'start_param', 'user'];
  const signed = fields.map(name => name + '=' + data.get(name)).join('\n');
  expect(data.get('hash')).toBe(createHmac('sha256', key).update(signed).digest('hex'));
});

test('all 33 profiles launch the Mini App in their own private dialogs', async () => {
  for (let id = 101; id <= 133; id++) {
    const launch = await api<{ WebAppData: string }>('/ui/launch?user_id=' + id);
    const data = new URLSearchParams(launch.WebAppData);
    expect(JSON.parse(data.get('user')!).id).toBe(id);
    expect(JSON.parse(data.get('chat')!)).toEqual({ id: 900 + id, type: 'DIALOG' });
  }
});

test('the pickup staff profile has its own Mini App identity and dialog', async () => {
  const launch = await api<{ WebAppData: string }>('/ui/launch?user_id=105&startapp=profile');
  const data = new URLSearchParams(launch.WebAppData);
  expect(JSON.parse(data.get('user')!)).toMatchObject({ id: 105, first_name: 'Сотрудник' });
  expect(JSON.parse(data.get('chat')!)).toEqual({ id: 1005, type: 'DIALOG' });
  expect(data.get('start_param')).toBe('profile');
});
