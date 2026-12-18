import { and, eq, inArray, isNull, lt, lte, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { chatLimits, checks, events, outbox } from "./schema";
import { runD1 } from "./d1-budget";
import type { D1Call } from "./d1-budget";
import {
  act,
  database,
  destination,
  get,
  history,
  list,
  statusForBot,
  view,
  visible,
  zone,
} from "./store";
import type { Check, Env } from "./store";
import type { Action } from "./monitor";

/** Distinguishes successful Bot API calls from retryable and permanent failures and carries Telegram’s requested retry delay. */
interface SendResult {
  ok: boolean;
  retry_after?: number;
  permanent?: boolean;
}

/** An injectable Bot API caller used by production code and test doubles. */
export type TelegramCall = (
  method: string,
  payload: Record<string, unknown>,
) => Promise<SendResult>;

/** Creates a Telegram Bot API client with a request timeout and normalized delivery results. */
export function telegramApi(env: Env): TelegramCall {
  return async (method, payload) => {
    if (!env.TELEGRAM_BOT_TOKEN) {
      return { ok: false };
    }
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(6000),
        },
      );
      const result = await response.json<{
        ok?: boolean;
        parameters?: { retry_after?: number };
      }>();
      return {
        ok: response.ok && result.ok === true,
        retry_after: result.parameters?.retry_after,
        permanent: [400, 401, 403, 404].includes(response.status),
      };
    } catch {
      return { ok: false };
    }
  };
}

/** A deliverable notification joined with its check, destination chat, and any pending recovery. */
interface Pending {
  id: number;
  check_id: string;
  incident: string;
  kind: typeof outbox.$inferSelect.kind;
  attempts: number;
  detail: typeof outbox.$inferSelect.detail;
  name: string;
  chat: string;
  recovery: number | null;
  recovered_at: number | null;
}

/** Formats a Unix millisecond timestamp in the deployment’s time zone, falling back to UTC for an invalid setting. */
function time(env: Env, value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "Unavailable";
  }
  const options = {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "shortOffset",
  } satisfies Intl.DateTimeFormatOptions;
  try {
    return new Intl.DateTimeFormat("en-GB", {
      ...options,
      timeZone: zone(env),
    }).format(value);
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return new Intl.DateTimeFormat("en-GB", {
      ...options,
      timeZone: "UTC",
    }).format(value);
  }
}

/** Escapes dynamic text before it is embedded in Telegram HTML. */
function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Formats one labeled line with a bold label and an escaped value. */
function field(label: string, value: string) {
  return `<b>${label}</b> · ${escapeHtml(value)}`;
}

