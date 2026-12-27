// Development script for the Mini App, served separately from the chat UI.
const host = new URL((document.currentScript as HTMLScriptElement).src).origin;
const params = new URLSearchParams(location.hash.slice(1));
const initData = params.get('WebAppData') ?? '';
const handlers = new Set<() => void>();
const send = (type: string, data = {}) => parent.postMessage(JSON.stringify({ type, ...data }), host);

function setBack(isVisible: boolean) {
  BackButton.isVisible = isVisible;
  send('WebAppSetupBackButton', { isVisible });
}

const BackButton = {
  isVisible: false,
  show: () => setBack(true),
  hide: () => setBack(false),
  onClick: (handler: () => void) => handlers.add(handler),
  offClick: (handler: () => void) => handlers.delete(handler),
};

function openCodeReader() {
  const id = crypto.randomUUID();
  return new Promise<{ value: string }>((resolve, reject) => {
    function receive(event: MessageEvent) {
      if (event.source !== parent || event.origin !== host ||
        event.data?.type !== 'WebAppCodeReaderResult' || event.data.id !== id) return;
      window.removeEventListener('message', receive);
      const { value } = event.data;
      if (typeof value === 'string' && value) resolve({ value });
      else reject(new DOMException('Cancelled', 'AbortError'));
    }
    window.addEventListener('message', receive);
    send('WebAppOpenCodeReader', { id });
  });
}

const initDataUnsafe = Object.fromEntries([...new URLSearchParams(initData)].map(([key, value]) => {
  if (key === 'chat' || key === 'user') return [key, JSON.parse(value)];
  return [key, key === 'auth_date' ? Number(value) : value];
}));

// When MAX Bridge is already loaded, leave its API in place.
const client = window as Window & { WebApp?: { receiveEvent(type: string, data: object): void } };
const official = client.WebApp;
if (!official) {
  Object.assign(window, { WebApp: {
    initData, initDataUnsafe, BackButton,
    openCodeReader: window === parent ? undefined : openCodeReader,
    platform: params.get('WebAppPlatform'),
    version: params.get('WebAppVersion'),
    ready: () => send('WebAppReady'),
    close: () => send('WebAppClose'),
    enableClosingConfirmation: () => send('WebAppSetupClosingBehavior', { needConfirmation: true }),
    disableClosingConfirmation: () => send('WebAppSetupClosingBehavior', { needConfirmation: false }),
  } });
}

window.addEventListener('keydown', event => {
  if (window === parent || event.key !== 'Escape' || event.repeat || event.isComposing ||
    document.querySelector('dialog[open], :popover-open')) return;
  // Give handlers registered after this script a chance to consume Escape.
  setTimeout(() => {
    if (!event.defaultPrevented) send('WebAppClose');
  }, 0);
});

window.addEventListener('message', event => {
  if (event.source !== parent || event.origin !== host || event.data !== 'WebAppBackButtonPressed') return;
  if (official) official.receiveEvent(event.data, {});
  else handlers.forEach(handler => handler());
});
