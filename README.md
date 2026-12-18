# Healthpusher

Healthpusher monitors scheduled jobs and sends Telegram alerts for missed check-ins, explicit failures and executions that exceed their runtime. Create checks through the JSON management API. See status, inspect history and control monitoring through Telegram. The service keeps 90 days of history.

One Cloudflare Worker serves the APIs and Telegram webhook. D1 stores check state, history and pending notifications. A minute Cron Trigger checks deadlines, sends reminders and retries delivery. The deployment targets Cloudflare's free plan.

## Local development

Use Node.js 22.12 or later and npm.

```sh
npm ci
npm run db:local
npm run lint
npm run format:check
npm run check
npm test
npm run dev
```

Run `npm run format` to add missing control-flow braces and apply Prettier. Run `npm run lint` to check braces with Biome. GitHub Actions checks braces, formatting, and TypeScript, and runs the Workers integration tests on pushes and pull requests.

Set `MANAGEMENT_API_KEY` in the ignored `.dev.vars` file for local API requests. Automated tests run against local D1 and use a fake Telegram client for delivery assertions. To generate a migration after editing the Drizzle schema, run `npm run db:generate`. Commit the SQL and Drizzle metadata together.

## Deploy on Cloudflare

1. Authenticate Wrangler with `npx wrangler login` or configure the appropriate Cloudflare API credentials. Run `npx wrangler d1 create healthpusher` and set the returned database ID in `wrangler.jsonc`. Keep separate D1 databases for staging and production.
2. `DEFAULT_TIMEZONE` defaults to `UTC` in the checked-in configuration. Set an IANA zone in the configuration for your deployment. Telegram shows human-readable timestamps in this zone. Cron checks inherit it unless they specify their own zone. Set `DEFAULT_TELEGRAM_CHAT_ID` to the bot's default chat ID and `TELEGRAM_USER_IDS` to comma-separated numeric operator IDs. Start the bot in private chats and add it to each destination group. In groups with BotFather privacy mode enabled, use commands addressed to the bot, such as `/status@your_bot`.
3. Run `npm run db:remote` and `npm run deploy`. Store a strong management key, the BotFather token and a separate webhook secret with Wrangler. The webhook secret must use Telegram's allowed characters, such as a random hexadecimal string.

   ```sh
   npx wrangler secret put MANAGEMENT_API_KEY
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   ```

4. Register Telegram's webhook using the same secret. The shell variables below refer to values loaded into your deployment environment.

   ```sh
   jq -n --arg url "$BASE_URL/telegram/webhook" \
     --arg token "$HEALTHPUSHER_WEBHOOK_SECRET" \
     '{url:$url,secret_token:$token,allowed_updates:["message","callback_query"]}' |
     curl --fail-with-body --silent --show-error \
       -H 'Content-Type: application/json' --data-binary @- \
       "https://api.telegram.org/bot${HEALTHPUSHER_BOT_TOKEN}/setWebhook"
   ```

Use a dedicated test check and a designated Telegram chat for your first failure and recovery. Confirm that histories and alert routing match before connecting regular jobs. Measure scheduled invocations, CPU time and D1 usage on your account while testing a burst that reflects your workload. Other projects may share account quotas.

For rollback, record the previous Worker version before deploying. Run `npx wrangler rollback <version-id>` when the older Worker supports the current schema. A Worker rollback leaves D1 data and migrations in place. Apply a forward corrective migration or restore D1 separately if a schema change prevents rollback. Record the recovery point before applying migrations that affect existing data.

## API quickstart

The full request and response contract is in [openapi.json](openapi.json). The management bearer token has full access to every check.

```sh
curl --fail-with-body -X POST "$BASE_URL/api/v1/checks" \
  -H "Authorization: Bearer $HEALTHPUSHER_API_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"name":"database-backup","schedule":{"type":"cron","expression":"0 * * * *","timezone":"Asia/Barnaul"},"grace_seconds":300,"max_runtime_seconds":1800}'
```

Save the returned `ping_url` as a job secret. Pings require POST. HTTP 204 confirms that Healthpusher accepted the ping. A separate delivery attempt sends the Telegram alert.

```sh
curl --fail-with-body -X POST "$PING_URL/start"
curl --fail-with-body -X POST "$PING_URL"
curl --fail-with-body -X POST "$PING_URL/fail" \
  -H 'Content-Type: text/plain; charset=utf-8' --data-binary 'Test backup failed'
curl --fail-with-body -X POST "$PING_URL/1"
```

A job can append its exit status to the ping URL. The range is 0–255. A failure ping can carry up to 4096 bytes of UTF-8 text. Everyone in the destination Telegram chat can see the diagnostic preview. Keep credentials and sensitive logs out of the body.

Use `POST /api/v1/checks/{id}/rotate` to replace an exposed ping URL. Update the monitored job immediately after rotating it. Renaming a check preserves its management ID and ping URL. Deleting a check deletes its stored history and pending alerts.

## How monitoring behaves

- An interval runs from the last successful ping. Creation or resume gives an interval check one full interval. Cron schedules use five fields and keep their local wall-clock schedule. Omit the cron time zone to inherit the deployment default. Grace extends the heartbeat deadline.
- A start within grace gives the job its separate runtime allowance. Additional starts leave the first runtime deadline unchanged. A timely successful ping can also satisfy the heartbeat without a start.
- An explicit failure queues an alert as soon as the ping is accepted. A missed deadline is detected on the next scheduled scan. A late success that arrives before detection leaves a silent missed-deadline event.
- Pause suspends monitoring. Resume starts a fresh schedule. Mute keeps recording health and suppresses notifications until it ends. If a check is still down when the mute ends, the bot alerts again. Acknowledgment stops reminders for the current incident.
- The bot sends alerts to each check's configured chat or to the default chat. Only allowlisted users can run commands and use buttons. Private chats have access to all checks. Groups only have access to checks routed there. Use `/help` for the available commands.
- Temporary Telegram failures are retried. When an undelivered incident resolves, the bot sends one summary. Telegram controls delivery timing. If a network failure leaves the send outcome unknown, retrying can repeat a message. The history records delivery attempts and failures.
