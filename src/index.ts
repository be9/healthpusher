import { D1BudgetExceeded, D1CallBudget, runD1 } from "./d1-budget";
import type { D1Call } from "./d1-budget";
import { Hono } from "hono";
import { z } from "zod";
import { eq, lt } from "drizzle-orm";
import { checks, events, outbox, telegramUpdates } from "./schema";
import { createSchema, deadline, duration, patchSchema } from "./monitor";
import type { Action } from "./monitor";
import {
  act,
  Conflict,
  create,
  database,
  get,
  history,
  list,
  patch,
  summary,
  view,
  zone,
} from "./store";
import type { Check, Env } from "./store";
import { deliverOne, handleTelegram } from "./telegram";

/** Exposes the Worker environment to Hono route handlers as typed bindings. */
type Bindings = { Bindings: Env };
const app = new Hono<Bindings>();
const encoder = new TextEncoder();
const uuid = z.uuid();
const mutationNames = [
  "pause",
  "resume",
  "mute",
  "unmute",
  "ack",
  "rotate",
] as const;

/** Compares hashes of the configured and supplied secrets without an early exit on a mismatched byte. */
async function secretEquals(
  expected: string | undefined,
  supplied: string | undefined,
) {
  if (!expected || !supplied) {
    return false;
  }
  const [a, b] = await Promise.all(
    [expected, supplied].map((value) =>
      crypto.subtle.digest("SHA-256", encoder.encode(value)),
    ),
  );
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

/** Carries an HTTP status and a client-facing message for invalid requests. */
class RequestError extends Error {
  /** Creates an error with the status the HTTP error handler should return. */
  constructor(
    public readonly status: 400 | 404 | 413,
    message: string,
  ) {
    super(message);
  }
}

/** Reads a request body up to the supplied byte limit and cancels the stream if the limit is exceeded. */
async function body(request: Request, limit: number) {
  if (!request.body) {
    return new Uint8Array();
  }
  const reader = request.body.getReader();
  const buffer = new Uint8Array(limit);
  let used = 0;
  try {
    for (
      let chunk = await reader.read();
      !chunk.done;
      chunk = await reader.read()
    ) {
      if (chunk.value.length + used > limit) {
        await reader.cancel();
        throw new RequestError(413, "Request body is too large.");
      }
      buffer.set(chunk.value, used);
      used += chunk.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return buffer.subarray(0, used);
}

/** Parses a bounded UTF-8 JSON request and reports malformed input as a client error. */
async function json(request: Request) {
  const bytes = await body(request, 32_768);
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as unknown;
  } catch {
    throw new RequestError(400, "Expected a valid JSON request body.");
  }
}

/** Builds a check’s secret ping URL using the origin of the current management request. */
function pingUrl(request: Request, check: Check) {
  return new URL(`/ping/${check.pingKey}`, request.url).href;
}

/** Attempts a queued Telegram delivery after an HTTP action. A rejected attempt leaves scheduled retries available. */
async function bestEffortDelivery(env: Env) {
  try {
    await deliverOne(env, Date.now());
  } catch {
    console.error(
      "Telegram delivery could not complete. Pending messages will be retried.",
    );
  }
}

/** Prevents response caching because management replies can include secret ping URLs and live state. */
app.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});