/** Renders elapsed milliseconds as a compact duration that distinguishes subsecond events. */
function duration(milliseconds: number) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  if (seconds === 0) {
    return "<1s";
  }
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return [
    hours && `${hours}h`,
    minutes && `${minutes}m`,
    seconds % 60 && `${seconds % 60}s`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** Truncates diagnostics to leave room for alert details within Telegram’s message limit. */
function preview(value: string) {
  // Leave room for metadata in Telegram's 4096-character message limit.
  const text = value.slice(0, 900).replace(/[\uD800-\uDBFF]$/, "");
  return value.length > text.length ? text + "…" : text;
}

/** Builds the Telegram payload for a failure, reminder, or recovery. Combines an undelivered failure and its pending recovery into one summary. */
function render(env: Env, row: Pending) {
  const detail = row.detail;
  const reasons: Record<string, string> = {
    missed_heartbeat: "Missed heartbeat",
    execution_timeout: "Execution timed out",
    explicit_failure: "Failure reported",
  };
  const reason = reasons[String(detail.cause)] ?? "Health check failed";
  const name = `<b>${escapeHtml(row.name)}</b>`;
  const started = time(env, detail.since);
  if (row.recovery !== null || row.kind === "recovery") {
    const recovered = row.recovered_at ?? Number(detail.recovered_at);
    const lines = [
      `🟢 ${name} recovered`,
      reason,
      "",
      field("Down since", started),
      field("Recovered at", time(env, recovered)),
      field("Downtime", duration(recovered - Number(detail.since))),
    ];
    if (row.recovery !== null) {
      lines.push("", "<i>The initial alert was delayed.</i>");
    }
    return { text: lines.join("\n"), parse_mode: "HTML" };
  }
  const lines = [
    row.kind === "reminder" ? `🟠 ${name} is still down` : `🔴 ${name} is down`,
    reason,
    "",
    field(
      detail.cause === "missed_heartbeat" ? "Due by" : "Down since",
      started,
    ),
  ];
  if ("last_success" in detail) {
    lines.push(
      field(
        "Last success",
        detail.last_success === null
          ? "No successful ping yet"
          : time(env, detail.last_success),
      ),
    );
  }
  if (typeof detail.duration_ms === "number") {
    lines.push(field("Runtime", duration(detail.duration_ms)));
  }
  if (typeof detail.exit_code === "number") {
    lines.push(field("Exit code", String(detail.exit_code)));
  }
  if (typeof detail.message === "string" && detail.message.trim()) {
    lines.push(
      "",
      "<b>Diagnostic</b>",
      `<blockquote>${escapeHtml(preview(detail.message.trim()))}</blockquote>`,
    );
  }
  return {
    text: lines.join("\n"),
    parse_mode: "HTML",
    reply_markup:
      row.kind === "failure"
        ? {
            inline_keyboard: [
              [
                { text: "Acknowledge", callback_data: `ack:${row.id}` },
                { text: "Mute 1h", callback_data: `mute:${row.id}` },
                { text: "Details", callback_data: `details:${row.id}` },
              ],
            ],
          }
        : undefined,
  };
}

/** Claims and attempts one due notification. Respects per-chat spacing and incident order, backs off retryable failures, and records the outcome. */
export async function deliverOne(
  env: Env,
  now: number,
  send = telegramApi(env),
  call: D1Call = runD1,
) {
  const db = database(env);
  const recovery = alias(outbox, "recovery");
  const earlier = alias(outbox, "earlier");
  const chat = sql<string>`coalesce(${checks.config} ->> '$.telegram_chat_id', ${env.DEFAULT_TELEGRAM_CHAT_ID ?? ""})`;
  const sendable = and(
    inArray(outbox.status, ["pending", "sending"]),
    lte(outbox.due, now),
    eq(sql<number>`${checks.state} ->> '$.paused'`, 0),
    isNull(sql`${checks.state} ->> '$.mutedUntil'`),
  );
  const eligible = db
    .select({
      id: outbox.id,
      check_id: outbox.checkId,
      incident: outbox.incident,
      kind: outbox.kind,
      attempts: outbox.attempts,
      detail: outbox.detail,
      name: checks.name,
      chat,
      recovery: recovery.id,
      recovered_at: recovery.at,
    })
    .from(outbox)
    .innerJoin(checks, eq(checks.id, outbox.checkId))
    .leftJoin(
      recovery,
      and(
        eq(outbox.kind, "failure"),
        eq(recovery.incident, outbox.incident),
        eq(recovery.kind, "recovery"),
        eq(recovery.status, "pending"),
      ),
    )
    .leftJoin(chatLimits, eq(chatLimits.chat, chat))
    .where(
      and(
        sendable,
        lte(sql<number>`coalesce(${chatLimits.next}, 0)`, now),
        notExists(
          db
            .select({ id: earlier.id })
            .from(earlier)
            .where(
              and(
                eq(earlier.incident, outbox.incident),
                lt(earlier.id, outbox.id),
                inArray(earlier.status, ["pending", "sending"]),
              ),
            ),
        ),
      ),
    )
    .orderBy(outbox.id)
    .limit(1);
  const row = await call(() => eligible.get());
  if (!row) {
    return false;
  }
  const claim = crypto.randomUUID();
  const spacing = row.chat.startsWith("-") ? 3100 : 1100;
  const reservedUntil = now + 15_000;
  // SQLite changes() ties the outbox claim to the preceding successful chat reservation.
  const previousWriteWon = eq(sql<number>`changes()`, 1);
  const reserveChat = db
    .insert(chatLimits)
    .select(
      db
        .select({
          chat: sql<string>`${row.chat}`.as("chat"),
          next: sql<number>`${reservedUntil}`.as("next"),
        })
        .from(outbox)
        .innerJoin(checks, eq(checks.id, outbox.checkId))
        .where(and(eq(outbox.id, row.id), sendable, eq(chat, row.chat))),
    )
    .onConflictDoUpdate({
      target: chatLimits.chat,
      set: { next: reservedUntil },
      setWhere: lte(chatLimits.next, now),
    });
  const claimMessage = db
    .update(outbox)
    .set({ status: "sending", claim, due: now + 30_000 })
    .where(and(eq(outbox.id, row.id), previousWriteWon));
  const [reservation, rowClaim] = await call(() =>
    db.batch([reserveChat, claimMessage]),
  );
  if (!reservation.meta.changes || !rowClaim.meta.changes) {
    return false;
  }
  const result = row.chat
    ? await send("sendMessage", { chat_id: row.chat, ...render(env, row) })
    : { ok: false, permanent: true };
  const delay = Math.min(3600, 60 * 2 ** Math.min(row.attempts, 6));
  const nextStatus = result.ok
    ? "sent"
    : result.permanent
      ? "failed"
      : "pending";
  const claimed = and(eq(outbox.id, row.id), eq(outbox.claim, claim));
  const updateDelivery = db
    .update(outbox)
    .set({
      status: nextStatus,
      due: now + 1000 * (result.retry_after ?? delay),
      attempts: sql`${outbox.attempts} + 1`,
    })
    .where(claimed);
  const releaseChat = db
    .update(chatLimits)
    .set({
      next: Math.max(
        now + spacing,
        Date.now(),
        result.retry_after ? now + result.retry_after * 1000 : 0,
      ),
    })
    .where(
      and(eq(chatLimits.chat, row.chat), eq(chatLimits.next, reservedUntil)),
    );
  const recordDelivery = db.insert(events).select(
    db
      .select({
        id: sql`null`.as("id"),
        checkId: outbox.checkId,
        at: sql<number>`${now}`.as("at"),
        kind: sql<string>`${result.ok ? "notification_sent" : "notification_failed"}`.as(
          "kind",
        ),
        detail: sql`${JSON.stringify({
          type: row.recovery !== null ? "summary" : row.kind,
          attempt: row.attempts + 1,
          permanent: result.permanent ?? false,
        })}`.as("detail"),
      })
      .from(outbox)
      .where(claimed),
  );

  if (result.ok && row.recovery !== null) {
    // When the summary sends successfully, suppress its separate recovery message.
    const cancelRecovery = db
      .update(outbox)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(outbox.id, row.recovery),
          eq(outbox.status, "pending"),
          previousWriteWon,
        ),
      );
    await call(() =>
      db.batch([updateDelivery, cancelRecovery, releaseChat, recordDelivery]),
    );
  } else {
    await call(() => db.batch([updateDelivery, releaseChat, recordDelivery]));
  }
  return true;
}

