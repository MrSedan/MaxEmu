import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { chromium, type Dialog, type Locator } from 'playwright-core';
import { createEmulator } from '../server';
import type { Message } from '../protocol';

const browser = await chromium.launch({
  executablePath: process.env.CHROME,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const db = new Database(':memory:');
let server = createEmulator(0, db);
const app = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch: () => new Response(`
    <script src="${server.url.origin}/max-web-app.js"></script>
    <a download="meeting.ics" href="data:text/calendar,BEGIN:VCALENDAR%0AEND:VCALENDAR">Save</a>
    <button id="scan">Scan</button><button id="camera">Camera</button>
    <button id="enable" onclick="WebApp.enableClosingConfirmation()">Confirm</button>
    <button id="close" onclick="WebApp.close()">Close</button>
    <output id="result">ready</output>
    <script>
      WebApp.ready();
      WebApp.BackButton.show();
      WebApp.BackButton.onClick(() => result.value = 'back');
      scan.onclick = async () => {
        try { result.value = (await WebApp.openCodeReader(false)).value; }
        catch (error) { result.value = error.name; }
      };
      camera.onclick = async () => {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ video: true });
          result.value = stream.getVideoTracks()[0].readyState;
          stream.getTracks().forEach(track => track.stop());
        } catch (error) { result.value = error.name; }
      };
    </script>`, { headers: { 'content-type': 'text/html' } }),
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

async function answerDialog(action: Locator, answer?: string) {
  const prompt = page.waitForEvent('dialog');
  const click = action.click();
  const dialog = await prompt;
  if (answer === undefined) await dialog.dismiss();
  else await dialog.accept(answer);
  await click;
  return dialog.message();
}

async function warnings() {
  await page.locator('#storage', { hasText: 'В памяти' }).waitFor();
  await page.setViewportSize({ width: 800, height: 720 });
  assert.ok(await page.locator('#clear-chat').evaluate(el =>
    el.getBoundingClientRect().right <= el.parentElement!.getBoundingClientRect().right));
  assert.ok(await page.locator('#base code').evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.locator('#start').click();
  await page.locator('#clear-chat').click();
  assert.match(await page.locator('#clear-history').innerText(), /черновики бота/i);
  await page.locator('#confirm-clear').click();
  await page.locator('#webhook').click();
  await page.locator('#url').fill('http://127.0.0.1/hook');
  assert.match(await answerDialog(page.locator('#subscribe button')), /очередь/i);
  assert.equal(await page.locator('#webhook').getAttribute('aria-pressed'), 'false');
  const response = await fetch(new URL('/updates?marker=0&timeout=0', server.url));
  assert.equal((await response.json() as { updates: unknown[] }).updates.length, 1);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#subscribe button').click();
  await page.locator('#webhook[aria-pressed=true]').click();
  assert.match(await answerDialog(page.locator('#subscribe button')), /очередь/i);
  await page.locator('#subscriptions button').click();
  await page.locator('#disconnect').waitFor();
  await page.locator('#confirm').click();
  await page.locator('#polling[aria-pressed=true]').waitFor();
  await page.setViewportSize({ width: 1280, height: 720 });
}

async function reading() {
  await page.locator('#clear').click();
  await page.locator('#count', { hasText: /^0$/ }).waitFor();
  const second = await context.newPage();
  await second.goto(server.url.href);
  await second.locator('#status.online').waitFor();
  await second.locator('#user').selectOption('102');
  const mids = [];
  for (let i = 1; i <= 26; i++) mids.push(await reply(101, 'Message ' + i));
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
  await page.locator('#messages .bubble').nth(5).evaluate(el => el.scrollIntoView({ block: 'start' }));
  const line = page.locator('#messages .bubble', { hasText: 'Message 7' });
  const position = await line.evaluate(el => el.getBoundingClientRect().top);
  const target = new URL('/messages?message_id=' + mids[0], server.url);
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
  const removed = await fetch(new URL('/messages?message_id=' + mids[5], server.url), { method: 'DELETE' });
  assert.ok(removed.ok);
  await reply(101, 'While offline');
  await page.locator('#messages', { hasText: 'While offline' }).waitFor();
  assert.ok(Math.abs(await line.evaluate(el => el.getBoundingClientRect().top) - position) < 1);
  assert.equal(await page.locator('#user').inputValue(), '101');
  assert.equal(await second.locator('#user').inputValue(), '102');
  await history.evaluate(el => { el.scrollTop = el.scrollHeight; });
  for (let i = 27; i <= 102; i++) await reply(101, 'Message ' + i);
  await page.locator('#messages', { hasText: 'Message 102' }).waitFor();
  assert.equal(await page.locator('#messages .bubble').count(), 100);
  assert.ok(await history.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 1));
  await simultaneousNotices(second);
  await second.close();
}

async function simultaneousNotices(tab: typeof page) {
  const now = Date.now;
  const timestamp = now();
  try {
    Date.now = () => timestamp;
    for (let i = 0; i < 20; i++) {
      await fetch(new URL('/ui/start?user_id=102', server.url), { method: 'POST' });
    }
  } finally {
    Date.now = now;
  }
  const notices = tab.locator('#messages .notice');
  await notices.nth(19).waitFor();
  const line = notices.nth(5);
  await line.evaluate(el => el.scrollIntoView({ block: 'start' }));
  const position = await line.evaluate(el => el.getBoundingClientRect().top);
  await reply(102, 'After the notices');
  await tab.locator('#messages', { hasText: 'After the notices' }).waitFor();
  assert.ok(Math.abs(await line.evaluate(el => el.getBoundingClientRect().top) - position) < 1);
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
  await second.route('**/ui/events', route => route.abort());
  await second.reload();
  await second.locator('#status', { hasText: 'Нет связи' }).waitFor();
  await second.locator('#app-config').click();
  await second.locator('#app-url').fill(app.url.href + 'saved');
  await second.locator('#launch button').click();
  await second.locator('#mini iframe').waitFor();
  await second.locator('#exit').click();
  await second.locator('#open-app').click();
  await second.locator('#mini[open], #dialog[open]').waitFor();
  assert.equal(await second.locator('#mini iframe').count(), 1);
  assert.ok((await second.locator('#mini iframe').getAttribute('src'))!.startsWith(app.url.href + 'saved#'));
  await second.close();
}

async function miniApp() {
  await page.locator('#open-app').click();
  const iframe = page.locator('#mini iframe');
  const frame = page.frameLocator('#mini iframe');
  const result = (hasText: string) => frame.locator('#result', { hasText }).waitFor();
  await result('ready');
  await page.evaluate(() => {
    const app = document.querySelector('iframe')!;
    const data = JSON.stringify({ type: 'WebAppClose' });
    dispatchEvent(new MessageEvent('message', { data, source: window, origin: new URL(app.src).origin }));
    dispatchEvent(new MessageEvent('message', { data, source: app.contentWindow, origin: location.origin }));
  });
  assert.ok(await iframe.isVisible());
  const output = await frame.locator('#result').evaluate((el, host) => {
    const data = 'WebAppBackButtonPressed';
    dispatchEvent(new MessageEvent('message', { data, source: window, origin: host }));
    dispatchEvent(new MessageEvent('message', { data, source: parent, origin: location.origin }));
    return el.textContent;
  }, server.url.origin);
  assert.equal(output, 'ready');
  await page.locator('#back').click();
  await result('back');
  await frame.locator('#camera').click();
  await result('NotAllowedError');
  const sandbox = (await iframe.getAttribute('sandbox'))!;
  assert.match(sandbox, /allow-downloads/);
  assert.doesNotMatch(sandbox, /allow-top-navigation|allow-modals/);
  const pending = page.waitForEvent('download');
  await frame.locator('a').click();
  const download = await pending;
  assert.equal(download.suggestedFilename(), 'meeting.ics');
  assert.equal(await Bun.file(await download.path()).text(), 'BEGIN:VCALENDAR\nEND:VCALENDAR');
  await answerDialog(frame.locator('#scan'));
  await result('AbortError');
  await answerDialog(frame.locator('#scan'), 'TEST:123');
  await result('TEST:123');
  await frame.locator('#enable').click();
  const prompt = page.waitForEvent('dialog');
  const key = page.keyboard.press('Escape');
  const confirmation = await prompt;
  assert.match(confirmation.message(), /Закрыть/);
  await confirmation.dismiss();
  await key;
  assert.ok(await iframe.isVisible());
  const unexpected: string[] = [];
  const dismiss = (dialog: Dialog) => {
    unexpected.push(dialog.message());
    return dialog.dismiss();
  };
  page.on('dialog', dismiss);
  await frame.locator('#enable').evaluate(() => {
    const dialog = document.createElement('dialog');
    document.body.append(dialog);
    dialog.showModal();
  });
  await page.keyboard.press('Escape');
  await frame.locator('dialog').waitFor({ state: 'hidden' });
  await frame.locator('#enable').evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true }));
    window.addEventListener('keydown', event => event.preventDefault(), { once: true });
  });
  await page.keyboard.press('Escape');
  await page.locator('#back').click();
  await result('back');
  page.off('dialog', dismiss);
  assert.deepEqual(unexpected, []);
  assert.match(await answerDialog(page.locator('#exit')), /Закрыть/);
  assert.ok(await iframe.isVisible());
  await answerDialog(frame.locator('#close'), '');
  await iframe.waitFor({ state: 'detached' });
  await page.locator('#app-config').click();
  await page.locator('#allow-camera').check();
  await page.locator('#launch button').click();
  await frame.locator('#camera').click();
  await result('live');
  await page.locator('#exit').click();
  await page.route('**/ui/launch*', route => route.abort(), { times: 1 });
  await page.locator('#open-app').click();
  await page.locator('#app-settings').waitFor();
  assert.equal(await page.locator('#allow-camera').isChecked(), false);
  await page.locator('#close').click();
  await page.locator('#open-app').click();
  await frame.locator('#camera').click();
  await result('NotAllowedError');
  await page.locator('#exit').click();
}

