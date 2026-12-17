import { Cron } from "croner";
import { z } from "zod";

export const duration = z.number().int().min(1).max(31_536_000);
const timezone = z
  .string()
  .max(100)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return !/^[+-]/.test(value);
    } catch {
      return false;
    }
  }, "Expected an IANA time zone");

const schedule = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("interval"), seconds: duration }),
  z.strictObject({
    type: z.literal("cron"),
    expression: z
      .string()
      .trim()
      .max(100)
      .refine(
        (s) => s.split(/\s+/).length === 5 && /^[\d*,/\-\sA-Za-z]+$/.test(s),
      ),
    timezone: timezone.optional(),
  }),
]);

const configFields = {
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/),
  description: z.string().max(500),
  schedule,
  grace_seconds: z.number().int().min(0).max(31_536_000),
  max_runtime_seconds: duration,
  reminder_seconds: duration.nullable(),
  telegram_chat_id: z
    .union([
      z.string().regex(/^-?[1-9]\d{0,15}$/),
      z
        .number()
        .int()
        .safe()
        .refine((value) => value !== 0),
    ])
    .transform(String)
    .nullable(),
};

export const createSchema = z.strictObject({
  ...configFields,
  description: configFields.description.default(""),
  grace_seconds: configFields.grace_seconds.default(300),
  max_runtime_seconds: configFields.max_runtime_seconds.default(1800),
  reminder_seconds: configFields.reminder_seconds.default(null),
  telegram_chat_id: configFields.telegram_chat_id.default(null),
  paused: z.boolean().default(false),
});
export const patchSchema = z.strictObject(configFields).partial();
export type Config = Omit<z.output<typeof createSchema>, "paused">;

export interface Incident {
  id: string;
  since: number;
  cause: string;
  acknowledged: boolean;
  nextReminder: number | null;
}

export interface State {
  paused: boolean;
  deadline: number;
  started: number | null;
  lastSuccess: number | null;
  mutedUntil: number | null;
  incident: Incident | null;
}

export type Action =
  | {
      kind:
        "tick" | "start" | "success" | "pause" | "resume" | "unmute" | "ack";
    }
  | { kind: "failure"; exit_code?: number; message?: string }
  | { kind: "mute"; seconds: number };

export interface Entry {
  kind: string;
  detail: Record<string, unknown>;
}

export interface Notification extends Entry {
  kind: "failure" | "recovery" | "reminder";
  incident: string;
}

export function deadline(
  config: Config,
  now: number,
  defaultTimezone: string,
): number {
  const schedule = config.schedule;
  if (schedule.type === "interval")
    return now + 1000 * (schedule.seconds + config.grace_seconds);
  const cron = new Cron(schedule.expression, {
    timezone: schedule.timezone ?? defaultTimezone,
    mode: "5-part",
  });
  const next = cron.nextRun(new Date(now));
  if (!next) throw new RangeError("Cron has no future occurrence");
  return next.getTime() + config.grace_seconds * 1000;
}

export function initialState(
  config: Config,
  now: number,
  zone: string,
  paused: boolean,
): State {
  return {
    deadline: deadline(config, now, zone),
    paused,
    started: null,
    lastSuccess: null,
    mutedUntil: null,
    incident: null,
  };
}

export function status(
  state: State,
): "paused" | "down" | "running" | "new" | "up" {
  if (state.paused) return "paused";
  if (state.incident) return "down";
  if (state.started !== null) return "running";
  return state.lastSuccess === null ? "new" : "up";
}

export function transition(
  previous: State,
  config: Config,
  action: Action,
  now: number,
  zone: string,
) {
  const state = structuredClone(previous);
  const entries: Entry[] = [];
  const notifications: Notification[] = [];
  const record = (kind: string, detail: Entry["detail"] = {}) =>
    entries.push({ kind, detail });
  const notify = (
    kind: Notification["kind"],
    incident: Incident,
    detail: Entry["detail"] = {},
  ) => {
    notifications.push({
      kind,
      incident: incident.id,
      detail: { since: incident.since, cause: incident.cause, ...detail },
    });
  };
  const muted = () => state.mutedUntil !== null;
  const reminder = () =>
    config.reminder_seconds === null
      ? null
      : now + config.reminder_seconds * 1000;
  const open = (cause: string, since: number, detail: Entry["detail"] = {}) => {
    if (state.incident) return;
    state.incident = {
      id: crypto.randomUUID(),
      cause,
      since,
      acknowledged: false,
      nextReminder: reminder(),
    };
    record("incident_opened", { cause, since, ...detail });
    if (!muted())
      notify("failure", state.incident, {
        last_success: state.lastSuccess,
        ...detail,
      });
  };
  const endMute = () => {
    if (!muted()) return;
    state.mutedUntil = null;
    record("unmute");
    if (state.incident && !state.paused) {
      state.incident.nextReminder = reminder();
      notify("failure", state.incident, { resumed_after_mute: true });
    }
  };
  const late = now > state.deadline;
  const cause =
    state.started === null ? "missed_heartbeat" : "execution_timeout";

  switch (action.kind) {
    case "tick":
      if (state.mutedUntil !== null && now >= state.mutedUntil) endMute();
      if (state.paused) break;
      if (now >= state.deadline) open(cause, state.deadline);
      if (
        !muted() &&
        state.incident &&
        !state.incident.acknowledged &&
        state.incident.nextReminder !== null &&
        now >= state.incident.nextReminder
      ) {
        notify("reminder", state.incident);
        state.incident.nextReminder = reminder();
        record("reminder_due");
      }
      break;
    case "pause":
      if (state.paused) break;
      state.paused = true;
      state.started = null;
      state.incident = null;
      record("pause");
      break;
    case "resume":
      if (!state.paused) break;
      state.paused = false;
      state.deadline = deadline(config, now, zone);
      record("resume");
      break;
    case "mute":
      state.mutedUntil = now + action.seconds * 1000;
      record("mute", { until: state.mutedUntil });
      break;
    case "unmute":
      endMute();
      break;
    case "ack":
      if (!state.incident || state.incident.acknowledged) break;
      state.incident.acknowledged = true;
      state.incident.nextReminder = null;
      record("ack", { incident: state.incident.id });
      break;
    case "start":
      if (state.paused || state.started !== null) {
        record("start_ignored", { paused: state.paused });
        break;
      }
      if (late) open(cause, state.deadline);
      state.started = now;
      state.deadline = now + config.max_runtime_seconds * 1000;
      record("start");
      break;
    case "success":
    case "failure": {
      const elapsed = state.started === null ? null : now - state.started;
      const detail = {
        duration_ms: elapsed,
        ...(action.kind === "failure"
          ? { exit_code: action.exit_code, message: action.message }
          : {}),
        ...(state.paused ? { paused: true } : {}),
      };
      record(action.kind, detail);
      if (state.paused) break;
      state.started = null;
      if (action.kind === "failure") {
        open("explicit_failure", now, detail);
        break;
      }
      if (state.incident) {
        record("recovery", { since: state.incident.since });
        if (!muted()) notify("recovery", state.incident, { recovered_at: now });
      } else if (late) {
        record("missed_deadline", {
          cause,
          deadline: state.deadline,
          silent: true,
        });
      }
      state.incident = null;
      state.lastSuccess = now;
      state.deadline = deadline(config, now, zone);
      break;
    }
  }
  return { state, entries, notifications };
}
