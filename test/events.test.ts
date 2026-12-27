import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createEmulator } from '../server';
import type { Change, Message, View } from '../protocol';

let server: ReturnType<typeof createEmulator>;
beforeEach(() => { server = createEmulator(0); });
afterEach(() => server.stop(true));

async function request(path: string, method: string, body?: unknown) {
  const response = await fetch(new URL(path, server.url), { method, body: JSON.stringify(body) });
  expect(response.status).toBe(200);
  return response.json();
}

async function events() {
  const response = await fetch(new URL('/ui/events', server.url));
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async () => {
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Stream closed');
      buffer += decoder.decode(value, { stream: true });
    }
    const end = buffer.indexOf('\n\n');
    const data = buffer.slice('data: '.length, end);
    buffer = buffer.slice(end + 2);
    return JSON.parse(data) as Change;
  };
}

test('only connections and reconnections receive snapshots, chat changes identify one item', async () => {
  const next = await events();
  expect((await next()).items).toEqual([]);
  await request('/ui/start?user_id=101', 'POST');
  const start = await next();
  expect(start).toEqual({ append: { id: expect.any(Number), chat_id: 1001, started: expect.any(Number) } });
  const joined = await events();
  expect((await joined()).items).toEqual([start.append!]);
  expect((await next()).event?.title).toBe('bot_started');
  const { message } = await request('/messages?user_id=102', 'POST', { text: 'Привет' }) as { message: Message };
  expect(await next()).toEqual({ append: message });
  expect((await next()).event?.title).toBe('POST /messages');
  const mid = message.body.mid;
  await request('/messages?message_id=' + mid, 'PUT', { text: 'Edited' });
  const edited = { ...message, body: { ...message.body, text: 'Edited' } };
  expect(await next()).toEqual({ edit: edited });
  expect((await next()).event?.title).toBe('PUT /messages');
  await request('/ui/messages?user_id=101', 'DELETE');
  expect(await next()).toEqual({ clear: 1001 });
  const reconnect = await events();
  expect((await reconnect()).items).toEqual([edited]);
  await request('/messages?message_id=' + mid, 'DELETE');
  const removal = { remove: { chatId: 1002, mid } };
  expect(await next()).toEqual(removal);
  expect(await reconnect()).toEqual(removal);
});

test('each dialog keeps 100 recent items in view without deleting earlier messages', async () => {
  await request('/ui/start?user_id=103', 'POST');
  const messages = [];
  for (let i = 0; i < 101; i++) {
    const { message } = await request('/messages?user_id=101', 'POST', { text: String(i) }) as { message: Message };
    messages.push(message);
  }
  const next = await events();
  const snapshot = await next() as View;
  expect(snapshot.items).toEqual([{ id: expect.any(Number), chat_id: 1003, started: expect.any(Number) }, ...messages.slice(1)]);
  expect(snapshot.events).toHaveLength(100);
  const mid = messages.at(-1)!.body.mid;
  await request('/messages?message_id=' + mid, 'DELETE');
  expect(await next()).toEqual({ remove: { chatId: 1001, mid, prepend: messages[0] } });
  expect(await request('/messages/' + messages[0].body.mid, 'GET')).toEqual(messages[0]);
  const reconnect = await events();
  expect((await reconnect()).items?.slice(1)).toEqual(messages.slice(0, -1));
});

test('a saved Mini App URL reaches every tab without changing its user', async () => {
  const first = await events();
  const second = await events();
  await first();
  await second();
  await request('/ui/settings?user_id=102', 'POST', {});
  const app_url = 'http://localhost/shop?test=1';
  await request('/ui/settings?user_id=103', 'POST', { app_url });
  expect(await first()).toEqual({ app_url });
  expect(await second()).toEqual({ app_url });
  const reconnect = await events();
  expect((await reconnect()).settings).toEqual({ user_id: 103, app_url });
});

test('disconnect accepts exactly one message, resets the fixture and loses the HTTP response', async () => {
  const next = await events();
  await next();
  await request('/ui/fixture?user_id=101', 'POST', { mode: 'disconnect' });
  expect(await next()).toEqual({ fixtures: { 1001: 'disconnect' } });
  const path = '/messages?chat_id=1001';
  const pending = fetch(new URL(path, server.url), {
    method: 'POST', body: JSON.stringify({ text: 'Accepted once' }),
  }).then(response => response.json()).catch(error => error);
  const sent = (await next()).append as Message;
  expect(sent.body.text).toBe('Accepted once');
  expect(await next()).toEqual({ fixtures: {} });
  expect((await next()).event?.data).toMatchObject({ accepted: true, message_id: sent.body.mid });
  const reconnect = await events();
  expect((await reconnect()).items).toEqual([sent]);
  await request(path, 'POST', { text: 'Recovered' });
  expect(await pending).toMatchObject({ code: 'ECONNRESET' });
});
