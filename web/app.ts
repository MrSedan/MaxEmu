import {
  profiles, historyLimit, miniAppUrl, type Change, type ChatItem, type LogEntry, type Profile, type Subscription, type View,
} from '../protocol';

const el = (id: string) => document.getElementById(id)!;
const dialog = el('dialog') as HTMLDialogElement;
const text = el('text') as HTMLTextAreaElement;
const composer = el('composer') as HTMLFormElement;
const menu = el('menu');
const notify = el('toast');
const selector = el('user') as HTMLSelectElement;
const fixture = el('fixture') as HTMLSelectElement;
const history = el('history');
const threads = new Map(profiles.map(({ chatId }) => [chatId, el('messages').cloneNode() as HTMLElement]));
let profile = profiles[0];
let fixtures: View['fixtures'] = {};
let toastTimer: number;

function toast(message: string) {
  notify.textContent = message;
  notify.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { notify.hidden = true; }, 2600);
}

function show(id: string) {
  for (const section of dialog.querySelectorAll(':scope > div')) {
    (section as HTMLElement).hidden = section.id !== id;
  }
  el('error').textContent = '';
  dialog.showModal();
}

async function send(path: string, data?: unknown) {
  try {
    const url = new URL(path, location.origin);
    if (path.startsWith('/ui/')) url.searchParams.set('user_id', String(profile.user.user_id));
    const response = await fetch(url, {
      method: data === undefined ? 'DELETE' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!response.ok) throw new Error((await response.json() as { message: string }).message);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Ошибка запроса';
    if (dialog.open) el('error').textContent = message;
    else toast(message);
    return false;
  }
}

function time(timestamp: number, seconds = false) {
  const node = document.createElement('time');
  node.textContent = new Date(timestamp).toTimeString().slice(0, seconds ? 8 : 5);
  return node;
}

function itemKey(item: ChatItem) {
  return 'body' in item ? item.body.mid : String(item.id);
}

function renderItem(item: ChatItem) {
  const bubble = document.createElement('div');
  bubble.dataset.key = itemKey(item);
  if (!('body' in item)) {
    bubble.className = 'notice';
    bubble.dataset.started = String('started' in item);
    renderNotice(bubble);
    return bubble;
  }
  bubble.className = item.sender.is_bot ? 'bubble' : 'bubble mine';
  bubble.append(item.body.text ?? '', time(item.timestamp));
  for (const row of item.body.attachments[0]?.payload.buttons ?? []) {
    const buttons = document.createElement('div');
    buttons.className = 'buttons';
    for (const button of row) {
      if (button.type === 'link') {
        const link = document.createElement('a');
        link.href = button.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = button.text;
        buttons.append(link);
      } else {
        const action = document.createElement('button');
        action.textContent = button.text;
        if (button.type === 'open_app') {
          action.className = 'open-app';
          action.insertAdjacentHTML('beforeend', '<svg aria-hidden="true"><use href="#apps"/></svg>');
          action.onclick = () => openApp(button.payload ?? '');
        } else {
          action.onclick = () => send('/ui/callback?message_id=' + item.body.mid, { payload: button.payload });
        }
        buttons.append(action);
      }
    }
    bubble.append(buttons);
  }
  return bubble;
}

function renderEvent(entry: LogEntry) {
  const button = document.createElement('button');
  button.className = entry.title.includes(' ') ? 'entry api' : 'entry';
  if (entry.failed) button.classList.add('failed');
  button.innerHTML = '<code></code><svg><use href="#arrow"/></svg>';
  button.querySelector('code')!.textContent = entry.title;
  button.firstElementChild!.after(time(entry.time, true));
  button.onclick = () => {
    el('event-title').textContent = entry.title;
    el('json').textContent = JSON.stringify(entry.data, null, 2);
    show('details');
  };
  return button;
}

let subscriptions: Subscription[] = [];
function configure(list: Subscription[]) {
  subscriptions = list;
  el('polling').ariaPressed = String(!list.length);
  el('webhook').ariaPressed = String(!!list.length);
  el('subscriptions').replaceChildren(...list.map(({ url }) => {
    const remove = document.createElement('button');
    remove.textContent = 'Отключить ' + url;
    remove.onclick = () => {
      if (list.length === 1) show('disconnect');
      else send('/subscriptions?url=' + encodeURIComponent(url));
    };
    return remove;
  }));
}

function chatId(item: ChatItem) {
  return 'body' in item ? item.recipient.chat_id : item.chat_id;
}

function renderChat(change?: Change) {
  const id = change?.append ? chatId(change.append)
    : change?.edit?.recipient.chat_id ?? change?.remove?.chatId ?? change?.clear ?? profile.chatId;
  const thread = threads.get(id)!;
  const byKey = (key: string) => thread.querySelector(`[data-key="${CSS.escape(key)}"]`);
  const visible = id === profile.chatId;
  const atEnd = visible && (thread !== el('messages') || history.scrollHeight - history.clientHeight - history.scrollTop <= 2);
  const top = visible && !atEnd ? history.getBoundingClientRect().top : 0;
  const snapshotKeys = change?.items && new Set(change.items.map(itemKey));
  const anchor = visible && !atEnd ? [...thread.children].find(node => {
    const key = node.getAttribute('data-key')!;
    return key !== change?.remove?.mid && (!snapshotKeys || snapshotKeys.has(key)) && node.getBoundingClientRect().bottom > top;
  }) : null;
  const before = anchor?.getBoundingClientRect().top;

  if (change?.items) {
    for (const list of threads.values()) list.replaceChildren();
    for (const item of change.items) threads.get(chatId(item))!.append(renderItem(item));
  } else if (change?.append) {
    thread.append(renderItem(change.append));
    if (thread.childElementCount > historyLimit) thread.firstElementChild!.remove();
  } else if (change?.edit) {
    byKey(change.edit.body.mid)?.replaceWith(renderItem(change.edit));
  } else if (change?.remove) {
    const node = byKey(change.remove.mid);
    if (!node) return;
    node.remove();
    if (change.remove.prepend) thread.prepend(renderItem(change.remove.prepend));
  } else if (change?.clear) {
    thread.replaceChildren();
  }

  if (!visible) return;
  if (el('messages') !== thread) el('messages').replaceWith(thread);
  el('welcome').hidden = !!thread.childElementCount;
  (el('clear-chat') as HTMLButtonElement).disabled = !thread.childElementCount;
  if (atEnd) history.scrollTop = history.scrollHeight;
  else if (anchor && before !== undefined) {
    const after = byKey(anchor.getAttribute('data-key')!);
    if (after) history.scrollTop += after.getBoundingClientRect().top - before;
  }
  el('id').textContent = String(profile.chatId);
  el('target').textContent = 'POST /messages?chat_id=' + profile.chatId;
}

function renderFixture() {
  el('fixture-user').textContent = selector.selectedOptions[0].text;
  fixture.value = fixtures[profile.chatId] ?? 'normal';
  fixture.classList.toggle('active', fixture.value !== 'normal');
}
fixture.onchange = async () => {
  if (!await send('/ui/fixture', { mode: fixture.value })) renderFixture();
};

const phone = matchMedia('(max-width: 760px), (pointer: coarse) and (max-height: 520px)');
function renderNotice(node: HTMLElement) {
  const started = node.dataset.started === 'true';
  node.textContent = phone.matches ? (started ? 'Бот запущен' : 'Бот остановлен')
    : 'Отправлено событие ' + (started ? 'bot_started' : 'bot_stopped');
}

function profileName(user: Profile['user']) {
  return phone.matches ? user.first_name : user.first_name + ' · ' + user.user_id;
}
for (const { user } of profiles) {
  selector.add(new Option(profileName(user), String(user.user_id)));
}
phone.onchange = () => {
  profiles.forEach(({ user }, i) => { selector.options[i].text = profileName(user); });
  for (const thread of threads.values()) thread.querySelectorAll<HTMLElement>('.notice').forEach(renderNotice);
  renderFixture();
};
selector.onchange = () => {
  profile = profiles[selector.selectedIndex];
  sessionStorage.setItem('user-id', selector.value);
  void send('/ui/settings', {});
  text.value = '';
  text.style.height = 'auto';
  renderChat();
  renderFixture();
};

const stream = new EventSource('/ui/events');
stream.onopen = () => {
  el('status').textContent = 'Сервер запущен';
  el('status').classList.add('online');
};
stream.onerror = () => {
  el('status').textContent = 'Нет связи';
  el('status').classList.remove('online');
};
stream.onmessage = event => {
  const change: Change = JSON.parse(event.data);
  if (change.isolated !== undefined) el('storage').textContent = change.isolated ? 'В памяти' : 'SQLite';
  if (change.settings) {
    const userId = Number(sessionStorage.getItem('user-id') ?? change.settings.user_id);
    profile = profiles.find(p => p.user.user_id === userId) ?? profiles[0];
    selector.value = String(profile.user.user_id);
    sessionStorage.setItem('user-id', selector.value);
    updateAppUrl(change.settings.app_url ?? localStorage.getItem('mini-url') ?? '');
  }
  if (change.app_url) updateAppUrl(change.app_url);
  if (change.fixtures) {
    fixtures = change.fixtures;
    renderFixture();
  }
  if (change.items || change.append || change.edit || change.remove || change.clear) renderChat(change);
  if (change.subscriptions) configure(change.subscriptions);
  if (change.notification && change.chatId === profile.chatId) toast(change.notification);
  if (!change.events && !change.event) return;
  const events = el('events');
  if (change.events) events.replaceChildren(...change.events.map(renderEvent));
  if (change.event) events.prepend(renderEvent(change.event));
  if (events.childElementCount > 100) events.lastElementChild!.remove();
  el('count').textContent = String(events.childElementCount);
  el('empty').hidden = !!events.childElementCount;
  (el('clear') as HTMLButtonElement).disabled = !events.childElementCount;
};

el('clear').onclick = () => send('/ui/events');
el('clear-chat').onclick = () => {
  el('clear-user').textContent = selector.selectedOptions[0].text;
  show('clear-history');
};
el('confirm-clear').onclick = async () => {
  if (await send('/ui/messages')) dialog.close();
};
el('start').onclick = () => send('/ui/start', {});
el('commands').onclick = () => {
  const box = el('commands').getBoundingClientRect();
  menu.style.inset = 'auto ' + (innerWidth - box.right) + 'px ' + (innerHeight - box.top + 10) + 'px auto';
};
menu.querySelector('[data-action=start]')!.addEventListener('click', () => {
  menu.hidePopover();
  el('start').click();
});
menu.querySelector('[data-action=stop]')!.addEventListener('click', () => {
  menu.hidePopover();
  send('/ui/stop', {});
});
menu.querySelector('[data-action=command]')!.addEventListener('click', () => {
  menu.hidePopover();
  send('/ui/messages', { text: '/start' });
});
text.oninput = () => {
  text.style.height = 'auto';
  text.style.height = text.scrollHeight + 'px';
};
text.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    composer.requestSubmit();
  }
};
composer.onsubmit = async event => {
  event.preventDefault();
  const value = text.value;
  if (value.trim() && await send('/ui/messages', { text: value }) && value === text.value) {
    text.value = '';
    text.style.height = 'auto';
  }
  text.focus();
};

