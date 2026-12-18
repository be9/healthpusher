import { D1BudgetExceeded, D1CallBudget } from "../src/d1-budget";
import {
  applyD1Migrations,
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { scan } from "../src/index";
import { createSchema, deadline, transition } from "../src/monitor";
import { act, create, get, history, patch } from "../src/store";
import type { Env } from "../src/store";
import { deliverOne, handleTelegram } from "../src/telegram";

const bindings = env as unknown as Env & {
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
};
const testEnv: Env = {
  ...bindings,
  DB: bindings.DB,
  MANAGEMENT_API_KEY: "test-admin",
  TELEGRAM_WEBHOOK_SECRET: "test-webhook",
  DEFAULT_TELEGRAM_CHAT_ID: "-123",
  TELEGRAM_USER_IDS: "11,12",
};
const now = Date.parse("2026-01-01T12:00:00Z");
const config = (name = "backup") => {
  const { paused: _, ...check } = createSchema.parse({
    name,
    schedule: { type: "interval", seconds: 3600 },
    grace_seconds: 300,
    max_runtime_seconds: 1800,
  });
  return check;
};
const createCheck = (name?: string, paused = false) =>
  create(testEnv, config(name), paused, now);

beforeAll(async () => applyD1Migrations(testEnv.DB, bindings.TEST_MIGRATIONS));
beforeEach(async () => {
  await testEnv.DB.batch(
    ["outbox", "events", "checks", "telegram_updates", "chat_limits"].map(
      (table) => testEnv.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
});

async function request(
  path: string,
  method = "GET",
  data?: unknown,
  auth = true,
) {
  const context = createExecutionContext();
  const response = await worker.fetch(
    new Request(new URL(path, "https://health.example"), {
      method,
      headers: auth ? { Authorization: "Bearer test-admin" } : {},
      body: data === undefined ? undefined : JSON.stringify(data),
    }),
    testEnv,
    context,
  );
  await waitOnExecutionContext(context);
  return response;
}

describe("HTTP", () => {
  it("isolates credentials, supports check renaming, and revokes rotated UUIDs", async () => {
    expect(
      (await request("/api/v1/checks", "GET", undefined, false)).status,
    ).toBe(401);
    const created = await request("/api/v1/checks", "POST", config());
    expect(created.status).toBe(201);
    const check = await created.json<{ id: string; ping_url: string }>();
    expect((await request(check.ping_url, "GET")).status).toBe(405);
    expect((await request(check.ping_url, "HEAD")).status).toBe(405);
    expect(
      (await request(check.ping_url + "/start", "POST", undefined, false))
        .status,
    ).toBe(204);
    expect(
      (await request(check.ping_url + "/0", "POST", undefined, false)).status,
    ).toBe(204);
    expect(
      (await request(check.ping_url + "/fail", "POST", "failed", false)).status,
    ).toBe(204);
    expect(
      (await request(check.ping_url + "/2", "POST", "exit", false)).status,
    ).toBe(204);
    expect((await request(check.ping_url + "/300", "POST")).status).toBe(404);
    const rename = await request(`/api/v1/checks/${check.id}`, "PATCH", {
      name: "new-name",
    });
    expect(await rename.json()).toMatchObject({
      name: "new-name",
      grace_seconds: 300,
    });
    const details = await (await request(`/api/v1/checks/${check.id}`)).json();
    expect(details).toMatchObject({ ping_url: check.ping_url });
    const rotation = await (
      await request(`/api/v1/checks/${check.id}/rotate`, "POST")
    ).json<{ ping_url: string }>();
    expect(rotation.ping_url).not.toBe(check.ping_url);
    expect((await request(check.ping_url, "POST")).status).toBe(404);
    const page = await (
      await request(`/api/v1/checks/${check.id}/history?limit=1`)
    ).json();
    expect(page).toMatchObject({
      items: [expect.anything()],
      next_before: expect.any(Number),
    });
  });

  it("rejects malformed, oversized and conflicting requests", async () => {
    const check = await createCheck();
    expect(
      (await request("/telegram/webhook", "POST", { update_id: 1 })).status,
    ).toBe(401);
    expect((await request("/api/v1/checks", "POST", config())).status).toBe(
      409,
    );
    expect(
      (
        await request("/api/v1/checks", "POST", {
          ...config(),
          schedule: { type: "cron", expression: "80 4 * * *" },
        })
      ).status,
    ).toBe(400);
    expect(
      (await request(`/ping/${check.pingKey}/fail`, "POST", "x".repeat(4097)))
        .status,
    ).toBe(413);
    expect(await history(testEnv, check.id, 10)).toHaveLength(0);
  });
});

describe("deadlines", () => {
  it("preserves the first start and atomically records one timeout under concurrent scans", async () => {
    const check = await createCheck();
    const start = now + 3_840_000;
    await act(testEnv, check, { kind: "start" }, start);
    const running = await get(testEnv, check);
    expect(running?.state.deadline).toBe(start + 1_800_000);
    await act(testEnv, check, { kind: "start" }, start + 300_000);
    expect((await get(testEnv, check))?.state.deadline).toBe(
      running?.state.deadline,
    );
    await Promise.all([
      scan(testEnv, start + 1_800_000),
      scan(testEnv, start + 1_800_000),
    ]);
    const items = await history(testEnv, check.id, 20);
    expect(items.filter((e) => e.kind === "incident_opened")).toHaveLength(1);
    expect((await get(testEnv, check))?.state.incident?.cause).toBe(
      "execution_timeout",
    );
  });

  it("records late success silently and restarts the schedule on resume", async () => {
    const check = await createCheck("paused", true);
    await scan(testEnv, now + 9_000_000);
    expect((await get(testEnv, check))?.state.incident).toBeNull();
    await act(testEnv, check, { kind: "resume" }, now);
    await act(testEnv, check, { kind: "success" }, now + 3_900_001);
    expect(await history(testEnv, check.id, 10)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "missed_deadline",
          detail: expect.objectContaining({ silent: true }),
        }),
      ]),
    );
    expect(
      await testEnv.DB.prepare("SELECT count(*) AS total FROM outbox").first(
        "total",
      ),
    ).toBe(0);
  });

  it("uses fixed cron times and an explicit time zone", () => {
    const cfg = {
      ...config(),
      grace_seconds: 0,
      schedule: {
        type: "cron",
        expression: "0 3 * * *",
        timezone: "Asia/Barnaul",
      } as const,
    };
    const first = deadline(cfg, now, "UTC");
    expect(new Date(first).toISOString()).toBe("2026-01-01T20:00:00.000Z");
    expect(deadline(cfg, first + 20 * 60_000, "UTC")).toBe(first + 86_400_000);
    const spring = Date.parse("2026-03-08T05:00:00Z");
    const adjusted = {
      ...cfg,
      schedule: {
        type: "cron",
        expression: "0 2 * * *",
        timezone: "America/New_York",
      } as const,
    };
    expect(deadline(adjusted, spring, "UTC")).toBeGreaterThan(spring);
  });

  it("acknowledges reminders and alerts when mute expires while down", () => {
    const cfg = { ...config(), reminder_seconds: 60 };
    const initial = {
      paused: false,
      deadline: now,
      lastSuccess: null,
      started: null,
      mutedUntil: null,
      incident: null,
    };
    const muted = transition(
      initial,
      cfg,
      { kind: "mute", seconds: 3600 },
      now,
      "UTC",
    );
    const failed = transition(
      muted.state,
      cfg,
      { kind: "failure" },
      now + 100,
      "UTC",
    );
    expect(failed.notifications).toHaveLength(0);
    const expired = transition(
      failed.state,
      cfg,
      { kind: "tick" },
      now + 3_600_000,
      "UTC",
    );
    expect(expired.notifications.map((item) => item.kind)).toEqual(["failure"]);
    const ack = transition(
      expired.state,
      cfg,
      { kind: "ack" },
      now + 3_600_001,
      "UTC",
    );
    expect(
      transition(ack.state, cfg, { kind: "tick" }, now + 3_800_000, "UTC")
        .notifications,
    ).toHaveLength(0);
  });
});