const management = new Hono<Bindings>();
/** Requires the deployment’s management bearer token on every management route. */
management.use("*", async (c, next) => {
  if (
    !(await secretEquals(
      c.env.MANAGEMENT_API_KEY,
      c.req.header("Authorization")?.match(/^Bearer (.+)$/i)?.[1],
    ))
  ) {
    c.header("WWW-Authenticate", "Bearer");
    return c.json({ error: "Unauthorized" }, 401);
  }
  await next();
});
/** Returns aggregate counts for each check status. */
management.get("/status", async (c) => c.json(summary(await list(c.env))));
/** Lists check state and configuration without exposing ping keys. */
management.get("/checks", async (c) =>
  c.json({ items: (await list(c.env)).map(view) }),
);
/** Creates a check and returns its secret ping URL and management resource location. */
management.post("/checks", async (c) => {
  const { paused, ...config } = createSchema.parse(await json(c.req.raw));
  validateSchedule(c.env, config);
  const check = await create(c.env, config, paused, Date.now());
  c.header("Location", `/api/v1/checks/${check.id}`);
  return c.json({ ...view(check), ping_url: pingUrl(c.req.raw, check) }, 201);
});
/** Returns a single check with its secret ping URL for authenticated operators. */
management.get("/checks/:id", async (c) => {
  const check = await get(c.env, { id: c.req.param("id") });
  if (!check) {
    return c.json({ error: "Check not found" }, 404);
  }
  return c.json({ ...view(check), ping_url: pingUrl(c.req.raw, check) });
});
/** Validates the resulting schedule before applying configuration changes. */
management.patch("/checks/:id", async (c) => {
  const change = patchSchema.parse(await json(c.req.raw));
  const check = await get(c.env, { id: c.req.param("id") });
  if (!check) {
    return c.json({ error: "Check not found" }, 404);
  }
  validateSchedule(c.env, { ...check.config, ...change });
  const updated = await patch(c.env, check.id, change, Date.now());
  return updated
    ? c.json(view(updated))
    : c.json({ error: "Check not found" }, 404);
});
/** Deletes a check. D1 cascades the deletion to its history and queued messages. */
management.delete("/checks/:id", async (c) => {
  const deleted = await database(c.env)
    .delete(checks)
    .where(eq(checks.id, c.req.param("id")))
    .returning({ id: checks.id });
  return deleted.length
    ? c.body(null, 204)
    : c.json({ error: "Check not found" }, 404);
});
/** Pages through a check’s newest events using an exclusive event ID cursor. */
management.get("/checks/:id/history", async (c) => {
  const id = c.req.param("id");
  if (!(await get(c.env, { id }))) {
    return c.json({ error: "Check not found" }, 404);
  }
  const query = z
    .object({
      limit: z.coerce.number().int().min(1).max(100).default(25),
      before: z.coerce.number().int().safe().positive().optional(),
    })
    .parse(c.req.query());
  const rows = await history(c.env, id, query.limit + 1, query.before);
  const items = rows.slice(0, query.limit);
  return c.json({
    items,
    next_before: rows.length > query.limit ? items.at(-1)?.id : null,
  });
});
for (const name of mutationNames) {
  /** Rotates ping keys or applies an operator action through the shared state machine. */
  management.post(`/checks/:id/${name}`, async (c) => {
    const id = c.req.param("id");
    if (name === "rotate") {
      const [check] = await database(c.env)
        .update(checks)
        .set({ pingKey: crypto.randomUUID(), revision: crypto.randomUUID() })
        .where(eq(checks.id, id))
        .returning();
      if (!check) {
        return c.json({ error: "Check not found" }, 404);
      }
      return c.json({ ...view(check), ping_url: pingUrl(c.req.raw, check) });
    }
    const action: Action =
      name === "mute"
        ? {
            kind: name,
            ...z
              .strictObject({ seconds: duration })
              .parse(await json(c.req.raw)),
          }
        : { kind: name };
    const result = await act(c.env, { id }, action, Date.now());
    if (result.result !== "ok") {
      return c.json({ error: "Check not found" }, 404);
    }
    if (name === "unmute") {
      c.executionCtx.waitUntil(bestEffortDelivery(c.env));
    }
    return c.json(view(result.check));
  });
}
app.route("/api/v1", management);

/** Checks that the schedule can produce a future deadline and converts scheduling errors into HTTP 400 responses. */
function validateSchedule(env: Env, config: Check["config"]) {
  try {
    deadline(config, Date.now(), zone(env));
  } catch {
    throw new RequestError(
      400,
      "Invalid schedule, time zone or cron expression with no future run.",
    );
  }
}

/** Authenticates the ping URL, translates the signal into a check action, and attempts delivery for completed jobs. */
app.post("/ping/:key/:signal?", async (c) => {
  const key = c.req.param("key");
  if (!uuid.safeParse(key).success) {
    return c.json({ error: "Check not found" }, 404);
  }
  const signal = c.req.param("signal");
  let action: Action;
  if (!signal || signal === "0") {
    action = { kind: "success" };
  } else if (signal === "start") {
    action = { kind: "start" };
  } else if (
    signal === "fail" ||
    (/^[1-9]\d{0,2}$/.test(signal) && Number(signal) <= 255)
  ) {
    const bytes = await body(c.req.raw, 4096);
    let message: string;
    try {
      message = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new RequestError(400, "Diagnostics must be UTF-8 plain text.");
    }
    action = {
      kind: "failure",
      exit_code: signal === "fail" ? undefined : Number(signal),
      message: message || undefined,
    };
  } else {
    return c.json({ error: "Unknown ping signal" }, 404);
  }
  const result = await act(c.env, { pingKey: key }, action, Date.now());
  if (result.result !== "ok") {
    return c.json({ error: "Check not found" }, 404);
  }
  if (action.kind !== "start") {
    c.executionCtx.waitUntil(bestEffortDelivery(c.env));
  }
  return c.body(null, 204);
});
/** Rejects other methods on ping URLs and advertises POST as the supported method. */
app.all("/ping/*", (c) => {
  c.header("Allow", "POST");
  return c.req.method === "HEAD"
    ? c.body(null, 405)
    : c.json({ error: "Use POST for pings." }, 405);
});

