import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { Config, State } from "./monitor";

/** Stores check configuration, runtime state, the secret ping key, and the revision used to guard concurrent writes. */
export const checks = sqliteTable("checks", {
  id: text().primaryKey().notNull(),
  name: text().notNull().unique(),
  pingKey: text("ping_key").notNull().unique(),
  config: text({ mode: "json" }).$type<Config>().notNull(),
  state: text({ mode: "json" }).$type<State>().notNull(),
  revision: text().notNull(),
});

/** Stores per-check history. Indexes support pagination by event ID and expiration by age. */
export const events = sqliteTable(
  "events",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    checkId: text("check_id")
      .notNull()
      .references(() => checks.id, { onDelete: "cascade" }),
    at: integer().notNull(),
    kind: text().notNull(),
    detail: text({ mode: "json" }).$type<Record<string, unknown>>().notNull(),
  },
  (table) => [
    index("events_check_cursor").on(table.checkId, table.id),
    index("events_at").on(table.at),
  ],
);

/** Stores notification work until it is sent, failed, or cancelled. A claim and due time let the Worker retry abandoned sends. */
export const outbox = sqliteTable(
  "outbox",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    checkId: text("check_id")
      .notNull()
      .references(() => checks.id, { onDelete: "cascade" }),
    incident: text().notNull(),
    kind: text()
      .$type<"failure" | "recovery" | "summary" | "reminder">()
      .notNull(),
    at: integer().notNull(),
    due: integer().notNull(),
    status: text()
      .$type<"pending" | "sending" | "sent" | "failed" | "cancelled">()
      .notNull(),
    attempts: integer().notNull().default(0),
    claim: text(),
    detail: text({ mode: "json" }).$type<Record<string, unknown>>().notNull(),
  },
  (table) => [
    index("outbox_status_due").on(table.status, table.due),
    index("outbox_incident").on(table.incident, table.kind),
  ],
);

/** Records handled Telegram update IDs to prevent webhook retries from applying the same operator action twice. */
export const telegramUpdates = sqliteTable(
  "telegram_updates",
  {
    id: integer().primaryKey(),
    at: integer().notNull(),
    revision: text().notNull(),
  },
  (table) => [index("telegram_updates_at").on(table.at)],
);

/** Stores each Telegram chat’s next allowed send time and coordinates concurrent senders. */
export const chatLimits = sqliteTable("chat_limits", {
  chat: text().primaryKey().notNull(),
  next: integer().notNull(),
});