async function faults() {
  await page.setViewportSize({ width: 800, height: 720 });
  const select = page.locator('#fixture');
  const user = page.locator('#user');
  const event = (hasText: string) => page.locator('#events .entry.failed', { hasText }).first().waitFor();
  async function configure(mode: string) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().includes('/ui/fixture?')),
      select.selectOption(mode),
    ]);
    assert.equal(response.status(), 200);
  }
  const send = () => page.evaluate(async () => {
    try {
      const response = await fetch('/messages?user_id=103', {
        method: 'POST', body: JSON.stringify({ text: 'Fixture reply' }),
      });
      await response.json();
      return response.status;
    } catch (error) {
      return (error as Error).name;
    }
  });
  await user.selectOption('103');
  await configure('blocked');
  await user.selectOption('102');
  assert.equal(await select.inputValue(), 'normal');
  await user.selectOption('103');
  assert.equal(await select.inputValue(), 'blocked');
  assert.equal(await send(), 403);
  await event('403');
  await configure('rate_limit');
  assert.equal(await send(), 429);
  await event('429');
  assert.equal(await select.inputValue(), 'normal');
  assert.equal(await page.locator('#messages .bubble').count(), 0);
  await configure('disconnect');
  const failed = send();
  await event('Обрыв');
  await page.locator('#messages .bubble', { hasText: 'Fixture reply' }).waitFor();
  assert.equal(await select.inputValue(), 'normal');
  assert.equal(await failed, 'TypeError');
  assert.equal(await page.locator('#messages .bubble').count(), 1);
  assert.equal(await send(), 200);
}