describe("Telegram", () => {
  it("sends a single delayed summary after an unsuccessful failure send and recovery", async () => {
    const epoch = Date.now();
    const check = await createCheck();
    await act(testEnv, check, { kind: "failure", message: "Disk full" }, epoch);
    const send = vi
      .fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValue({ ok: true });
    expect(await deliverOne(testEnv, epoch, send)).toBe(true);
    await act(testEnv, check, { kind: "success" }, epoch + 10_000);
    expect(await deliverOne(testEnv, epoch + 61_000, send)).toBe(true);
    expect(send.mock.calls[1][1].text).toContain(
      "The initial alert was delayed",
    );
    expect(await deliverOne(testEnv, epoch + 70_000, send)).toBe(false);
  });

  it("handles all 12 simultaneous failures and recoveries in order at the chat rate", async () => {
    const epoch = Date.now();
    const items = await Promise.all(
      Array.from({ length: 12 }, (_, i) => createCheck(`job-${i}`)),
    );
    await scan(testEnv, epoch);
    const alerts = vi.fn().mockResolvedValue({ ok: true });
    for (let i = 0; i < items.length; i++) {
      expect(await deliverOne(testEnv, epoch + i * 3200, alerts)).toBe(true);
    }
    for (const check of items) {
      await act(testEnv, check, { kind: "success" }, epoch + 50_000);
    }
    for (let i = 0; i < items.length; i++) {
      expect(await deliverOne(testEnv, epoch + 50_000 + i * 3200, alerts)).toBe(
        true,
      );
    }
    expect(
      alerts.mock.calls
        .slice(0, 12)
        .every(([, payload]) => payload.text.includes("is down")),
    ).toBe(true);
    expect(
      alerts.mock.calls
        .slice(12)
        .every(([, payload]) => payload.text.includes("recovered")),
    ).toBe(true);
  });

  it("enforces group scope and applies duplicate mutating updates once", async () => {
    const check = await createCheck();
    await patch(testEnv, check.id, { telegram_chat_id: "-777" }, now);
    const send = vi.fn().mockResolvedValue({ ok: true });
    const update = (id: number, user: number, chat: number, text: string) => ({
      update_id: id,
      message: {
        from: { id: user },
        chat: { id: chat, type: "supergroup" },
        text,
      },
    });
    await handleTelegram(
      testEnv,
      update(1, 13, -777, "/pause backup"),
      now,
      send,
    );
    expect(send).not.toHaveBeenCalled();
    await handleTelegram(
      testEnv,
      update(2, 11, -123, "/status backup"),
      now,
      send,
    );
    expect(send.mock.calls[0][1].text).toContain("unavailable");
    await handleTelegram(
      testEnv,
      update(3, 11, -777, "/mute backup 2h"),
      now,
      send,
    );
    await handleTelegram(
      testEnv,
      update(3, 11, -777, "/mute backup 2h"),
      now + 5000,
      send,
    );
    expect((await get(testEnv, check))?.state.mutedUntil).toBe(now + 7_200_000);
  });
});