el('base').querySelector('code')!.textContent = location.origin;
el('snippet').textContent = 'Base URL  ' + location.origin + '\nToken     local';
for (const [id, source] of [['chat-id', 'id'], ['base', 'base'], ['token', 'token'], ['copy-json', 'json']]) {
  el(id).onclick = async () => {
    await navigator.clipboard.writeText(el(source).textContent!.trim());
    if (dialog.open) dialog.close();
    toast('Скопировано');
  };
}

el('help').onclick = () => show('guide');
el('close').onclick = () => dialog.close();
el('webhook').onclick = () => show('settings');
el('polling').onclick = () => {
  if (subscriptions.length) show('disconnect');
  else toast('Long Polling доступен через GET /updates');
};
el('confirm').onclick = async () => {
  for (const { url } of subscriptions) {
    if (!await send('/subscriptions?url=' + encodeURIComponent(url))) return;
  }
  dialog.close();
};
el('subscribe').onsubmit = async event => {
  event.preventDefault();
  if (!confirm('Подключить Webhook? Очередь Long Polling будет удалена без возможности восстановления.')) return;
  const url = el('url') as HTMLInputElement;
  const secret = el('secret') as HTMLInputElement;
  if (await send('/subscriptions', { url: url.value, secret: secret.value || undefined })) {
    secret.value = '';
    dialog.close();
  }
};

