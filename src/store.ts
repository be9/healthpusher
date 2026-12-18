import { runD1 } from "./d1-budget";
import type { D1Call } from "./d1-budget";
import { and, desc, eq, exists, lt, notExists, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { drizzle } from "drizzle-orm/d1";
import { checks, events, outbox, telegramUpdates } from "./schema";
import { deadline, initialState, status, transition } from "./monitor";
import type { Action, Config } from "./monitor";

/** Defines the D1 binding and deployment settings consumed by the Worker, including optional credentials. */
export interface Env {
  DB: D1Database;
  MANAGEMENT_API_KEY?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  DEFAULT_TIMEZONE?: string;
  DEFAULT_TELEGRAM_CHAT_ID?: string;
  TELEGRAM_USER_IDS?: string;
}

/** A stored check row, including its validated settings, current state, revision, and secret ping key. */
export type Check = typeof checks.$inferSelect;
/** Identifies a check by management ID, secret ping key, or unique name. */
export type Selector = { id: string } | { pingKey: string } | { name: string };
/** Optionally restricts a Telegram action to its chat and incident and supplies an update ID for deduplication. */
export type Scope = { chat?: string; incident?: string; updateId?: number };

/** Creates a typed Drizzle client for the Worker’s D1 binding. */
export const database = (env: Env) => drizzle(env.DB);
/** Returns the deployment’s default time zone, with UTC as the fallback. */
export const zone = (env: Env) => env.DEFAULT_TIMEZONE || "UTC";
/** Resolves a check’s Telegram chat override or falls back to the default chat. */
export const destination = (env: Env, check: Check) =>
  check.config.telegram_chat_id ?? env.DEFAULT_TELEGRAM_CHAT_ID ?? "";
/** Checks whether a chat can access this check. An omitted chat represents unrestricted access. */
export const visible = (env: Env, check: Check, chat?: string) =>
  chat === undefined || destination(env, check) === chat;

/** Projects a check into its public API shape without returning its stored ping credential. */
export function view(check: Check) {
  return {
    id: check.id,
    ...check.config,
    paused: check.state.paused,
    status: status(check.state),
    deadline: check.state.paused
      ? null
      : new Date(check.state.deadline).toISOString(),
    last_success: check.state.lastSuccess,
    started_at: check.state.started,
    muted_until: check.state.mutedUntil,
    incident: check.state.incident,
  };
}

/** Lists stored checks in name order for management views and scheduled scans. */
export async function list(env: Env) {
  return database(env).select().from(checks).orderBy(checks.name);
}

/** Looks up a single check using whichever key the caller supplied. */
export async function get(env: Env, selector: Selector) {
  const predicate =
    "id" in selector
      ? eq(checks.id, selector.id)
      : "name" in selector
        ? eq(checks.name, selector.name)
        : eq(checks.pingKey, selector.pingKey);
  return database(env).select().from(checks).where(predicate).get();
}

/** Reads events newest first, optionally starting strictly before a previous page’s cursor. */
export async function history(
  env: Env,
  checkId: string,
  limit: number,
  before?: number,
) {
  return database(env)
    .select()
    .from(events)
    .where(
      and(
        eq(events.checkId, checkId),
        before === undefined ? undefined : lt(events.id, before),
      ),
    )
    .orderBy(desc(events.id))
    .limit(limit);
}

/** Creates a check with separate random management and ping identifiers and an initial deadline. */
export async function create(
  env: Env,
  config: Config,
  paused: boolean,
  now: number,
) {
  const check: Check = {
    id: crypto.randomUUID(),
    pingKey: crypto.randomUUID(),
    revision: crypto.randomUUID(),
    name: config.name,
    config,
    state: initialState(config, now, zone(env), paused),
  };
  await database(env).insert(checks).values(check);
  return check;
}

/** Signals that repeated writes lost a revision race and that the caller can retry. */
export class Conflict extends Error {}

/** Updates configuration against the current revision, recalculating idle deadlines or reminders when the relevant settings change. */
export async function patch(
  env: Env,
  id: string,
  change: Partial<Config>,
  now: number,
) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await get(env, { id });
    if (!current) {
      return;
    }
    const config = { ...current.config, ...change };
    const state = structuredClone(current.state);
    const nextDeadline = deadline(config, now, zone(env));
    if (
      state.started === null &&
      (change.schedule || change.grace_seconds !== undefined)
    ) {
      state.deadline = nextDeadline;
    }
    if (state.incident && change.reminder_seconds !== undefined) {
      state.incident.nextReminder =
        config.reminder_seconds && !state.incident.acknowledged
          ? now + config.reminder_seconds * 1000
          : null;
    }
    const result = await database(env)
      .update(checks)
      .set({ name: config.name, config, state, revision: crypto.randomUUID() })
      .where(and(eq(checks.id, id), eq(checks.revision, current.revision)))
      .returning();
    if (result[0]) {
      return result[0];
    }
  }
  throw new Conflict("Check changed concurrently. Retry the request.");
}

