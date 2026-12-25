import { test, expect, beforeEach, afterEach } from 'bun:test';
import { createEmulator } from '../server';

type Update = {
  update_type: string;
  timestamp: number;
  message?: { body: { mid?: string; text: string } };
};

type UpdatesResponse = {
  updates: Update[];
  marker: number;
};

let server: ReturnType<typeof createEmulator>;

beforeEach(() => {
  server = createEmulator(0);
});

afterEach(() => {
  server.stop(true);
});

const post = (path: string, body: unknown) =>
  fetch(new URL(path, server.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

async function updates(query = ''): Promise<UpdatesResponse> {
  const res = await fetch(new URL(`/updates${query}`, server.url));
  expect(res.status).toBe(200);
  return (await res.json()) as UpdatesResponse;
}

async function message(text: string): Promise<void> {
  const res = await post('/ui/messages', { text });
  expect(res.status).toBe(200);
}

async function start(): Promise<void> {
  const res = await post('/ui/start', {});
  expect(res.status).toBe(200);
}

test('only latest without marker', async () => {
  await message('first');
  await message('last');
  const body = await updates('?timeout=0');
  expect(typeof body.marker).toBe('number');
  expect(body.updates.length).toBe(1);
  const [u] = body.updates;
  expect(u?.update_type).toBe('message_created');
  expect(typeof u?.timestamp).toBe('number');
  expect(u?.message?.body.text).toBe('last');
  expect(u?.message?.body.mid).toBeTruthy();
});

test('marker paging and limit', async () => {
  for (const text of ['one', 'two', 'three']) await message(text);
  const page1 = await updates('?timeout=0&marker=0&limit=2');
  expect(page1.updates.map((u) => u.message?.body.text)).toEqual(['one', 'two']);
  expect(typeof page1.marker).toBe('number');
  const page2 = await updates(`?timeout=0&marker=${page1.marker}&limit=2`);
  expect(page2.updates.map((u) => u.message?.body.text)).toEqual(['three']);
  const done = await updates(`?timeout=0&marker=${page2.marker}`);
  expect(done.updates).toEqual([]);
});

test('no duplicate after acknowledgement', async () => {
  await message('one');
  const first = await updates('?timeout=0&marker=0');
  expect(first.updates.length).toBe(1);
  await message('two');
  const second = await updates(`?timeout=0&marker=${first.marker}`);
  expect(second.updates.map((u) => u.message?.body.text)).toEqual(['two']);
  const again = await updates(`?timeout=0&marker=${second.marker}`);
  expect(again.updates).toEqual([]);
  const replayed = await updates('?timeout=0&marker=0');
  expect(replayed.updates).toEqual([]);
});

test('types filter', async () => {
  await message('hello');
  await start();
  const onlyMessages = await updates('?timeout=0&marker=0&types=message_created');
  expect(onlyMessages.updates.map((u) => u.update_type)).toEqual(['message_created']);
  const onlyStarted = await updates('?timeout=0&marker=0&types=bot_started');
  expect(onlyStarted.updates.map((u) => u.update_type)).toEqual(['bot_started']);
  expect(typeof onlyStarted.updates[0]?.timestamp).toBe('number');
  const both = await updates('?timeout=0&marker=0&types=message_created,bot_started');
  expect(both.updates.map((u) => u.update_type)).toEqual(['message_created', 'bot_started']);
});

test('waiting poll wakes on a message', async () => {
  const started = Date.now();
  const pending = updates('?timeout=5&marker=0');
  await new Promise((resolve) => setTimeout(resolve, 100));
  await message('wake');
  const body = await pending;
  expect(Date.now() - started).toBeLessThan(4000);
  expect(body.updates.length).toBe(1);
  expect(body.updates[0]?.message?.body.text).toBe('wake');
  expect(typeof body.marker).toBe('number');
});

test('invalid timeout is rejected', async () => {
  const res = await fetch(new URL('/updates?timeout=91', server.url));
  expect(res.status).toBe(400);
});