/** The Telegram sender fields used to authorize command and button actions. */
type User = { id: number; is_bot?: boolean };
/** The Telegram conversation fields used to scope access and replies. */
type Chat = { id: number; type: string };
/** The subset of a Telegram webhook update consumed by commands and inline buttons. */
type Update = {
  update_id?: number;
  message?: { from?: User; sender_chat?: unknown; chat?: Chat; text?: string };
  callback_query?: {
    id: string;
    from?: User;
    message?: { chat?: Chat };
    data?: string;
  };
};

const help = [
  "/status [check] — health summary or check details",
  "/checks, /down — list checks or failures",
  "/history check — recent events",
  "/pause check, /resume check — control monitoring",
  "/mute check 2h, /unmute check — control notifications",
  "/ack check — stop incident reminders",
].join("\n");

/** Renders one check’s status, last success, and applicable heartbeat or runtime deadline. */
function details(env: Env, check: Check) {
  const data = view(check);
  const statuses = {
    new: "Awaiting first ping",
    up: "Healthy",
    running: "Running",
    down: "Down",
    paused: "Paused",
  };
  const icons = { new: "⚪", up: "🟢", running: "🔵", down: "🔴", paused: "⏸" };
  const lines = [
    `${icons[data.status]} <b>${escapeHtml(data.name)}</b>`,
    statuses[data.status],
    "",
    field(
      "Last success",
      data.last_success === null
        ? "No successful ping yet"
        : time(env, data.last_success),
    ),
  ];
  if (data.deadline !== null) {
    lines.push(
      field(
        data.status === "running" ? "Finish by" : "Due by",
        time(env, check.state.deadline),
      ),
    );
  }
  return lines.join("\n");
}

/** Parses a mute duration expressed in minutes, hours, or days into bounded seconds. */
function durationSeconds(input: string) {
  const match = /^(\d+)([mhd])$/.exec(input);
  if (!match) {
    return null;
  }
  const seconds =
    Number(match[1]) * ({ m: 60, h: 3600, d: 86400 }[match[2]] ?? 0);
  return seconds > 0 && seconds <= 31_536_000 ? seconds : null;
}

