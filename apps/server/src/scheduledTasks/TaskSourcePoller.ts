/**
 * Fork: polled event sources for webhook tasks. A command source runs a shell command and hands
 * each item with an unseen id to the webhook pipeline. The state both polled sources share
 * (handled ids, cursor, health), the handler script step and the active window live here, so the
 * Slack poller uses the same ones.
 */
import type {
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskActiveWindow,
  ScheduledTaskId,
  ScheduledTaskWebhookCommandSource,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import { findFailedWebhookFilter } from "./webhookFilter.ts";

const TICK = "10 seconds";
/** A handled id is forgotten this long after a poll last returned it. */
const SEEN_TTL_SECONDS = 7 * 24 * 60 * 60;
const COMMAND_OUTPUT_LIMIT = 1024 * 1024;
const WINDOW_COMMAND_CACHE_MS = 5 * 60 * 1_000;
/** A poll that changed nothing refreshes clients' "polled" time at most this often. */
const QUIET_HEALTH_PUBLISH_MS = 5 * 60 * 1_000;

export type PolledTask = ScheduledTask & {
  readonly schedule: Extract<ScheduledTask["schedule"], { type: "webhook" }>;
};

type CommandTask = PolledTask & {
  readonly schedule: { readonly command: ScheduledTaskWebhookCommandSource };
};

const isCommandTask = (task: ScheduledTask): task is CommandTask =>
  task.enabled &&
  task.blockedByPolicy === undefined &&
  task.schedule.type === "webhook" &&
  task.schedule.command !== undefined;

export interface SourceItem {
  readonly id: string;
  /** The item as compact JSON: the delivery body. */
  readonly bodyText: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads a command's stdout: a JSON array, JSON lines, or `{ items, cursor }`. */
export function parseSourceOutput(
  stdout: string,
):
  | { readonly items: ReadonlyArray<SourceItem>; readonly cursor?: string }
  | { readonly error: string } {
  const text = stdout.trim();
  if (text === "") return { items: [] };
  let values: unknown[];
  let cursor: string | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) values = parsed;
    else if (isRecord(parsed) && Array.isArray(parsed.items)) {
      values = parsed.items;
      if (typeof parsed.cursor === "string") cursor = parsed.cursor;
      else if (parsed.cursor != null) return { error: "`cursor` must be a string." };
    } else values = [parsed];
  } catch {
    try {
      values = text
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as unknown);
    } catch {
      return { error: "Output is not a JSON array, JSON lines, or {items, cursor}." };
    }
  }
  const items: SourceItem[] = [];
  for (const [index, value] of values.entries()) {
    const id = isRecord(value) ? value.id : undefined;
    if ((typeof id !== "string" || id.trim() === "") && typeof id !== "number") {
      return { error: `Item ${index} has no string or number \`id\`.` };
    }
    items.push({ id: String(id), bodyText: JSON.stringify(value) });
  }
  return cursor === undefined ? { items } : { items, cursor };
}

/** The last stderr line, such as "401 Unauthorized", so a failed poll says why. */
const lastLine = (stderr: string) => {
  const line = stderr.trim().split("\n").at(-1)?.trim().slice(0, 200);
  return line ? ` ${line}` : "";
};

export type HandlerDecision = "handled" | "escalate" | "drop";

/** First stdout line is the decision, later lines the note. Anything else escalates. */
export function parseHandlerOutput(result: ScheduledTaskService.TaskScriptResult): {
  readonly decision: HandlerDecision;
  readonly note: string | null;
  readonly error?: string;
} {
  if (result._tag === "failed") {
    return { decision: "escalate", note: null, error: `Handler script: ${result.reason}` };
  }
  if (result.code !== 0) {
    return {
      decision: "escalate",
      note: null,
      error: `Handler script exited ${result.code ?? "without a code"}.`,
    };
  }
  const [first = "", ...rest] = result.stdout.trim().split("\n");
  const word = first.trim().toLowerCase();
  const note = rest.join("\n").trim() || null;
  if (word === "handled" || word === "escalate" || word === "drop") {
    return { decision: word, note };
  }
  return {
    decision: "escalate",
    note: null,
    error: `Handler script printed "${first.trim().slice(0, 40)}", not handled, escalate or drop.`,
  };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const minutesOf = (time: string) => {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);
  return hours * 60 + minutes;
};

