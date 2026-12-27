import { afterEach, beforeEach, test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmulator } from '../server';
import type { Message, Update, View } from '../protocol';

let dir: string;
let db: Database;
let server: ReturnType<typeof createEmulator>;

function start() {
  db = new Database(join(dir, 'emulator.sqlite'));
  server = createEmulator(0, db);
}

async function stop() {
  await server.stop(true);
  db.close();
}

async function restart() {
  await stop();
  start();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'max-restart-'));
  start();
});

afterEach(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
});

function request(path: string, method = 'GET', body?: unknown) {
  return fetch(new URL(path, server.url), {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await request(path, method, body);
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

async function initialView(): Promise<View> {
  const stream = await request('/ui/events');
  const reader = stream.body!.getReader();
  const { value } = await reader.read();
  await reader.cancel();
  return JSON.parse(new TextDecoder().decode(value).slice('data: '.length));
}

test('new sessions restore the Mini App URL and the last selected user', async () => {
  const app_url = 'http://127.0.0.1:5173/shop?test=1';
  await api('/ui/settings?user_id=102', 'POST', { app_url });
  await api('/ui/settings?user_id=103', 'POST', {});
  await restart();
  expect((await initialView()).settings).toEqual({ user_id: 103, app_url });
});

test('switching to webhooks records the discarded queue, even after clearing the chat', async () => {
  await api('/ui/start', 'POST', {});
  await api('/ui/messages', 'POST', { text: 'Pending' });
  await api('/ui/messages?user_id=101', 'DELETE');
  const url = 'http://127.0.0.1/hook';
  await api('/subscriptions', 'POST', { url });
  const view = await initialView();
  expect(view.isolated).toBe(false);
  expect(view.events).toContainEqual(expect.objectContaining({ data: { discarded: 2 } }));
  await api('/subscriptions?url=' + encodeURIComponent(url), 'DELETE');
  expect(await api('/updates?marker=0&timeout=0')).toMatchObject({ updates: [] });
});

test('delivery fixtures never persist to SQLite', async () => {
  await api('/ui/fixture?user_id=101', 'POST', { mode: 'blocked' });
  expect((await initialView()).fixtures).toEqual({ 1001: 'blocked' });
  await restart();
  expect((await initialView()).fixtures).toEqual({});
  await api('/messages?user_id=101', 'POST', { text: 'Normal again' });
});

test('webhook subscriptions survive restart without exposing secrets', async () => {
  const received = Promise.withResolvers<{ headers: Headers; body: unknown }>();
  const hook = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      received.resolve({ headers: req.headers, body: await req.json() });
      return new Response('OK');
    },
  });
  try {
    const url = new URL('/hook', hook.url).href;
    const secret = 'restart_secret';
    const update_types = ['message_created'];
    await api('/subscriptions', 'POST', { url, secret, update_types });
    await restart();

    const listed = await api<Pick<View, 'subscriptions'>>('/subscriptions');
    expect(listed.subscriptions).toEqual([{ url, time: expect.any(Number), update_types }]);
    expect(JSON.stringify(listed)).not.toContain(secret);

    expect((await request('/updates?timeout=0')).status).toBe(405);
    await api('/ui/start', 'POST', {});
    await api('/ui/messages', 'POST', { text: 'after restart' });
    const { headers, body } = await received.promise;
    expect(headers.get('X-Max-Bot-Api-Secret')).toBe(secret);
    expect(body).toMatchObject({
      update_type: 'message_created',
      message: { body: { text: 'after restart' } },
    });

    await api('/subscriptions?url=' + encodeURIComponent(url), 'DELETE');
    await restart();
    expect(await api('/subscriptions')).toEqual({ subscriptions: [] });
    expect((await request('/updates?timeout=0')).status).toBe(200);
  } finally {
    await hook.stop(true);
  }
});

