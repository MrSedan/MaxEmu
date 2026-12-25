# How MAX delivers bot updates

These notes describe the production service as of 2026-12-25. For the local behavior, see the [emulator guide](../README.md).

## Long polling

The [GET /updates reference](https://dev.max.ru/docs-api/methods/GET/updates) specifies `https://platform-api2.max.ru` and the `Authorization: <token>` header. MAX recommends migrating from `platform-api.max.ru`. Query parameters no longer carry tokens.

| Parameter | Type | Meaning |
| --- | --- | --- |
| `limit` | integer | 1–1000 updates, default 100 |
| `timeout` | integer | 0–90 seconds, default 30 |
| `marker` | nullable int64 | Acknowledges all earlier events. Omit it or use null to get only the latest update. |
| `types` | nullable string array | Selects the [event types](https://dev.max.ru/docs-api/objects/Update) to receive. |

The response contains an `updates` array and a nullable `marker` pointing to the next expected update. For group chats and channels the bot must be an administrator. MAX limits polling rate and retention. Use one polling connection per bot. A webhook subscription disables long polling.

## Webhook

Use [POST /subscriptions](https://dev.max.ru/docs-api/methods/POST/subscriptions) to register an endpoint or update its event selection. MAX recommends webhooks for production.

- Supply the HTTPS endpoint as `url`. A webhook endpoint can serve only one bot.
- The optional `update_types` array selects events.
- The optional `secret` is sent in the `X-Max-Bot-Api-Secret` header. Verify the header at the receiver. The documented pattern `^[a-zA-Z0-9_-]{5,256}$` permits underscores, although the prose omits them.
- Check the response body even for HTTP 200. It can contain a failure with `success`, `code` and an optional `message`. The reference also lists HTTP 500.

Since 25 May 2026, MAX requires HTTPS and rejects self-signed certificates. The endpoint must use port 443 without an explicit port in the URL. The certificate must match the host. Supply a complete chain from a trusted CA, including supported Ministry of Digital Development certificates.

For each [Update](https://dev.max.ru/docs-api/objects/Update), MAX expects HTTP 200 within 30 seconds. On failure it retries up to 10 times. The initial interval is 60 seconds. Each subsequent interval grows by a factor of 2.5. After eight hours without a successful response, MAX removes the subscription.

Use [GET /subscriptions](https://dev.max.ru/docs-api/methods/GET/subscriptions) to list subscriptions. Pass the URL to [DELETE /subscriptions](https://dev.max.ru/docs-api/methods/DELETE/subscriptions) to unsubscribe.
