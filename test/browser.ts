import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { chromium } from 'playwright-core';
import { createEmulator } from '../server';
import type { Message } from '../protocol';

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const db = new Database(':memory:');
let server = createEmulator(0, db);
const app = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch: () => new Response('<title>Local Mini App</title>', { headers: { 'content-type': 'text/html' } }),
});
const context = await browser.newContext();
context.setDefaultTimeout(5000);
const page = await context.newPage();

async function reply(user: number, text: string) {
  const response = await fetch(new URL('/messages?user_id=' + user, server.url), {
    method: 'POST', body: JSON.stringify({ text }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { message: Message }).message.body.mid;
}

async function warnings() {
  await page.locator('#storage', { hasText: 'В памяти' }).waitFor();
  await page.locator('#start').click();
  await page.locator('#clear-chat').click();
  assert.match(await page.locator('#clear-history').innerText(), /черновики бота/i);
  await page.locator('#confirm-clear').click();
  await page.locator('#webhook').click();
  await page.locator('#url').fill('http://127.0.0.1/hook');
  const prompt = page.waitForEvent('dialog');
  const subscribe = page.locator('#subscribe button').click();
  const dialog = await prompt;
  assert.match(dialog.message(), /очередь/i);
  await dialog.dismiss();
  await subscribe;
  assert.equal(await page.locator('#webhook').getAttribute('aria-pressed'), 'false');
  const response = await fetch(new URL('/updates?marker=0&timeout=0', server.url));
  assert.equal((await response.json() as { updates: unknown[] }).updates.length, 1);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#subscribe button').click();
  await page.locator('#webhook[aria-pressed=true]').click();
  await page.locator('#subscriptions button').click();
  await page.locator('#disconnect').waitFor();
  await page.locator('#confirm').click();
  await page.locator('#polling[aria-pressed=true]').waitFor();
}

async function reading() {
  await page.locator('#clear').click();
  await page.locator('#count', { hasText: /^0$/ }).waitFor();
  const second = await context.newPage();
  await second.goto(server.url.href);
  await second.locator('#status.online').waitFor();
  await second.locator('#user').selectOption('102');
  const firstMid = await reply(101, 'Message 1');
  for (let i = 2; i <= 26; i++) await reply(101, 'Message ' + i);
  await page.locator('#messages .bubble').nth(25).waitFor();
  const history = page.locator('#history');
  assert.ok(await history.evaluate(el => el.scrollTop > 0));
  await history.evaluate(el => { el.scrollTop = 0; });
  const first = await page.locator('#messages .bubble').first().elementHandle();
  await reply(102, 'For Maria');
  await second.locator('#messages', { hasText: 'For Maria' }).waitFor();
  await page.locator('#count', { hasText: /^27$/ }).waitFor();
  assert.equal(await history.evaluate(el => el.scrollTop), 0);
  assert.ok(await first.evaluate(el => el.isConnected));
  const mid = await reply(101, 'Another reply');
  await page.locator('#messages', { hasText: 'Another reply' }).waitFor();
  assert.equal(await history.evaluate(el => el.scrollTop), 0);
  await fetch(new URL('/messages?message_id=' + mid, server.url), { method: 'DELETE' });
  await page.locator('#messages', { hasText: 'Another reply' }).waitFor({ state: 'hidden' });
  assert.equal(await history.evaluate(el => el.scrollTop), 0);
  await history.evaluate(el => { el.scrollTop = 300; });
  const line = page.locator('#messages .bubble', { hasText: 'Message 7' });
  const position = await line.evaluate(el => el.getBoundingClientRect().top);
  const target = new URL('/messages?message_id=' + firstMid, server.url);
  await fetch(target, { method: 'PUT', body: JSON.stringify({ text: 'Taller\nmessage\nabove' }) });
  await page.locator('#messages', { hasText: 'Taller' }).waitFor();
  assert.ok(Math.abs(await line.evaluate(el => el.getBoundingClientRect().top) - position) < 1);
  await fetch(target, { method: 'DELETE' });
  await page.locator('#messages', { hasText: 'Taller' }).waitFor({ state: 'hidden' });
  assert.ok(Math.abs(await line.evaluate(el => el.getBoundingClientRect().top) - position) < 1);
  const port = server.port!;
  await server.stop(true);
  await page.locator('#status:not(.online)').waitFor();
  server = createEmulator(port, db);
  await reply(101, 'While offline');
  await page.locator('#messages', { hasText: 'While offline' }).waitFor();
  assert.ok(Math.abs(await line.evaluate(el => el.getBoundingClientRect().top) - position) < 1);
  assert.equal(await page.locator('#user').inputValue(), '101');
  assert.equal(await second.locator('#user').inputValue(), '102');
  await history.evaluate(el => { el.scrollTop = el.scrollHeight; });
  for (let i = 27; i <= 101; i++) await reply(101, 'Message ' + i);
  await page.locator('#messages', { hasText: 'Message 101' }).waitFor();
  assert.equal(await page.locator('#messages .bubble').count(), 100);
  assert.ok(await history.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 1));
  await second.close();
}

async function sharedUrl() {
  const second = await context.newPage();
  await second.goto(server.url.href);
  await second.locator('#storage', { hasText: 'В памяти' }).waitFor();
  await second.locator('#user').selectOption('102');
  await second.locator('#app-config').click();
  await page.locator('#app-config').click();
  await page.locator('#app-url').fill(app.url.href);
  await page.locator('#launch button').click();
  await page.locator('#mini iframe').waitFor();
  await second.waitForFunction(url => document.querySelector<HTMLInputElement>('#app-url')!.value === url, app.url.href);
  assert.equal(await page.locator('#user').inputValue(), '101');
  assert.equal(await second.locator('#user').inputValue(), '102');
  await page.locator('#exit').click();
  await second.locator('#app-url').fill(app.url.href + 'draft');
  await page.locator('#app-config').click();
  await page.locator('#app-url').fill(app.url.href + 'shared');
  await page.locator('#launch button').click();
  await page.locator('#mini iframe').waitFor();
  assert.equal(await second.locator('#app-url').inputValue(), app.url.href + 'draft');
  await second.locator('#close').click();
  await second.locator('#app-config').click();
  assert.equal(await second.locator('#app-url').inputValue(), app.url.href + 'shared');
  await page.locator('#exit').click();
  await second.close();
}

try {
  await page.goto(server.url.href);
  await page.locator('#status.online').waitFor();
  await warnings();
  await reading();
  await sharedUrl();
} finally {
  await browser.close();
  await app.stop(true);
  await server.stop(true);
  db.close();
}