/** Whether `nowMs` falls in the window's days and hours, read in its time zone. */
export function isInsideWindowHours(
  window: ScheduledTaskActiveWindow,
  nowMs: number,
  defaultTimeZone: string,
): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: window.timeZone ?? defaultTimeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(nowMs);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  const today = WEEKDAYS.indexOf(part("weekday"));
  const now = Number(part("hour")) * 60 + Number(part("minute"));
  let day = today;
  if (window.start !== undefined && window.end !== undefined) {
    const start = minutesOf(window.start);
    const end = minutesOf(window.end);
    if (start < end) {
      if (now < start || now >= end) return false;
    } else if (start > end) {
      // Past midnight: the hours after midnight belong to the day the window opened.
      if (now >= end && now < start) return false;
      if (now < end) day = (today + 6) % 7;
    }
  }
  return window.weekdays === undefined || window.weekdays.includes(day);
}

export type EscalateOutcome = "taken" | "skipped" | "retry";
export type EventOutcome = "handled" | "escalated" | "dropped" | "skipped" | "retry";

/** State and steps the command and Slack pollers share. */
export const makeTaskSources = Effect.gen(function* () {
  const tasks = yield* ScheduledTaskService.ScheduledTaskService;
  const sql = yield* SqlClient.SqlClient;
  const windowChecks = new Map<ScheduledTaskId, { at: number; script: string; open: boolean }>();
  const defaultTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const published = new Map<ScheduledTaskId, { at: number; state: string }>();

  /**
   * Clients see health through the task list, which is re-sent whole on each change, so a poll
   * that changed nothing publishes only every few minutes.
   */
  const publishHealth = Effect.fn("TaskSources.publishHealth")(function* (task: PolledTask) {
    const [row] = yield* sql<{
      readonly last_error: string | null;
      readonly consecutive_failures: number;
      readonly handled_count: number;
      readonly escalated_count: number;
      readonly dropped_count: number;
    }>`
      SELECT last_error, consecutive_failures, handled_count, escalated_count, dropped_count
      FROM scheduled_task_sources WHERE task_id = ${task.id}
    `;
    const state =
      row === undefined
        ? ""
        : [
            row.last_error,
            row.consecutive_failures,
            row.handled_count,
            row.escalated_count,
            row.dropped_count,
          ].join("\u0000");
    const now = yield* Clock.currentTimeMillis;
    const last = published.get(task.id);
    if (last !== undefined && last.state === state && now - last.at < QUIET_HEALTH_PUBLISH_MS) {
      return;
    }
    published.set(task.id, { at: now, state });
    yield* tasks.publishSourceHealth();
  });

  /** A row for an older task with the same id starts over. */
  const resetStale = (task: PolledTask) =>
    sql`DELETE FROM scheduled_task_sources
      WHERE task_id = ${task.id} AND task_created_at <> ${task.createdAt}`;

  const loadCursor = Effect.fn("TaskSources.loadCursor")(function* (task: PolledTask) {
    yield* resetStale(task);
    const [row] = yield* sql<{ readonly cursor: string | null }>`
      SELECT cursor FROM scheduled_task_sources WHERE task_id = ${task.id}
    `;
    return row?.cursor ?? null;
  });

  /** Records one poll. Returns true when the error is new, so the caller logs it once. */
  const recordPoll = Effect.fn("TaskSources.recordPoll")(function* (
    task: PolledTask,
    result: { readonly error: string | null; readonly cursor?: string | null },
  ) {
    yield* resetStale(task);
    const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    const [before] = yield* sql<{ readonly last_error: string | null }>`
      SELECT last_error FROM scheduled_task_sources WHERE task_id = ${task.id}
    `;
    const failed = result.error !== null;
    yield* sql`
      INSERT INTO scheduled_task_sources (
        task_id, task_created_at, cursor, last_polled_at, last_success_at, last_error,
        consecutive_failures
      ) VALUES (
        ${task.id}, ${task.createdAt}, ${result.cursor ?? null}, ${now},
        ${failed ? null : now}, ${result.error}, ${failed ? 1 : 0}
      )
      ON CONFLICT (task_id) DO UPDATE SET
        cursor = ${result.cursor === undefined ? sql`scheduled_task_sources.cursor` : sql`excluded.cursor`},
        last_polled_at = excluded.last_polled_at,
        last_success_at = COALESCE(excluded.last_success_at, scheduled_task_sources.last_success_at),
        last_error = excluded.last_error,
        consecutive_failures = ${failed ? sql`scheduled_task_sources.consecutive_failures + 1` : sql`0`}
    `;
    yield* publishHealth(task);
    return failed && before?.last_error !== result.error;
  });

  const count = (task: PolledTask, outcome: "handled" | "escalated" | "dropped") => {
    const column = sql.literal(`${outcome}_count`);
    return sql`
      INSERT INTO scheduled_task_sources (task_id, task_created_at, ${column})
      VALUES (${task.id}, ${task.createdAt}, 1)
      ON CONFLICT (task_id) DO UPDATE SET ${column} = scheduled_task_sources.${column} + 1
    `;
  };

  const seenIds = Effect.fn("TaskSources.seenIds")(function* (
    taskId: ScheduledTaskId,
    ids: ReadonlyArray<string>,
  ) {
    if (ids.length === 0) return new Set<string>();
    const rows = yield* sql<{ readonly item_id: string }>`
      SELECT item_id FROM scheduled_task_source_seen
      WHERE task_id = ${taskId} AND ${sql.in("item_id", ids)}
    `;
    return new Set(rows.map((row) => row.item_id));
  });

  /** Marks ids handled, or refreshes them so an item a source keeps returning never expires. */
  const touchSeen = Effect.fn("TaskSources.touchSeen")(function* (
    taskId: ScheduledTaskId,
    ids: ReadonlyArray<string>,
  ) {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    for (const id of ids) {
      yield* sql`
        INSERT INTO scheduled_task_source_seen (task_id, item_id, last_seen_at)
        VALUES (${taskId}, ${id}, ${now})
        ON CONFLICT (task_id, item_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
      `;
    }
    yield* sql`DELETE FROM scheduled_task_source_seen WHERE last_seen_at < ${now - SEEN_TTL_SECONDS}`;
  });

  /** Inside the window's hours, and its command (cached) exits 0. No window: always. */
  const isActive = Effect.fn("TaskSources.isActive")(function* (task: PolledTask, nowMs: number) {
    const window = task.schedule.activeWindow;
    if (window === undefined) return true;
    if (!isInsideWindowHours(window, nowMs, defaultTimeZone)) return false;
    if (window.command === undefined) return true;
    const cached = windowChecks.get(task.id);
    if (
      cached !== undefined &&
      cached.script === window.command &&
      nowMs - cached.at < WINDOW_COMMAND_CACHE_MS
    ) {
      return cached.open;
    }
    const result = yield* tasks.runTaskScript(task, window.command);
    const open = result._tag === "ran" && result.code === 0;
    if (result._tag === "failed") {
      yield* Effect.logWarning("task source window command failed", {
        taskId: task.id,
        reason: result.reason,
      });
    }
    windowChecks.set(task.id, { at: nowMs, script: window.command, open });
    return open;
  });

  /**
   * One new event: the handler script decides, then the decision is logged and counted. Only
   * `escalate` reaches the agent, through `escalate`, which gets the handler's note.
   */
  const processEvent = Effect.fn("TaskSources.processEvent")(function* (
    task: PolledTask,
    event: {
      readonly id: string;
      readonly bodyText: string;
      readonly escalate: (
        note: string | undefined,
      ) => Effect.Effect<EscalateOutcome, ScheduledTaskError>;
    },
  ) {
    const handler = task.schedule.handler;
    const decided =
      handler === undefined
        ? { decision: "escalate" as const, note: null }
        : parseHandlerOutput(
            yield* tasks.runTaskScript(task, handler, {
              stdin: event.bodyText,
              maxOutputBytes: 16 * 1024,
            }),
          );
    if ("error" in decided && decided.error !== undefined) {
      yield* Effect.logWarning("task source handler failed; escalating", {
        taskId: task.id,
        eventId: event.id,
        error: decided.error,
      });
    }
    if (decided.decision !== "escalate") {
      const outcome = decided.decision === "handled" ? "handled" : "dropped";
      yield* tasks.recordSourceDecision({
        taskId: task.id,
        eventId: event.id,
        bodyText: event.bodyText,
        outcome,
        note: decided.note,
      });
      yield* count(task, outcome);
      return outcome satisfies EventOutcome;
    }
    const note =
      "error" in decided && decided.error !== undefined
        ? `${decided.error} Treat this event as not yet triaged.`
        : (decided.note ?? undefined);
    const escalated = yield* event.escalate(note);
    if (escalated === "taken") yield* count(task, "escalated");
    return (escalated === "taken" ? "escalated" : escalated) satisfies EventOutcome;
  });

  return { loadCursor, recordPoll, seenIds, touchSeen, isActive, processEvent };
});