/** Authorizes and routes Telegram commands and button presses. Group commands are limited to checks routed to that group. */
export async function handleTelegram(
  env: Env,
  update: Update,
  now: number,
  send = telegramApi(env),
) {
  const message = update.message;
  const callback = update.callback_query;
  const sender = callback?.from ?? message?.from;
  const chat = callback?.message?.chat ?? message?.chat;
  const allowed = new Set(
    (env.TELEGRAM_USER_IDS ?? "").split(/[,\s]+/).filter(Boolean),
  );
  if (
    !chat ||
    !sender ||
    sender.is_bot ||
    message?.sender_chat ||
    !allowed.has(String(sender.id))
  ) {
    if (callback) {
      await send("answerCallbackQuery", {
        callback_query_id: callback.id,
        text: "Access denied",
      });
    }
    return;
  }
  if (!["private", "group", "supergroup"].includes(chat.type)) {
    return;
  }
  const chatId = String(chat.id);
  const scope = chat.type === "private" ? undefined : chatId;
  /** Sends a bounded plain-text reply to the chat that issued the command. */
  const reply = (text: string) =>
    send("sendMessage", { chat_id: chatId, text: text.slice(0, 3900) });
  /** Sends a reply whose dynamic fields have already been escaped for Telegram HTML. */
  const replyWithFormatting = (text: string) =>
    send("sendMessage", { chat_id: chatId, text, parse_mode: "HTML" });
  /** Acknowledges a button press with a callback response, or sends a plain-text command reply. */
  const answer = (text: string) =>
    callback
      ? send("answerCallbackQuery", { callback_query_id: callback.id, text })
      : reply(text);

  if (callback) {
    const match = /^(details|mute|ack):(\d+)$/.exec(callback.data ?? "");
    const row = match
      ? await database(env)
          .select({ check_id: outbox.checkId, incident: outbox.incident })
          .from(outbox)
          .where(
            and(
              eq(outbox.id, Number(match[2])),
              eq(outbox.kind, "failure"),
              eq(outbox.status, "sent"),
            ),
          )
          .get()
      : null;
    const check = row ? await get(env, { id: row.check_id }) : undefined;
    if (
      !match ||
      !row ||
      !check ||
      !visible(env, check, scope) ||
      destination(env, check) !== chatId
    ) {
      await answer("This button is unavailable here.");
      return;
    }
    if (match[1] === "details") {
      await answer("Check details");
      await replyWithFormatting(details(env, check));
      return;
    }
    if (!Number.isSafeInteger(update.update_id)) {
      return;
    }
    const action: Action =
      match[1] === "mute" ? { kind: "mute", seconds: 3600 } : { kind: "ack" };
    const result = await act(env, { id: check.id }, action, now, {
      chat: chatId,
      incident: row.incident,
      updateId: update.update_id,
    });
    await answer(
      result.result === "ok"
        ? action.kind === "mute"
          ? "Muted for one hour"
          : "Acknowledged"
        : "This action is no longer available.",
    );
    return;
  }

  const match = /^\/([a-z]+)(?:@\w+)?(?:\s+(.*))?$/.exec(
    message?.text?.trim() ?? "",
  );
  if (!match) {
    return;
  }
  const [, command, args = ""] = match;
  const [name, value, ...extra] = args.split(/\s+/);
  const accessible = (await list(env)).filter((check) =>
    visible(env, check, scope),
  );
  if (
    scope !== undefined &&
    !accessible.length &&
    scope !== env.DEFAULT_TELEGRAM_CHAT_ID
  ) {
    return;
  }
  if (command === "help") {
    await reply(help);
    return;
  }
  if (command === "status" && !name) {
    await reply(statusForBot(accessible));
    return;
  }
  if (command === "checks" || command === "down") {
    await reply(
      accessible
        .filter((c) => command === "checks" || view(c).status === "down")
        .map((c) => `${c.name} · ${view(c).status}`)
        .join("\n") || "No matching checks.",
    );
    return;
  }
  const check = accessible.find((c) => c.name === name);
  if (!check) {
    await reply("Check unavailable. Use /checks for accessible names.");
    return;
  }
  if (command === "status") {
    await replyWithFormatting(details(env, check));
    return;
  }
  if (command === "history") {
    const recent = await history(env, check.id, 12);
    const labels: Record<string, string> = {
      start: "Started",
      success: "Succeeded",
      failure: "Failure reported",
      incident_opened: "Incident opened",
      missed_deadline: "Missed deadline",
      recovery: "Recovered",
      notification_sent: "Notification sent",
      notification_failed: "Notification failed",
      pause: "Paused",
      resume: "Resumed",
      mute: "Muted",
      unmute: "Unmuted",
      ack: "Acknowledged",
    };
    const lines = recent.map(
      (event) =>
        `<b>${escapeHtml(labels[event.kind] ?? event.kind.replaceAll("_", " "))}</b> · ${escapeHtml(time(env, event.at))}`,
    );
    await replyWithFormatting(
      [`<b>${escapeHtml(check.name)} · Recent activity</b>`, "", ...lines].join(
        "\n",
      ) + (lines.length ? "" : "No events yet."),
    );
    return;
  }
  let action: Action;
  if (command === "mute") {
    const seconds = durationSeconds(value ?? "");
    if (seconds === null || extra.length) {
      await reply("Use /mute check 2h.");
      return;
    }
    action = { kind: "mute", seconds };
  } else if (
    command === "pause" ||
    command === "resume" ||
    command === "unmute" ||
    command === "ack"
  ) {
    action = { kind: command };
  } else {
    await reply(help);
    return;
  }
  if (!Number.isSafeInteger(update.update_id)) {
    return;
  }
  const result = await act(env, { id: check.id }, action, now, {
    chat: scope,
    updateId: update.update_id,
  });
  if (result.result === "ok") {
    await replyWithFormatting(details(env, result.check));
  }
}