const mini = el('mini') as HTMLDialogElement;
const frame = document.createElement('iframe');
frame.title = 'Мини-приложение';
frame.sandbox.add('allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-popups', 'allow-downloads');
const appUrl = el('app-url') as HTMLInputElement;
const camera = el('allow-camera') as HTMLInputElement;
const payload = el('payload') as HTMLInputElement;
let sharedUrl = '';
let confirmClose = false;
el('bridge-tag').textContent = '<script src="' + location.origin + '/max-web-app.js"></script>';
el('open-app').onclick = () => openApp('');
appUrl.oninput = () => { if (!phoneCamera()) camera.checked = false; };
el('app-config').onclick = () => configureApp('');

function phoneCamera() {
  return phone.matches && matchMedia('(pointer: coarse)').matches;
}

function configureApp(start: string) {
  camera.checked = phoneCamera();
  appUrl.value = sharedUrl;
  payload.value = start;
  show('app-settings');
}

function updateAppUrl(url: string) {
  if (!dialog.open || el('app-settings').hidden || appUrl.value === sharedUrl) {
    if (appUrl.value !== url) camera.checked = false;
    appUrl.value = url;
  }
  sharedUrl = url;
}

async function openApp(start: string, selectedUrl?: string) {
  const app_url = selectedUrl ?? sharedUrl;
  if (!app_url) return configureApp(start);
  try {
    const url = miniAppUrl(app_url, new URL(location.href));
    if (!url) throw new Error('Укажите локальный HTTP(S) адрес приложения на другом порту');
    const allowCamera = selectedUrl ? camera.checked : phoneCamera();
    camera.checked = false;
    const selected = profile;
    const params = new URLSearchParams({ user_id: String(selected.user.user_id), startapp: start });
    const response = await fetch('/ui/launch?' + params);
    if (!response.ok) throw new Error('Ошибка запуска');
    url.hash = new URLSearchParams(await response.json() as Record<string, string>).toString();
    if (selectedUrl || localStorage.getItem('mini-url')) {
      const previous = sharedUrl;
      if (!await send('/ui/settings', { app_url })) return;
      if (sharedUrl === previous) updateAppUrl(app_url);
    }
    if (selected !== profile) return;
    localStorage.removeItem('mini-url');
    dialog.close();
    confirmClose = false;
    el('back').hidden = true;
    el('mini-title').textContent = 'Мини-приложение · ' + profile.user.first_name;
    frame.allow = allowCamera ? "camera 'src'" : "camera 'none'";
    frame.src = url.href;
    mini.append(frame);
    mini.showModal();
  } catch (error) {
    if (!dialog.open) configureApp(start);
    el('error').textContent = String(error);
  }
}