/** Applies a check action and writes state, history, and notification changes atomically. Rechecks chat and incident scope on retries and deduplicates Telegram updates. */
export async function act(
  env: Env,
  selector: Selector,
  action: Action,
  now: number,
  scope: Scope = {},
  snapshot?: Check,
  call: D1Call = runD1,
) {
  const db = database(env);
  const updateId = scope.updateId;
  const priorUpdate =
    updateId === undefined
      ? undefined
      : db
          .select({ id: telegramUpdates.id })
          .from(telegramUpdates)
          .where(eq(telegramUpdates.id, updateId));
  for (let attempt = 0; attempt < 4; attempt++) {
    const current =
      attempt === 0 && snapshot
        ? snapshot
        : await call(() => get(env, selector));
    if (!current || !visible(env, current, scope.chat)) {
      return { result: "missing" } as const;
    }
    if (scope.incident && scope.incident !== current.state.incident?.id) {
      return { result: "stale" } as const;
    }
    const { state, entries, notifications } = transition(
      current.state,
      current.config,
      action,
      now,
      zone(env),
    );
    if (entries.length === 0 && scope.updateId === undefined) {
      return { result: "ok", check: current } as const;
    }
    const revision = crypto.randomUUID();
    const guard = and(eq(checks.id, current.id), eq(checks.revision, revision));
    const wonUpdate = db.select({ id: checks.id }).from(checks).where(guard);
    const updateCheck = db
      .update(checks)
      .set({ state, revision })
      .where(
        and(
          eq(checks.id, current.id),
          eq(checks.revision, current.revision),
          priorUpdate && notExists(priorUpdate),
        ),
      );
    const statements: [typeof updateCheck, ...BatchItem<"sqlite">[]] = [
      updateCheck,
    ];
    if (updateId !== undefined) {
      statements.push(
        db.insert(telegramUpdates).select(
          db
            .select({
              id: sql<number>`${updateId}`.as("id"),
              at: sql<number>`${now}`.as("at"),
              revision: checks.revision,
            })
            .from(checks)
            .where(guard),
        ),
      );
    }

    // Only the revision that won the update can write history or enqueue alerts.
    for (const entry of entries) {
      statements.push(
        db.insert(events).select(
          db
            .select({
              id: sql`null`.as("id"),
              checkId: checks.id,
              at: sql<number>`${now}`.as("at"),
              kind: sql<string>`${entry.kind}`.as("kind"),
              detail: sql`${JSON.stringify(entry.detail)}`.as("detail"),
            })
            .from(checks)
            .where(guard),
        ),
      );
    }

    const prior = current.state.incident;
    const newAlertAfterMute = notifications.some(
      (item) => item.detail.resumed_after_mute === true,
    );
    if (
      prior &&
      (newAlertAfterMute ||
        action.kind === "pause" ||
        action.kind === "ack" ||
        action.kind === "mute" ||
        action.kind === "success")
    ) {
      const cancelAll =
        newAlertAfterMute ||
        action.kind === "pause" ||
        (action.kind === "success" && state.mutedUntil !== null);
      statements.push(
        db
          .update(outbox)
          .set({ status: "cancelled" })
          .where(
            and(
              eq(outbox.incident, prior.id),
              eq(outbox.status, "pending"),
              cancelAll ? undefined : eq(outbox.kind, "reminder"),
              exists(wonUpdate),
            ),
          ),
      );
    }

    for (const notification of notifications) {
      statements.push(
        db.insert(outbox).select(
          db
            .select({
              id: sql`null`.as("id"),
              checkId: checks.id,
              incident: sql<string>`${notification.incident}`.as("incident"),
              kind: sql`${notification.kind}`.as("kind"),
              at: sql<number>`${now}`.as("at"),
              due: sql<number>`${now}`.as("due"),
              status: sql`'pending'`.as("status"),
              attempts: sql<number>`0`.as("attempts"),
              claim: sql`null`.as("claim"),
              detail: sql`${JSON.stringify(notification.detail)}`.as("detail"),
            })
            .from(checks)
            .where(guard),
        ),
      );
    }

    const [update] = await call(() => db.batch(statements));
    if (update.meta.changes) {
      return {
        result: "ok",
        check: { ...current, state, revision },
      } as const;
    }
    if (priorUpdate && (await call(() => priorUpdate.get()))) {
      return { result: "duplicate" } as const;
    }
  }
  throw new Conflict("Check changed concurrently. Retry the request.");
}

/** Counts the checks in each public status for the supplied set. */
export function summary(items: Check[]) {
  const counts = { new: 0, up: 0, running: 0, down: 0, paused: 0 };
  for (const check of items) {
    counts[status(check.state)]++;
  }
  return { total: items.length, ...counts };
}

/** Formats summary counts as a compact Telegram reply. */
export function statusForBot(items: Check[]) {
  const counts = summary(items);
  return `${counts.total} checks · ${counts.up} up · ${counts.down} down · ${counts.running} running · ${counts.paused} paused · ${counts.new} new`;
}