/** Authenticates Telegram’s webhook header, validates the update, and hands it to the bot. */
app.post("/telegram/webhook", async (c) => {
  if (
    !(await secretEquals(
      c.env.TELEGRAM_WEBHOOK_SECRET,
      c.req.header("X-Telegram-Bot-Api-Secret-Token"),
    ))
  ) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const update = z
    .object({
      update_id: z.number().int(),
      message: z
        .object({
          from: z
            .object({ id: z.number().int(), is_bot: z.boolean().optional() })
            .optional(),
          sender_chat: z.unknown().optional(),
          chat: z.object({ id: z.number().int(), type: z.string() }),
          text: z.string().optional(),
        })
        .optional(),
      callback_query: z
        .object({
          id: z.string(),
          from: z.object({
            id: z.number().int(),
            is_bot: z.boolean().optional(),
          }),
          message: z
            .object({
              chat: z.object({ id: z.number().int(), type: z.string() }),
            })
            .optional(),
          data: z.string().optional(),
        })
        .optional(),
    })
    .parse(await json(c.req.raw));
  await handleTelegram(c.env, update, Date.now());
  c.executionCtx.waitUntil(bestEffortDelivery(c.env));
  return c.body(null, 204);
});

/** Maps expected request, validation, and concurrency errors to JSON responses and logs unexpected failures. */
app.onError((error, c) => {
  if (error instanceof RequestError) {
    return c.json({ error: error.message }, error.status);
  }
  if (error instanceof z.ZodError) {
    return c.json(
      {
        error: "Invalid request",
        issues: error.issues.map((issue) => ({
          path: issue.path,
          message: issue.message,
        })),
      },
      400,
    );
  }
  const cause =
    error.cause instanceof Error ? error.cause.message : error.message;
  if (
    error instanceof Conflict ||
    /UNIQUE constraint failed: checks\.name/.test(cause)
  ) {
    return c.json(
      {
        error:
          error instanceof Conflict
            ? error.message
            : "Check name already exists",
      },
      409,
    );
  }
  console.error("Healthpusher request failed.", error.name);
  return c.json({ error: "Internal server error" }, 500);
});
/** Returns the same JSON error shape for URLs that match no route. */
app.notFound((c) => c.json({ error: "Route not found" }, 404));

/** Evaluates checks at one timestamp until the scan uses its allotted D1 calls. */
export async function scan(env: Env, now: number, call: D1Call = runD1) {
  // Process snapshots sequentially. A ping that wins a concurrent update forces the scan to re-read the check.
  for (const check of await call(() => list(env))) {
    try {
      await act(env, { id: check.id }, { kind: "tick" }, now, {}, check, call);
    } catch (error) {
      if (error instanceof D1BudgetExceeded) {
        break;
      }
      console.error(
        "Scheduled check failed.",
        check.id,
        error instanceof Error ? error.name : "Unknown",
      );
    }
  }
}

/** Removes event and notification data older than 90 days and Telegram deduplication records older than seven days. */
async function prune(env: Env, now: number) {
  const cutoff = now - 90 * 86_400_000;
  const db = database(env);
  await db.batch([
    db.delete(events).where(lt(events.at, cutoff)),
    db.delete(outbox).where(lt(outbox.at, cutoff)),
    db
      .delete(telegramUpdates)
      .where(lt(telegramUpdates.at, now - 7 * 86_400_000)),
  ]);
}

export default {
  fetch: app.fetch,
  /** Runs the minute scan, periodic retention cleanup, and as many notification sends as the remaining query budget allows. */
  async scheduled(controller, env) {
    // Scan time reflects execution time, including any delay between the trigger and the invocation.
    // Keep two calls in reserve below the free plan’s 50-call limit.
    const budget = new D1CallBudget(48);
    // One delivery can use a selection and two batches. Reserve those calls during the scan.
    const deliveryCalls = 3;
    const maxDeliveries = 5;
    await scan(env, Date.now(), budget.track(deliveryCalls));

    if (
      new Date(controller.scheduledTime).getUTCMinutes() === 0 &&
      budget.remaining > deliveryCalls
    ) {
      await budget.track(deliveryCalls)(() => prune(env, Date.now()));
    }

    const call = budget.track();
    for (
      let slot = 0;
      slot < maxDeliveries && budget.remaining >= deliveryCalls;
      slot++
    ) {
      if (!(await deliverOne(env, Date.now(), undefined, call))) {
        break;
      }
      if (slot + 1 < maxDeliveries && budget.remaining >= deliveryCalls) {
        await new Promise((resolve) => setTimeout(resolve, 3200));
      }
    }
  },
} satisfies ExportedHandler<Env>;
