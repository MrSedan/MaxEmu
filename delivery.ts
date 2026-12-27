import type { Database } from 'bun:sqlite';
import type { Change, Subscription, Update } from './protocol';

type Webhook = Subscription & { secret?: string };

export function check(condition: unknown, message: string, status = 400): asserts condition {
  if (!condition) throw Object.assign(new Error(message), { status });
}

function integer(query: URLSearchParams, name: string, fallback: number, min: number, max: number) {
  const value = query.get(name);
  if (!value) return fallback;
  check(/^\d+$/.test(value) && Number(value) >= min && Number(value) <= max, 'Invalid ' + name);
  return Number(value);
}

export function createDelivery(
  db: Database,
  log: (title: string, data: unknown, failed?: boolean) => void,
  broadcast: (change: Change) => void,
) {
  db.run(`
    CREATE TABLE IF NOT EXISTS subscriptions (url TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS updates (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
  `);
  const subscriptions = new Map<string, Webhook>();
  for (const row of db.query<{ url: string; data: string }, []>('SELECT * FROM subscriptions').all()) {
    subscriptions.set(row.url, JSON.parse(row.data));
  }
  const last = db.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'updates'");
  let wake: ((type: string) => void) | undefined;

  function list() {
    return [...subscriptions.values()].map(({ url, time, update_types }) => ({ url, time, update_types }));
  }

  function subscribe({ url, update_types = null, secret }: Record<string, unknown>, serverPort: string) {
    check(!wake, 'Long polling is active', 405);
    check(typeof url === 'string' && URL.canParse(url), 'Invalid webhook URL');
    const target = new URL(url);
    check(target.port !== serverPort, 'Use a webhook port different from the emulator port');
    check(['http:', 'https:'].includes(target.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) &&
      !target.username && !target.password && !target.hash, 'Use a local HTTP or HTTPS webhook URL');
    check(update_types === null || (Array.isArray(update_types) &&
      update_types.every(type => typeof type === 'string')), 'Invalid update_types');
    check(secret === undefined || (typeof secret === 'string' && /^[a-zA-Z0-9_-]{5,256}$/.test(secret)),
      'Invalid secret');
    const sub = { url, time: Date.now(), update_types, secret };
    db.run('INSERT OR REPLACE INTO subscriptions (url, data) VALUES (?, ?)', [url, JSON.stringify(sub)]);
    const { changes } = db.run('DELETE FROM updates');
    if (changes) log('Webhook · очередь очищена', { discarded: changes });
    subscriptions.set(url, sub);
    broadcast({ subscriptions: list() });
    return { success: true };
  }

  function unsubscribe(url: string | null) {
    check(url && subscriptions.has(url), 'Subscription not found', 404);
    db.run('DELETE FROM subscriptions WHERE url = ?', [url]);
    subscriptions.delete(url);
    broadcast({ subscriptions: list() });
    return { success: true };
  }

  async function deliver(sub: Webhook, update: Update, attempt = 0) {
    if (subscriptions.get(sub.url) !== sub) return;
    const headers = new Headers({ 'content-type': 'application/json' });
    if (sub.secret) headers.set('X-Max-Bot-Api-Secret', sub.secret);
    let status: number | string;
    try {
      const response = await fetch(sub.url, {
        method: 'POST', headers, body: JSON.stringify(update),
        redirect: 'manual', signal: AbortSignal.timeout(30_000),
      });
      status = response.status;
      await response.body?.cancel();
    } catch (error) {
      status = error instanceof Error ? error.name : 'Error';
    }
    const retry = status !== 200 && attempt < 10 && subscriptions.get(sub.url) === sub;
    const delay = retry ? 60 * 2.5 ** attempt : 0;
    log('Webhook · ' + status, { update_type: update.update_type, status, retry_seconds: delay }, status !== 200);
    if (retry) setTimeout(() => deliver(sub, update, attempt + 1), delay * 1000).unref();
  }

  function publish(update: Update) {
    log(update.update_type, update);
    if (subscriptions.size) {
      for (const sub of subscriptions.values()) {
        if (!sub.update_types?.length || sub.update_types.includes(update.update_type)) {
          void deliver(sub, update);
        }
      }
    } else {
      db.run('INSERT INTO updates (data) VALUES (?)', [JSON.stringify(update)]);
      wake?.(update.update_type);
    }
  }

  async function poll(query: URLSearchParams, signal: AbortSignal) {
    check(!subscriptions.size, 'Webhook is active', 405);
    check(!wake, 'Long polling is active', 405);
    const limit = integer(query, 'limit', 100, 1, 1000);
    const timeout = integer(query, 'timeout', 30, 0, 90);
    const types = query.getAll('types').flatMap(value => value.split(',')).filter(Boolean);
    const marker = !query.get('marker') || query.get('marker') === 'null' ? null :
      integer(query, 'marker', 0, 0, Number.MAX_SAFE_INTEGER);
    if (marker !== null) db.run('DELETE FROM updates WHERE id < ?', [marker]);

    function page() {
      const order = marker === null ? 'DESC' : 'ASC';
      const items = db.query<{ id: number; data: string }, [string | null, number]>(`
        SELECT id, data FROM updates
        WHERE ?1 IS NULL OR json_extract(data, '$.update_type') IN (SELECT value FROM json_each(?1))
        ORDER BY id ${order} LIMIT ?2
      `).all(types.length ? JSON.stringify(types) : null, marker === null ? 1 : limit);
      return {
        updates: items.map(item => JSON.parse(item.data) as Update),
        marker: (items.at(-1)?.id ?? last.get()?.seq ?? 0) + 1,
      };
    }

    const initial = page();
    if (initial.updates.length || !timeout || signal.aborted) return initial;
    return new Promise<typeof initial>(resolve => {
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        wake = undefined;
        resolve(page());
      }
      const timer = setTimeout(finish, timeout * 1000);
      signal.addEventListener('abort', finish);
      wake = type => { if (!types.length || types.includes(type)) finish(); };
    });
  }

  return { poll, publish, subscribe: db.transaction(subscribe), unsubscribe, list };
}
