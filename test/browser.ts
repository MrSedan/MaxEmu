import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createEmulator } from '../server';

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const server = createEmulator(0);
const context = await browser.newContext();
context.setDefaultTimeout(5000);
const page = await context.newPage();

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

try {
  await page.goto(server.url.href);
  await page.locator('#status.online').waitFor();
  await warnings();
} finally {
  await browser.close();
  await server.stop(true);
}
