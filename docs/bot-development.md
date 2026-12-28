# Build a MAX bot against the local emulator

Develop and test the bot locally without a production token. Take the bot’s commands, roles, permissions and business rules from the product brief. The examples below are test data.

## 1. Connect the bot

Work in the bot repository. Keep the bot’s data and migrations there. The emulator owns its SQLite file and simulates MAX. It supplies no bot logic.

Use the bot project’s existing configuration names where available. These examples use shell variables for local development.

```sh
export MAX_API_BASE_URL=http://127.0.0.1:8081
export MAX_BOT_TOKEN=local
curl -fsS -H "Authorization: $MAX_BOT_TOKEN" "$MAX_API_BASE_URL/me"
curl -fsS -H "Authorization: $MAX_BOT_TOKEN" "$MAX_API_BASE_URL/subscriptions"
```

Expect `user_id: 9001`, `username: "local_bot"` and `is_bot: true` from `/me`. The second response lists active webhook URLs. Open [the chat](http://127.0.0.1:8081/) on the same machine.

Reuse an existing instance for manual testing. If the server is offline, run `bun install --frozen-lockfile` and `bun start` from the MaxEmulator checkout (`~/Projects/MaxEmulator` on the development machine).

For isolated tests, run `bun run isolated` from that checkout. This prints a temporary server URL and uses an in-memory database. Point the bot and browser at that URL. Give the bot a separate test store. Stop only the process you started when the test ends.

- Use the emulator origin without a bot path or token suffix. If the emulator uses a custom `PORT`, update the base URL, chat URL and bridge script together. Send the raw token in `Authorization`. The emulator skips token verification.
- Keep the URL and token configurable. In development, fail locally if the emulator is unavailable. Never fall back to the live service.
- For [the official TypeScript client](https://github.com/max-messenger/max-bot-api-client-ts), pass the token as the first `Bot` argument and `{ clientOptions: { baseUrl } }` as the second. Verify the destination before starting the update loop.
- The server binds to loopback. Run the bot and webhook receiver on the same host for this setup. Inside a container, `127.0.0.1` refers to that container.

## 2. Choose one delivery method

Use long polling for the first local test unless the project already uses webhooks. Pass one [Update](https://dev.max.ru/docs-api/objects/Update) at a time to the application logic. Implement only the delivery methods the project needs.

### Long polling

Use a single consumer. Run this probe only when the bot is stopped and the subscription list is empty. Check subscriptions before calling `bot.start()`. In `@maxhub/max-bot-api-client-ts@1.1.0`, starting polling removes existing webhook subscriptions.

```sh
curl -fsS -H "Authorization: $MAX_BOT_TOKEN" \
  "$MAX_API_BASE_URL/updates?marker=0&timeout=0&limit=100"
```

1. On a fresh local test, use `marker=0` over HTTP to read pending events. An omitted or null marker returns only the latest matching event. The client version above omitted numeric zeros for `marker` and `timeout` in our tests.
2. Process the response’s `updates` array in order. Save the returned `marker` after the batch succeeds. Scope it to the environment and bot.
3. Pass that exact marker on the next request. This acknowledges earlier events. Do not increment it. Handle empty batches and make repeated delivery safe.
4. For normal polling, use a positive timeout and a longer HTTP client timeout. The emulator defaults to 30 seconds and 100 events. It accepts 0–90 seconds and 1–1000 events. The optional `types` filter accepts comma-separated event names.

A local HTTP 405 means another poll is waiting or a webhook is active. Check both before retrying. [MAX polling reference](https://dev.max.ru/docs-api/methods/GET/updates)

### Webhook

Stop polling first. Registering a webhook **clears pending polling events**. Use an isolated test instance when another integration owns the current subscriptions.

Start your HTTP handler on a different local port. Configure it with the same test secret used below. Register through **Webhook** in the chat or use this request. The [TypeScript webhook helper](https://github.com/max-messenger/max-bot-api-client-ts/blob/main/src/core/network/webhook.ts) builds HTTPS URLs. For plain HTTP, register the URL directly.

```sh
curl -fsS -H "Authorization: $MAX_BOT_TOKEN" -H 'Content-Type: application/json' \
  "$MAX_API_BASE_URL/subscriptions" \
  -d '{"url":"http://127.0.0.1:3000/hook","secret":"local_secret","update_types":["bot_started","bot_stopped","message_created","message_callback"]}'
```

Check for `{"success":true}`. Each POST to your handler contains one update directly. Verify `X-Max-Bot-Api-Secret` before processing. Return HTTP 200 within 30 seconds once the event is safely accepted. Retries can repeat a delivery. Deduplicate message actions by `message.body.mid` and button actions by `callback.callback_id`.

To remove this example subscription, use the exact registered URL. Resume polling only when the subscription list is empty.

```sh
curl -fsS -H "Authorization: $MAX_BOT_TOKEN" -X DELETE -G \
  "$MAX_API_BASE_URL/subscriptions" --data-urlencode 'url=http://127.0.0.1:3000/hook'
```

## 3. Route events and enforce roles

Read the actor and reply destination from each event. The selected browser profile only controls who sends the next test action.

| Browser action | `update_type` | Acting user ID | Reply chat ID | Input |
| --- | --- | --- | --- | --- |
| Click **Старт** | `bot_started` | `user.user_id` | `chat_id` | Start event |
| Click **Стоп** in the slash menu | `bot_stopped` | `user.user_id` | `chat_id` | Stop event |
| Type text or send `/start` | `message_created` | `message.sender.user_id` | `message.recipient.chat_id` | `message.body.text` |
| Click a callback button | `message_callback` | `callback.user.user_id` | `message.recipient.chat_id` | `callback.payload` |

For a callback, the original message sender is the bot. For incoming text, `message.recipient.user_id` is the bot. Neither identifies the acting user.

| Default profile | User ID | Private chat ID |
| --- | ---: | ---: |
| Алексей | 101 | 1001 |
| Мария | 102 | 1002 |
| Иван | 103 | 1003 |
| Сергей Елпашев | 104 | 1004 |
| Сотрудник | 105 | 1005 |
| Ксения through Лев | 106–133 | 1006–1033 |

The emulator assigns no roles. Configure test permissions in the bot’s development data. Use the acting user ID for authorization. Check permissions again when processing callbacks and Mini App requests. Keep conversation state separate for each user and dialog.

## 4. Reply and handle buttons

This example sends a bot message to Мария. In application code, use the destination from the event. Specify exactly one of `chat_id` or `user_id`.

```sh
curl -fsS -H "Authorization: $MAX_BOT_TOKEN" -H 'Content-Type: application/json' \
  "$MAX_API_BASE_URL/messages?chat_id=1002" \
  -d '{"text":"Test menu","attachments":[{"type":"inline_keyboard","payload":{"buttons":[[{"type":"callback","text":"Check","payload":"check"},{"type":"open_app","text":"Open","web_app":"local_bot","payload":"order_42"}]]}}]}'
```

The response wraps the sent message in `message`. Save `message.body.mid` for later edits. Bot replies appear in the chat without producing another `message_created`.

| Operation | Request | Expected result |
| --- | --- | --- |
| Send text | `POST /messages?user_id=102` with `{"text":"Hello"}` | `{ "message": ... }` |
| Read | `GET /messages/{mid}` | Message object directly |
| Edit a bot message | `PUT /messages?message_id={mid}` with `{"text":"Done","attachments":[]}` | Text changes and buttons disappear |
| Answer a click | `POST /answers?callback_id={callback.callback_id}` with `{"notification":"OK"}` | A one-time notification |
| Delete | `DELETE /messages?message_id={mid}` | Subsequent reads return 404 |

Replace placeholders with URL-encoded values. An answer can also include a `message` object to edit the original message. Each callback ID can be answered once. The emulator accepts up to 4000 characters and one inline keyboard with `callback`, `link` and `open_app` buttons. Inspect `code` and `message` on HTTP errors. [MAX messages](https://dev.max.ru/docs-api/methods/POST/messages) · [Callback answers](https://dev.max.ru/docs-api/methods/POST/answers)

## 5. Integrate a Mini App if required

1. Serve your app on a separate local port. Allow the chat origin to embed it in an iframe. MAX launch data occupies the URL fragment, so use a path without a hash route.
2. Load this script before your app code in development. If you already load [MAX Bridge](https://dev.max.ru/docs/webapps/bridge), place the local script immediately after it. Use the exact origin of the chat.

```html
<script src="http://127.0.0.1:8081/max-web-app.js"></script>
```

3. Choose **Мини-приложение** in the chat header. Enter the local URL and click **Открыть**. The emulator saves one app URL. An `open_app` button uses that URL and passes its `payload` as `start_param`. It generates no callback.
4. Send the original `window.WebApp.initData` string unchanged to your backend. Follow [MAX validation](https://dev.max.ru/docs/webapps/validation) with token `local` in development. Verify the signature and check `auth_date` in seconds. Use the verified `user.id` and `chat.id`. Treat `initDataUnsafe` as display data. Keep bot credentials on the backend.
5. Call `window.WebApp.ready()` when the UI is usable. Test `show()`, `onClick()`, `offClick()` and `hide()` on `window.WebApp.BackButton`. Verify `window.WebApp.close()`. Reopen the app after switching users to obtain fresh launch data.
6. In the [sandboxed frame](../README.md#mini-apps), check downloads, closing confirmation and both outcomes of the local `openCodeReader` prompt. Test camera permissions separately. A direct launch skips these host interactions.

## 6. Verify before handing back the bot

- Start the bot with local settings. Trigger **Старт** and the literal `/start` separately. Inspect **Журнал событий** for the raw events and verify the specified behavior for each.
- Send messages from two profiles. Confirm replies stay in the originating chat. For restricted actions, demonstrate one allowed and one denied request.
- If the bot uses callbacks, click a real button. Verify the correct actor, a single answer and no duplicated side effect on retry.
- Use [delivery fixtures](../README.md#delivery-fixtures) to test a blocked dialog, `Retry-After` and an interrupted response after acceptance. Verify `bot_stopped` separately. Restore normal delivery after each scenario.
- If the bot uses a Mini App, verify the selected identity, `start_param`, Back and close. Confirm the backend rejects modified launch data.
- Restart the bot. Check that polling resumes or the webhook still works. With `bun start`, the emulator retains chats, pending updates, subscriptions and settings in SQLite. Clearing the event log leaves the queue intact.
- Report the run commands, tested scenarios, results and remaining gaps. Keep live credentials and webhook secrets out of the report.

For automated tests, use `POST /ui/start?user_id=102` or `POST /ui/stop?user_id=102` with body `{}`. For a command, use `POST /ui/messages?user_id=102` and body `{"text":"/start"}`. Keep `/ui/*` calls in the test harness. The bot itself uses the MAX API.

## Before production

Local tests cover private text dialogs and the listed buttons. Verify groups, uploads, formatting, rate limits and native device APIs separately if required. The emulator accepts loopback HTTP webhooks and keeps retry timers in memory.

When production access is available, use the [MAX API](https://dev.max.ru/docs-api) at `https://platform-api2.max.ru` with the real token. Configure a [trusted HTTPS webhook on port 443](https://dev.max.ru/docs-api/methods/POST/subscriptions). Remove the development bridge, local role fixtures and test credentials. Confirm that production rejects signatures made with `local`. Switch to live services only when authorized.
