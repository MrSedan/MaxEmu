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

export function createDelivery(log: (title: string, data: unknown) => void, broadcast: (change: Change) => void) {
  const subscriptions = new Map<string, Webhook>();
  let queue: { id: number; update: Update }[] = [];
  let next = 1;
  let wake: (() => void) | undefined;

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
    queue = [];
    subscriptions.set(url, { url, time: Date.now(), update_types, secret });
    broadcast({ subscriptions: list() });
    return { success: true };
  }

  function unsubscribe(url: string | null) {
    check(url && subscriptions.delete(url), 'Subscription not found', 404);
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
    log('Webhook · ' + status, { update_type: update.update_type, status, retry_seconds: delay });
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
      queue.push({ id: next++, update });
      wake?.();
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
    if (marker !== null) queue = queue.filter(item => item.id >= marker);

    function page() {
      const matches = types.length ? queue.filter(item => types.includes(item.update.update_type)) : queue;
      const items = marker === null ? matches.slice(-1) : matches.slice(0, limit);
      return {
        updates: items.map(item => item.update),
        marker: items.length ? items[items.length - 1].id + 1 : next,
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
      wake = () => { if (page().updates.length) finish(); };
    });
  }

  return { poll, publish, subscribe, unsubscribe, list };
}