test('all dialogs retain starts, messages, edits, deletions and sequence numbers', async () => {
  await api('/ui/start?user_id=102', 'POST', {});
  const { message } = await api<{ message: Message }>('/ui/messages?user_id=101', 'POST', { text: 'Hello' });
  const { message: reply } = await api<{ message: Message }>('/messages?chat_id=1002', 'POST', { text: 'Before' });
  await api('/messages?message_id=' + reply.body.mid, 'PUT', { text: 'After' });
  const { message: deleted } = await api<{ message: Message }>('/messages?user_id=103', 'POST', { text: 'Delete' });
  await api('/messages?message_id=' + deleted.body.mid, 'DELETE');
  await restart();

  expect(await api('/messages/' + message.body.mid)).toEqual(message);
  expect((await request('/messages/' + deleted.body.mid)).status).toBe(404);
  const view = await initialView();
  expect(view.items).toMatchObject([
    { id: expect.any(Number), chat_id: 1002, started: expect.any(Number) }, message,
    { recipient: { chat_id: 1002 }, body: { mid: reply.body.mid, text: 'After' } },
  ]);
  const next = await api<{ message: Message }>('/messages?user_id=103', 'POST', { text: 'Next' });
  expect(next.message.body.seq).toBe(deleted.body.seq + 1);
});

test('clearing a chat removes only its history and preserves pending updates', async () => {
  await api('/ui/start?user_id=102', 'POST', {});
  const { message } = await api<{ message: Message }>('/ui/messages?user_id=101', 'POST', { text: 'Keep' });
  await api('/ui/messages?user_id=102', 'POST', { text: 'Clear' });
  const { message: reply } = await api<{ message: Message }>('/messages?chat_id=1002', 'POST', { text: 'Reply' });
  const { events } = await initialView();

  await api('/ui/messages?user_id=102', 'DELETE');
  expect(await initialView()).toMatchObject({ items: [message], events });
  expect(await api('/chats/1002')).toMatchObject({ last_event_time: 0 });
  expect((await request('/messages/' + reply.body.mid)).status).toBe(404);
  await restart();

  expect((await initialView()).items).toEqual([message]);
  expect(await api('/updates?timeout=0&marker=0')).toMatchObject({
    updates: [{ update_type: 'bot_started' }, { message }, { message: { body: { text: 'Clear' } } }],
  });
  const next = await api<{ message: Message }>('/ui/messages?user_id=102', 'POST', { text: 'Next' });
  expect(next.message.body.seq).toBe(reply.body.seq + 1);
});

test('polling resumes with pending callbacks and never replays acknowledged events', async () => {
  const { message } = await api<{ message: Message }>('/messages?chat_id=1001', 'POST', {
    text: 'Menu', attachments: [{ type: 'inline_keyboard', payload: { buttons: [
      [{ type: 'callback', text: 'Go', payload: 'go' }],
    ] } }],
  });
  await api('/ui/start', 'POST', {});
  const page = await api<{ marker: number }>('/updates?timeout=0');
  await api('/updates?timeout=0&marker=' + page.marker);
  await api('/ui/callback?message_id=' + message.body.mid, 'POST', { payload: 'go' });
  await restart();

  const pending = await api<{ marker: number; updates: Update[] }>('/updates?timeout=0&marker=0');
  expect(pending.updates).toHaveLength(1);
  const click = pending.updates[0];
  if (click.update_type !== 'message_callback') throw new Error('Expected message_callback');
  const answer = '/answers?callback_id=' + click.callback.callback_id;
  await api(answer, 'POST', { message: { text: 'Done' } });
  await api('/updates?timeout=0&marker=' + pending.marker);
  await restart();
  expect((await request(answer, 'POST', {})).status).toBe(404);
  expect(await api('/updates?timeout=0&marker=0')).toEqual({ updates: [], marker: pending.marker });
  await api('/ui/start', 'POST', {});
  expect(await api('/updates?timeout=0&marker=' + pending.marker)).toMatchObject({
    marker: pending.marker + 1, updates: [{ update_type: 'bot_started' }],
  });
});
