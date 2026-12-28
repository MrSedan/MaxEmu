# MAX Emulator

Run a local subset of the MAX Bot API with Bun and TypeScript. The browser acts as the user. Your own bot or an HTTP request supplies every bot reply. The emulator does not connect to MAX.

**Developing a bot?** Give the [standalone integration guide](docs/bot-development.md) to the agent building the bot. It covers update delivery, role checks, callbacks, Mini Apps and acceptance tests.

## Start

```sh
bun install --frozen-lockfile
bun start
```

Open [the chat](http://127.0.0.1:8081/). Use the same origin as the API base URL. Set `PORT` to change the port. Bun includes SQLite, so you need no separate database service or Docker. Tested with Bun 1.4.5.

For a clean run, use `bun run isolated`. It prints a free loopback URL unless you set `PORT`. Point the bot, browser and development bridge at that URL. This mode keeps the emulator in memory and never opens `data/emulator.sqlite`. Use a separate store for the bot and any application data.

Use the test token `local` if a client requires a token. The Bot API accepts requests with or without the `Authorization` header. The Mini App signature always uses `local`. **Keep this server on loopback. Never use a production token or trust test signatures in production.**

For [the official TypeScript client](https://github.com/max-messenger/max-bot-api-client-ts), pass this configuration as the second constructor argument in your existing application. Use `local` as the first argument.

```ts
{ clientOptions: { baseUrl: 'http://127.0.0.1:8081' } }
```

For [Python maxapi](https://github.com/love-apples/maxapi) (tested with 1.2.5), set the API URL before starting the dispatcher. The default `auto_requests=True` loads `event.chat` for `bot_started`, `message_created` and `message_callback`.

```python
from maxapi import Bot

bot = Bot(token="local")
bot.set_api_url("http://127.0.0.1:8081")
```

## Try a conversation

1. Select a user in the chat header. Click **Старт** to send `bot_started`. Type a message to send `message_created`. The slash menu also offers the literal command `/start` and **Стоп** to send `bot_stopped`.
2. Click a row in **Журнал событий** to inspect the JSON. The log shows up to 100 recent events and API results across all profiles.
3. Without a bot, run these requests to read the pending events and send a reply to Алексей.

```sh
curl -s 'http://127.0.0.1:8081/updates?marker=0&timeout=0'
curl -s 'http://127.0.0.1:8081/messages?chat_id=1001' \
  -H 'Content-Type: application/json' -d '{"text":"Hello from the API"}'
```

The chat offers 33 profiles. Each has a private dialog.

| Profile | `user_id` | `chat_id` |
| --- | ---: | ---: |
| Алексей | 101 | 1001 |
| Мария | 102 | 1002 |
| Иван | 103 | 1003 |
| Сергей Елпашев | 104 | 1004 |
| Сотрудник | 105 | 1005 |
| Ксения through Лев | 106–133 | 1006–1033 |

On phones, the chat fills the screen. Switch profiles in the top bar and open the Mini App from the composer. The connection settings and event log remain available on desktop.

Each tab keeps its own profile selection. New sessions start with the last saved user. **Use fictitious data.** Every tab receives all test dialogs and the shared event log. Anyone with access to the emulator can act as any profile. Assign roles to these IDs in your own application. To use different IDs, edit `profiles` in [protocol.ts](protocol.ts) and restart. Bot ID is `9001`.

The chat shows the last 100 items per dialog. Older messages stay in SQLite and remain available by ID. `GET /ui/events` sends a snapshot on every connection, then `append`, `edit`, `remove` and `clear` changes. Removing a visible item can bring an earlier one back into view. Tabs reading older messages keep their place while the item remains visible. Scroll to the bottom to follow new replies.

Click **Очистить чат** in the chat header and confirm to permanently remove the selected user's messages, start and stop events and callback IDs. Other chats, the event log, pending updates and the bot's own drafts are unaffected. The bot can still receive queued updates about the deleted messages.

## Local data

`bun start` creates `data/emulator.sqlite` in the project directory. SQLite stores messages, start and stop events, pending callbacks, polling updates and markers, webhook subscriptions, the selected user and the Mini App URL. Edits and deletions survive a restart. The event log and scheduled webhook retries stay in memory.

The database contains chat content and unencrypted webhook secrets. Git ignores `data/` and SQLite files. Keep the directory private. To back up the emulator, stop it and copy the entire `data/` directory. Run one server per database.

## Receiving updates

**Long polling** is available until the first webhook subscription. Call [GET /updates](https://dev.max.ru/docs-api/methods/GET/updates) with the previous response's `marker`. This acknowledges earlier updates. A missing or null marker returns only the latest matching event. Start with `marker=0` over HTTP to request all pending events. In local tests, `@maxhub/max-bot-api-client-ts@1.1.0` omitted numeric zero values for `marker` and `timeout`. The first local event has marker `1`.

- `limit` accepts 1–1000 and defaults to 100.
- `timeout` accepts 0–90 seconds and defaults to 30.
- `types` accepts comma-separated or repeated values. Supported events are `bot_started`, `bot_stopped`, `message_created`, and `message_callback`.

**Webhook** requires a running local handler on another port. Stop any waiting poll. Choose **Webhook** in the UI or use [POST /subscriptions](https://dev.max.ru/docs-api/methods/POST/subscriptions).

```sh
curl -s http://127.0.0.1:8081/subscriptions \
  -H 'Content-Type: application/json' \
  -d '{"url":"http://127.0.0.1:3000/hook","secret":"local_secret","update_types":["message_created","bot_started","bot_stopped","message_callback"]}'
```

Each matching event arrives as a JSON POST. If set, the secret is in `X-Max-Bot-Api-Secret`. The handler must return HTTP 200 within 30 seconds. The emulator retries failed deliveries up to 10 times, starting at 60 seconds and multiplying the delay by 2.5. Removing or replacing the subscription stops future retries.

The emulator allows HTTP and HTTPS on loopback and does not follow redirects. **Registering a webhook clears pending polling events.** The UI asks for confirmation. API registration switches immediately. The event log shows the number of discarded updates. Concurrent polls and mixed modes return 405. Choose **Long Polling** to remove all subscriptions or remove a single URL. Removing the last one enables polling for new updates only.

```sh
curl -s http://127.0.0.1:8081/subscriptions
curl -s -X DELETE -G http://127.0.0.1:8081/subscriptions \
  --data-urlencode 'url=http://127.0.0.1:3000/hook'
```

## Delivery fixtures

Choose **Тест доставки** for the selected profile, or send `POST /ui/fixture?user_id=102` with a body such as `{"mode":"rate_limit"}`. Each mode affects only bot sends to that dialog through `POST /messages`, whether addressed by `chat_id` or `user_id`. All tabs share the setting. Restarting the emulator clears all modes.

| `mode` | Effect |
| --- | --- |
| `normal` | Restore ordinary sends. |
| `blocked` | Reject sends with HTTP 403 and `user.blocked` until reset. |
| `rate_limit` | Reject one send with HTTP 429 and `Retry-After: 45`. Check the client's retry schedule. The fixture resets immediately. |
| `disconnect` | Accept one message and interrupt the HTTP 200 response during the JSON body. Read the body to observe the connection failure. The accepted message stays in the chat. |

Inspect the failed request in **Журнал событий**. For an interrupted response the log includes the accepted message ID. Verify how the bot handles an unknown delivery result before retrying. To test the user's stop action separately, choose **Стоп** or send `POST /ui/stop?user_id=102` with `{}`. This emits `bot_stopped` without changing the delivery fixture.

## Mini Apps

1. Run your own Mini App on a different local port. It must allow embedding by the emulator. The launch parameters use the URL fragment. Use a URL without a hash route.
2. In your development HTML, load this script before the application code. Use the same hostname and port as the chat.

```html
<script src="http://127.0.0.1:8081/max-web-app.js"></script>
```

3. If you already load [MAX Bridge](https://dev.max.ru/docs/webapps/bridge), put the development script immediately after it. The [official script](https://st.max.ru/js/max-web-app.js) filters incoming frame messages by origin. The local script forwards Back presses from this emulator. Remove the development script from production.
4. Choose **Мини-приложение** in the chat header. Enter your local URL and optional `start_param`. Click **Открыть**. Switch users and reopen to test another identity.

The emulator saves one Mini App URL for the local bot when you launch the app. Open tabs receive URL changes immediately and keep their selected profile. An [open_app button](https://dev.max.ru/docs-api/use-cases/sending-messages/keyboard) opens that URL with its `payload` as `start_param`. The emulator does not resolve other bots from `web_app` or `contact_id`.

```sh
curl -s 'http://127.0.0.1:8081/messages?user_id=102' \
  -H 'Content-Type: application/json' \
  -d '{"text":"Order","attachments":[{"type":"inline_keyboard","payload":{"buttons":[[{"type":"open_app","text":"Open","web_app":"local_bot","payload":"order_42"}]]}}]}'
```

The local script supplies `window.WebApp.initData`, `initDataUnsafe`, `platform`, `version`, `ready()`, `close()`, closing confirmation, and `BackButton` with `show()`, `hide()`, `isVisible`, `onClick()`, and `offClick()`. Verify the original `initData` string on your development backend using `local` and the [MAX validation procedure](https://dev.max.ru/docs/webapps/validation).

Use the real chat frame for these checks.

- The sandbox allows downloads. Try a calendar export and inspect the saved file. The frame and bridge check the sender window and origin on every message.
- In the local bridge, `await WebApp.openCodeReader(false)` opens a test prompt. Enter synthetic text to receive `{ value }`. Cancel or submit an empty string for `AbortError`. This fixture uses no camera. It leaves an existing official bridge unchanged.
- In the phone layout with a touch pointer, quick launches let the Mini App request camera access. The launch form preselects **Разрешить запрос камеры на этот запуск**. Clear it to block requests for that launch. On desktop, select it manually for each launch. Desktop quick launches block camera requests. Only the current frame origin can request access, and the browser still requires permission.
- Call `WebApp.enableClosingConfirmation()` and try ×, Escape and `WebApp.close()`. Cancel to keep the app open. Call `WebApp.disableClosingConfirmation()` to restore immediate closing.

## Scope and checks

- [GET /chats/{chat_id}](https://dev.max.ru/docs-api/methods/GET/chats/-chatId-/) returns the private dialog and its `dialog_with_user` profile. The emulator uses the latest stored start, stop or message timestamp for `last_event_time`, or `0` for an empty dialog. Unknown chat IDs return 404.
- [GET /me](https://dev.max.ru/docs-api/methods/GET/me) returns the test bot. [POST /messages](https://dev.max.ru/docs-api/methods/POST/messages) accepts either a known `user_id` or `chat_id`, text up to 4000 characters and one inline keyboard. Buttons support `link`, `callback`, and `open_app`.
- Read one message with `GET /messages/{messageId}`. Use `PUT` or `DELETE` on `/messages?message_id=...`. [POST /answers](https://dev.max.ru/docs-api/methods/POST/answers) accepts `callback_id` in the query and `message` or `notification` in the body.
- This emulator omits groups, file attachments, formatting, real rate limits, production retention rules, automatic webhook removal after eight hours, native layouts and device APIs. See [production delivery rules](docs/max-api.md).
- Run `bun test` and `bun run check`. The tests use isolated loopback ports and need no MAX credentials.
- Run `CHROME=/path/to/chrome bun run test:browser` with a local Chromium executable to check the chat UI.