describe("release checks", () => {
  it("rolls back check state if a transition cannot record its history", async () => {
    const check = await createCheck();
    await testEnv.DB.prepare(
      "CREATE TRIGGER reject_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'test failure'); END",
    ).run();
    try {
      await expect(
        act(testEnv, check, { kind: "failure" }, now),
      ).rejects.toThrow();
      expect((await get(testEnv, check))?.state.incident).toBeNull();
      expect(
        await testEnv.DB.prepare("SELECT count(*) AS total FROM outbox").first(
          "total",
        ),
      ).toBe(0);
    } finally {
      await testEnv.DB.prepare("DROP TRIGGER reject_event").run();
    }
  });

  it("prunes history older than 90 days through the scheduled handler", async () => {
    const check = await create(testEnv, config(), true, Date.now());
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const cutoff = now - 90 * 86_400_000;
    try {
      for (const timestamp of [cutoff - 1, cutoff, now]) {
        await testEnv.DB.prepare(
          "INSERT INTO events (check_id, at, kind, detail) VALUES (?, ?, 'start', '{}')",
        )
          .bind(check.id, timestamp)
          .run();
      }
      await worker.scheduled(
        createScheduledController({ scheduledTime: now, cron: "* * * * *" }),
        testEnv,
      );
      expect(
        (await history(testEnv, check.id, 10)).map((item) => item.at),
      ).toEqual([now, cutoff]);
    } finally {
      clock.mockRestore();
    }
  });

  it("validates the documented HTTP routes against the running Worker", async () => {
    const { default: specification } = await import("../openapi.json");
    const check = await createCheck();
    const placeholder = crypto.randomUUID();
    for (const [pattern, operations] of Object.entries(specification.paths)) {
      for (const method of Object.keys(operations)) {
        const path = pattern
          .replace("{id}", placeholder)
          .replace("{uuid}", placeholder)
          .replace("{exit_code}", "0");
        const response = await request(path, method.toUpperCase());
        expect(response.status, `${method} ${pattern}`).not.toBe(405);
        if (response.status === 404) {
          expect(await response.json()).not.toEqual({
            error: "Route not found",
          });
        }
      }
    }
    expect((await get(testEnv, check))?.id).toBe(check.id);
  });
});

it("formats Telegram alerts, details and history in the configured default timezone", async () => {
  const localEnv = { ...testEnv, DEFAULT_TIMEZONE: "Asia/Novosibirsk" };
  const chat = { id: 11, type: "private" };
  const from = { id: 11 };
  const check = await create(localEnv, config("local-clock"), false, now);
  const send = vi.fn().mockResolvedValue({ ok: true });

  await act(localEnv, check, { kind: "failure" }, now);
  await deliverOne(localEnv, now, send);
  expect(send.mock.calls[0][1].text).toContain("1 Jan 2026, 19:00:00 GMT+7");

  await handleTelegram(
    localEnv,
    { update_id: 1, message: { from, chat, text: "/status local-clock" } },
    now,
    send,
  );
  expect(send.mock.calls[1][1].text).toContain("1 Jan 2026, 20:05:00 GMT+7");

  await handleTelegram(
    localEnv,
    { update_id: 2, message: { from, chat, text: "/history local-clock" } },
    now,
    send,
  );
  expect(send.mock.calls[2][1].text).toContain("1 Jan 2026, 19:00:00 GMT+7");
  expect(send.mock.calls[2][1].text).not.toContain("2026-01-01T");
});

