import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import index from './web/index.html';
import { createChat } from './chat';
import { check, createDelivery } from './delivery';
import { bot, miniAppUrl, profiles, type Change, type LogEntry, type View } from './protocol';
import { launchParams } from './launch';

const bridge = await Bun.build({
  entrypoints: [import.meta.dir + '/web/bridge.ts'], format: 'iife', target: 'browser',
});

function profile(query: URLSearchParams) {
  if (!query.has('chat_id') && !query.has('user_id')) return profiles[0];
  const selected = profiles.find(({ chatId, user }) => query.has('chat_id')
    ? String(chatId) === query.get('chat_id')
    : String(user.user_id) === query.get('user_id'));
  check(selected, 'Unknown chat or user', 404);
  return selected;
}

async function readBody(request: Request) {
  const value = await request.json().catch(() => null);
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected a JSON object');
  return value as Record<string, unknown>;
}

export function createEmulator(port: number, db = new Database(':memory:')) {
  db.run(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id = 1), user_id INTEGER, app_url TEXT);
    INSERT OR IGNORE INTO settings (id) VALUES (1);
  `);
  const settings = db.query<View['settings'], []>('SELECT user_id, app_url FROM settings');
  const clients = new Set<(change: Change) => void>();
  const events: LogEntry[] = [];
  const delivery = createDelivery(db, log, broadcast);
  const chat = createChat(db, delivery.publish, broadcast);

  function broadcast(change: Change) {
    for (const send of clients) send(change);
  }

  function log(title: string, data: unknown) {
    const event = { title, data, time: Date.now() };
    events.unshift(event);
    if (events.length > 100) events.pop();
    broadcast({ event });
  }

  function stream() {
    let send: (change: Change) => void;
    const body = new ReadableStream({
      start(controller) {
        send = change => controller.enqueue('data: ' + JSON.stringify(change) + '\n\n');
        clients.add(send);
        send({
          isolated: db.filename === ':memory:', items: chat.items,
          subscriptions: delivery.list(), events, settings: settings.get()!,
        });
      },
      cancel() { clients.delete(send); },
    });
    return new Response(body, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
    });
  }

  async function handle(route: string, query: URLSearchParams, request: Request) {
    const mid = query.get('message_id');
    switch (route) {
      case 'GET /me':
        return { ...bot, last_activity_time: Date.now(), description: null, commands: [] };
      case 'GET /updates':
        return delivery.poll(query, request.signal);
      case 'GET /subscriptions':
        return { subscriptions: delivery.list() };
      case 'POST /subscriptions':
        return delivery.subscribe(await readBody(request), new URL(request.url).port);
      case 'DELETE /subscriptions':
        return delivery.unsubscribe(query.get('url'));
      case 'POST /ui/start':
        chat.start(profile(query));
        break;
      case 'POST /ui/stop':
        check(query.has('user_id') && !query.has('chat_id'), 'Specify user_id');
        chat.stop(profile(query));
        break;
      case 'GET /ui/launch':
        return launchParams(profile(query), query.get('startapp'));
      case 'POST /ui/settings': {
        const { app_url } = await readBody(request);
        check(app_url === undefined || (typeof app_url === 'string' && miniAppUrl(app_url, new URL(request.url))),
          'Invalid app_url');
        const changed = app_url !== undefined && app_url !== settings.get()!.app_url;
        db.run('UPDATE settings SET user_id = ?, app_url = COALESCE(?, app_url)',
          [profile(query).user.user_id, app_url ?? null]);
        if (changed) broadcast({ app_url });
        break;
      }
      case 'DELETE /ui/events':
        events.length = 0;
        broadcast({ events });
        break;
      case 'POST /ui/messages': {
        const { text } = await readBody(request);
        return chat.send(profile(query), false, { text });
      }
      case 'DELETE /ui/messages':
        check(query.has('user_id') && !query.has('chat_id'), 'Specify user_id');
        chat.clear(profile(query));
        break;
      case 'POST /ui/callback':
        chat.click(profile(query), mid, (await readBody(request)).payload);
        break;
      case 'POST /messages':
        check(query.has('chat_id') !== query.has('user_id'), 'Specify either chat_id or user_id');
        return chat.send(profile(query), true, await readBody(request));
      case 'PUT /messages':
        chat.edit(mid, await readBody(request));
        break;
      case 'DELETE /messages':
        chat.remove(mid);
        break;
      case 'POST /answers':
        chat.answer(query.get('callback_id'), await readBody(request));
        break;
      default:
        if (route.startsWith('GET /chats/')) return chat.dialog(route.slice('GET /chats/'.length));
        if (route.startsWith('GET /messages/')) return chat.get(route.slice('GET /messages/'.length));
        check(false, 'Unknown endpoint', 404);
    }
    return { success: true };
  }

  return Bun.serve({
    hostname: '127.0.0.1', port, development: false,
    routes: { '/': index, '/max-web-app.js': new Response(bridge.outputs[0], {
      headers: { 'content-type': 'text/javascript' },
    }) },
    maxRequestBodySize: 1024 * 1024,
    async fetch(request, server) {
      const url = new URL(request.url);
      const route = request.method + ' ' + url.pathname;
      try {
        const origin = request.headers.get('origin');
        check(['localhost', '127.0.0.1'].includes(url.hostname) &&
          (!origin || origin === url.origin), 'Local requests only', 403);
        if (route === 'GET /ui/events') {
          server.timeout(request, 0);
          return stream();
        }
        if (route === 'GET /updates') server.timeout(request, 95);
        const result = await handle(route, url.searchParams, request);
        if (!url.pathname.startsWith('/ui/')) log(route, result);
        return Response.json(result);
      } catch (error) {
        if (!(error instanceof Error && 'status' in error && typeof error.status === 'number')) {
          console.error(error);
          return Response.json({ code: 'internal', message: 'Internal error' }, { status: 500 });
        }
        const { status, message } = error;
        const code = status === 404 ? 'not.found' : status === 405 ? 'method.not.allowed' :
          status === 403 ? 'access.denied' : 'invalid.request';
        log(route, { code, message });
        return Response.json({ code, message }, { status });
      }
    },
  });
}

if (import.meta.main) {
  if (Bun.argv.includes('--isolated')) {
    const server = createEmulator(Number(Bun.env.PORT ?? 0));
    console.log('MAX Emulator (in memory)  ' + server.url);
  } else {
    const directory = import.meta.dir + '/data';
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const server = createEmulator(Number(Bun.env.PORT ?? 8081), new Database(directory + '/emulator.sqlite'));
    console.log('MAX Emulator  ' + server.url);
  }
}