async function phoneChat() {
  const user = page.locator('#user');
  const composer = page.locator('#composer');
  for (const [width, height] of [[320, 568], [390, 844], [430, 340]]) {
    await page.setViewportSize({ width, height });
    assert.equal(await page.locator('header:visible, aside:visible, #chat-id:visible, #app-config:visible').count(), 0);
    assert.ok((await user.boundingBox())!.y < 60);
    await user.selectOption('105');
    await user.locator('option:checked', { hasText: /^Сотрудник$/ }).waitFor({ state: 'attached' });
    assert.equal(await user.locator('option:checked').innerText(), 'Сотрудник');
    assert.ok(await user.evaluate(el => el.getBoundingClientRect().right <= innerWidth));
    assert.ok(await composer.evaluate(el => el.getBoundingClientRect().bottom === innerHeight));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth &&
      document.documentElement.scrollHeight === innerHeight));
  }
  await page.setViewportSize({ width: 390, height: 844 });
  for (const control of [user, page.locator('#send'), page.locator('#open-app')]) {
    assert.equal(await control.evaluate(el => getComputedStyle(el).getPropertyValue('-webkit-tap-highlight-color')), 'rgba(0, 0, 0, 0)');
  }
  await user.selectOption('101');
  await page.locator('#text').fill('Сообщение с телефона');
  await page.locator('#send').click();
  const bubble = page.locator('#messages .mine', { hasText: 'Сообщение с телефона' });
  await bubble.waitFor();
  await user.selectOption('102');
  assert.equal(await bubble.count(), 0);
  await user.selectOption('101');
  await bubble.waitFor();
  await page.locator('#open-app').click();
  await page.frameLocator('#mini iframe').locator('#result').waitFor();
  assert.equal((await page.locator('#mini iframe').boundingBox())!.width, 390);
  assert.equal(await page.locator('#mini iframe').getAttribute('allow'), "camera 'none'");
  await page.locator('#exit').click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.locator('#events').waitFor();
  await page.locator('#app-config').waitFor();
}

async function phoneCamera() {
  const mobile = await browser.newPage({ hasTouch: true, isMobile: true });
  mobile.setDefaultTimeout(5000);
  await mobile.goto(server.url.href);
  await mobile.locator('#status.online').waitFor();
  for (const [width, height] of [[390, 844], [844, 390]]) {
    await mobile.setViewportSize({ width, height });
    await mobile.locator('#open-app').click();
    const frame = mobile.frameLocator('#mini iframe');
    await frame.locator('#camera').click();
    await frame.locator('#result', { hasText: 'live' }).waitFor();
    await mobile.locator('#exit').click();
  }
  await mobile.route('**/ui/launch*', route => route.abort(), { times: 1 });
  await mobile.locator('#open-app').click();
  await mobile.locator('#app-url').fill(app.url.href);
  assert.ok(await mobile.locator('#allow-camera').isChecked());
  await mobile.locator('#allow-camera').uncheck();
  await mobile.locator('#launch button').click();
  await mobile.locator('#mini iframe').waitFor();
  assert.equal(await mobile.locator('#mini iframe').getAttribute('allow'), "camera 'none'");
  await mobile.close();
}

try {
  await page.goto(server.url.href);
  await page.locator('#status.online').waitFor();
  await warnings();
  await reading();
  await sharedUrl();
  await miniApp();
  await page.locator('#commands').click();
  await page.locator('[data-action=stop]').click();
  await page.locator('#messages .notice', { hasText: 'bot_stopped' }).waitFor();
  await faults();
  await phoneChat();
  await phoneCamera();
} finally {
  await browser.close();
  await app.stop(true);
  await server.stop(true);
  db.close();
}