it("bolds Telegram alert names and quotes diagnostics without interpreting markup", async () => {
  const check = await createCheck("nightly-backup");
  await act(
    testEnv,
    check,
    { kind: "failure", message: "<b>disk & cache</b>" },
    now,
  );
  const send = vi.fn().mockResolvedValue({ ok: true });
  await deliverOne(testEnv, now, send);

  expect(send.mock.calls[0][1]).toMatchObject({
    parse_mode: "HTML",
    text: expect.stringContaining(
      "🔴 <b>nightly-backup</b> is down\nFailure reported\n\n",
    ),
    reply_markup: {
      inline_keyboard: [
        [
          expect.objectContaining({ text: "Acknowledge" }),
          expect.objectContaining({ text: "Mute 1h" }),
          expect.objectContaining({ text: "Details" }),
        ],
      ],
    },
  });
  expect(send.mock.calls[0][1].text).toContain(
    "<blockquote>&lt;b&gt;disk &amp; cache&lt;/b&gt;</blockquote>",
  );
});

describe("scheduled D1 call budget", () => {
  it("lets only one concurrent sender claim a Telegram notification", async () => {
    const epoch = Date.now();
    const check = await createCheck("concurrent-delivery");
    await act(testEnv, check, { kind: "failure" }, epoch);
    const send = vi.fn().mockResolvedValue({ ok: true });

    const results = await Promise.all([
      deliverOne(testEnv, epoch, send),
      deliverOne(testEnv, epoch, send),
    ]);

    expect(results.sort()).toEqual([false, true]);
    expect(send).toHaveBeenCalledTimes(1);
    const entries = await history(testEnv, check.id, 10);
    expect(
      entries.filter((event) => event.kind === "notification_sent"),
    ).toHaveLength(1);
  });

  it("counts failed calls and stops before spending reserved capacity", async () => {
    const budget = new D1CallBudget(2);
    const call = budget.track(1);
    const failed = vi.fn().mockRejectedValue(new Error("D1 unavailable"));
    await expect(call(failed)).rejects.toThrow("D1 unavailable");
    expect(budget.remaining).toBe(1);

    const reserved = vi.fn().mockResolvedValue("delivered");
    await expect(call(reserved)).rejects.toBeInstanceOf(D1BudgetExceeded);
    expect(reserved).not.toHaveBeenCalled();
    await expect(budget.track()(reserved)).resolves.toBe("delivered");
    expect(budget.remaining).toBe(0);
  });

  it("counts each incident batch once and budgets five deliveries after a burst", async () => {
    const epoch = Date.now();
    const budget = new D1CallBudget(48);
    const call = budget.track();
    const send = vi.fn().mockResolvedValue({ ok: true });

    await scan(testEnv, epoch, budget.track(3));
    expect(budget.remaining).toBe(47);

    await Promise.all(
      Array.from({ length: 12 }, (_, i) => createCheck(`budget-job-${i}`)),
    );
    await scan(testEnv, epoch, budget.track(3));
    expect(budget.remaining).toBe(34); // One list read and one batch per check.

    for (let i = 0; i < 5; i++) {
      expect(await deliverOne(testEnv, epoch + i * 3200, send, call)).toBe(
        true,
      );
    }
    expect(send).toHaveBeenCalledTimes(5);
    expect(budget.remaining).toBe(19); // One selection and two batches per alert.
  });

  it("defers overflow checks while keeping enough calls to send a queued alert", async () => {
    const epoch = Date.now();
    const budget = new D1CallBudget(48);
    await Promise.all(
      Array.from({ length: 47 }, (_, i) => createCheck(`overflow-job-${i}`)),
    );

    await scan(testEnv, epoch, budget.track(3));
    expect(budget.remaining).toBe(3);
    const countIncidents = () =>
      testEnv.DB.prepare(
        "SELECT count(*) AS total FROM events WHERE kind = 'incident_opened'",
      ).first("total");
    expect(await countIncidents()).toBe(44);

    const send = vi.fn().mockResolvedValue({ ok: true });
    expect(await deliverOne(testEnv, epoch, send, budget.track())).toBe(true);
    expect(budget.remaining).toBe(0);

    const nextBudget = new D1CallBudget(48);
    await scan(testEnv, epoch + 60_000, nextBudget.track(3));
    expect(await countIncidents()).toBe(47);
    expect(nextBudget.remaining).toBe(44);
  });
});