export class TaskSourcePoller extends Context.Service<
  TaskSourcePoller,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/scheduledTasks/TaskSourcePoller") {}

const make = Effect.gen(function* () {
  const tasks = yield* ScheduledTaskService.ScheduledTaskService;
  const sources = yield* makeTaskSources;
  const sweeping = yield* Semaphore.make(1);
  const lastPolled = new Map<
    ScheduledTaskId,
    { readonly createdAt: string; readonly at: number }
  >();

  const escalate = (task: CommandTask, item: SourceItem, bodyText: string) =>
    Effect.fnUntraced(function* (note: string | undefined) {
      const result = yield* tasks.triggerWebhook({
        hookId: task.id,
        token: "",
        method: "POST",
        path: "/command",
        query: "",
        headers: { "content-type": "application/json" },
        body: new TextEncoder().encode(bodyText),
        bodyText,
        relayDeliveryId: `source:${task.id}:${item.id}`,
        command: true,
        ...(note === undefined ? {} : { handlerNote: note }),
      });
      // Not taken while the task cannot run it, so the next poll offers the item again.
      if (result._tag !== "accepted") return result._tag === "expired" ? "skipped" : "retry";
      return result.outcome === "accepted" || result.outcome === "coalesced" ? "taken" : "skipped";
    });

  const poll = Effect.fn("TaskSourcePoller.poll")(function* (task: CommandTask) {
    const cursor = yield* sources.loadCursor(task);
    const result = yield* tasks.runTaskScript(task, task.schedule.command.run, {
      env: { T3_SOURCE_CURSOR: cursor ?? "" },
      maxOutputBytes: COMMAND_OUTPUT_LIMIT,
    });
    const failure =
      result._tag === "failed"
        ? result.reason
        : result.code !== 0
          ? `Exited ${result.code ?? "without a code"}.${lastLine(result.stderr)}`
          : result.stdoutTruncated
            ? "Output is over 1 MiB."
            : null;
    const parsed =
      result._tag === "ran" && failure === null ? parseSourceOutput(result.stdout) : null;
    const error = failure ?? (parsed !== null && "error" in parsed ? parsed.error : null);
    if (error !== null || parsed === null || "error" in parsed) {
      const message = `Source command failed: ${error ?? "no output"}`;
      if (yield* sources.recordPoll(task, { error: message })) {
        yield* tasks.recordSourcePollFailure(task.id, message);
      }
      return;
    }
    const seen = yield* sources.seenIds(
      task.id,
      parsed.items.map((item) => item.id),
    );
    const done: string[] = [];
    let stopped = false;
    for (const item of parsed.items) {
      if (seen.has(item.id) || done.includes(item.id)) {
        done.push(item.id);
        continue;
      }
      const bodyText = item.bodyText;
      const request = {
        method: "POST",
        path: "/command",
        query: "",
        headers: { "content-type": "application/json" },
        body: new TextEncoder().encode(bodyText),
        bodyText,
      };
      // Filtered here, before the handler, so filters cost no script run.
      if (findFailedWebhookFilter(task.schedule.filters ?? [], request) === null) {
        // ponytail: events run one after another, so slow handlers delay later tasks' polls.
        const outcome = yield* sources.processEvent(task, {
          id: item.id,
          bodyText,
          escalate: escalate(task, item, bodyText),
        });
        if (outcome === "retry") {
          stopped = true;
          break;
        }
      }
      done.push(item.id);
    }
    yield* sources.touchSeen(task.id, done);
    // A cursor saved past an item that has not run would skip it.
    yield* sources.recordPoll(
      task,
      stopped || parsed.cursor === undefined
        ? { error: null }
        : { error: null, cursor: parsed.cursor },
    );
  });

  const sweep = sweeping
    .withPermits(1)(
      Effect.gen(function* () {
        const { tasks: all } = yield* tasks.list();
        const now = yield* Clock.currentTimeMillis;
        const active = all.filter(isCommandTask);
        const ids = new Set<ScheduledTaskId>(active.map((task) => task.id));
        for (const id of lastPolled.keys()) if (!ids.has(id)) lastPolled.delete(id);
        for (const task of active) {
          const last = lastPolled.get(task.id);
          if (
            last !== undefined &&
            last.createdAt === task.createdAt &&
            now - last.at < task.schedule.command.everySeconds * 1_000
          ) {
            continue;
          }
          // Outside the window nothing polls, so an item still open when it starts runs then.
          if (!(yield* sources.isActive(task, now))) continue;
          lastPolled.set(task.id, { createdAt: task.createdAt, at: now });
          yield* poll(task).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("task source poll failed", { taskId: task.id, cause }),
            ),
          );
        }
      }),
    )
    .pipe(Effect.catchCause((cause) => Effect.logWarning("task source sweep failed", { cause })));

  const start: TaskSourcePoller["Service"]["start"] = Effect.fn("TaskSourcePoller.start")(
    function* () {
      yield* forkParked(sweep.pipe(Effect.repeat(Schedule.spaced(TICK)), Effect.asVoid));
    },
  );

  return TaskSourcePoller.of({ start });
});

export const layer = Layer.effect(TaskSourcePoller, make);
