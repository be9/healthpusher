import { Cron } from "croner";
import { z } from "zod";

/** Validates a positive duration in seconds, up to 365 days. */
export const duration = z.number().int().min(1).max(31_536_000);
/** Validates named time zones supported by the runtime and rejects numeric offsets. */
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

/** Accepts either an elapsed-time interval or a five-field cron expression with an optional time zone. */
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

/** Shares field validation between create and patch so both endpoints accept the same values. */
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

/** Validates a new check and supplies defaults for omitted settings. */
export const createSchema = z.strictObject({
  ...configFields,
  description: configFields.description.default(""),
  grace_seconds: configFields.grace_seconds.default(300),
  max_runtime_seconds: configFields.max_runtime_seconds.default(1800),
  reminder_seconds: configFields.reminder_seconds.default(null),
  telegram_chat_id: configFields.telegram_chat_id.default(null),
  paused: z.boolean().default(false),
});
/** Validates partial updates without filling in settings the caller omitted. */
export const patchSchema = z.strictObject(configFields).partial();
/** Validated check settings. The pause flag lives with runtime state. */
export type Config = Omit<z.output<typeof createSchema>, "paused">;

/** Tracks one open outage, its cause, and whether or when to send another reminder. */
export interface Incident {
  id: string;
  since: number;
  cause: string;
  acknowledged: boolean;
  nextReminder: number | null;
}

/** Stores a check’s live state. Timestamps are Unix milliseconds. The deadline covers the heartbeat while idle and the runtime limit while a job is running. */
export interface State {
  paused: boolean;
  deadline: number;
  started: number | null;
  lastSuccess: number | null;
  mutedUntil: number | null;
  incident: Incident | null;
}

/** An action from a scheduled scan, job ping, or operator command that can change check state. */
export type Action =
  | {
      kind:
        "tick" | "start" | "success" | "pause" | "resume" | "unmute" | "ack";
    }
  | { kind: "failure"; exit_code?: number; message?: string }
  | { kind: "mute"; seconds: number };

/** A history event and its event-specific data, before the store adds IDs and a timestamp. */
export interface Entry {
  kind: string;
  detail: Record<string, unknown>;
}

/** A requested Telegram notification tied to the incident that produced it. */
export interface Notification extends Entry {
  kind: "failure" | "recovery" | "reminder";
  incident: string;
}

/** Calculates a heartbeat deadline from the supplied time. Adds grace to the interval or the next cron occurrence in the effective time zone. */
export function deadline(
  config: Config,
  now: number,
  defaultTimezone: string,
): number {
  const schedule = config.schedule;
  if (schedule.type === "interval") {
    return now + 1000 * (schedule.seconds + config.grace_seconds);
  }
  const cron = new Cron(schedule.expression, {
    timezone: schedule.timezone ?? defaultTimezone,
    mode: "5-part",
  });
  const next = cron.nextRun(new Date(now));
  if (!next) {
    throw new RangeError("Cron has no future occurrence");
  }
  return next.getTime() + config.grace_seconds * 1000;
}

/** Creates a check’s starting state and first heartbeat deadline before any job pings arrive. */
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

/** Returns the public status, with a pause taking precedence over an incident or a running job. */
export function status(
  state: State,
): "paused" | "down" | "running" | "new" | "up" {
  if (state.paused) {
    return "paused";
  }
  if (state.incident) {
    return "down";
  }
  if (state.started !== null) {
    return "running";
  }
  return state.lastSuccess === null ? "new" : "up";
}

/** Applies one action to a copy of the current state and collects history and notifications for the store to persist. */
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
  /** Adds an event to the history for this transition. */
  const record = (kind: string, detail: Entry["detail"] = {}) =>
    entries.push({ kind, detail });
  /** Queues an incident notification with the opening time and cause needed to render it later. */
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
  /** Checks whether notification delivery is suspended. The tick action clears expired mutes. */
  const muted = () => state.mutedUntil !== null;
  /** Computes the next reminder from the current action time, or null when reminders are disabled. */
  const reminder = () =>
    config.reminder_seconds === null
      ? null
      : now + config.reminder_seconds * 1000;
  /** Opens a single incident if the check is healthy and queues its first alert if notification delivery is enabled. */
  const open = (cause: string, since: number, detail: Entry["detail"] = {}) => {
    if (state.incident) {
      return;
    }
    state.incident = {
      id: crypto.randomUUID(),
      cause,
      since,
      acknowledged: false,
      nextReminder: reminder(),
    };
    record("incident_opened", { cause, since, ...detail });
    if (!muted()) {
      notify("failure", state.incident, {
        last_success: state.lastSuccess,
        ...detail,
      });
    }
  };
  /** Clears the mute and alerts again if monitoring is active and the incident is still open. */
  const endMute = () => {
    if (!muted()) {
      return;
    }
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
      if (state.mutedUntil !== null && now >= state.mutedUntil) {
        endMute();
      }
      if (state.paused) {
        break;
      }
      if (now >= state.deadline) {
        open(cause, state.deadline);
      }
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
      if (state.paused) {
        break;
      }
      state.paused = true;
      state.started = null;
      state.incident = null;
      record("pause");
      break;
    case "resume":
      if (!state.paused) {
        break;
      }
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
      if (!state.incident || state.incident.acknowledged) {
        break;
      }
      state.incident.acknowledged = true;
      state.incident.nextReminder = null;
      record("ack", { incident: state.incident.id });
      break;
    case "start":
      if (state.paused || state.started !== null) {
        record("start_ignored", { paused: state.paused });
        break;
      }
      if (late) {
        open(cause, state.deadline);
      }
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
      if (state.paused) {
        break;
      }
      state.started = null;
      if (action.kind === "failure") {
        open("explicit_failure", now, detail);
        break;
      }
      if (state.incident) {
        record("recovery", { since: state.incident.since });
        if (!muted()) {
          notify("recovery", state.incident, { recovered_at: now });
        }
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