el('launch').onsubmit = event => {
  event.preventDefault();
  openApp(payload.value, appUrl.value);
};
el('back').onclick = () => frame.contentWindow?.postMessage('WebAppBackButtonPressed', new URL(frame.src).origin);
mini.onclose = () => frame.remove();
mini.oncancel = event => {
  if (confirmClose && !confirm('Закрыть мини-приложение?')) event.preventDefault();
};
el('exit').onclick = () => mini.requestClose();
window.addEventListener('message', event => {
  if (!mini.open || event.source !== frame.contentWindow || event.origin !== new URL(frame.src).origin) return;
  let action;
  try { action = JSON.parse(event.data); } catch { return; }
  switch (action?.type) {
    case 'WebAppReady': frame.focus(); break;
    case 'WebAppSetupBackButton': el('back').hidden = !action.isVisible; break;
    case 'WebAppSetupClosingBehavior': confirmClose = !!action.needConfirmation; break;
    case 'WebAppOpenCodeReader': {
      if (typeof action.id !== 'string') return;
      const value = prompt('Тестовый сканер MAX. Введите содержимое QR-кода или нажмите «Отмена».');
      frame.contentWindow?.postMessage({ type: 'WebAppCodeReaderResult', id: action.id, value }, event.origin);
      break;
    }
    case 'WebAppClose': mini.requestClose(); break;
  }
});
