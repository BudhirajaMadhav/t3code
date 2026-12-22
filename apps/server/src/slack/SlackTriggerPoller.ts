/**
 * Fork: polls Slack search for webhook tasks that read Slack and hands each new message to the
 * scheduled task service as one delivery, so filters, the prompt template, the delivery log and
 * exactly-once claims all work as they do for HTTP requests.
 */
import {
  ThreadId,
  type ScheduledTask,
  type ScheduledTaskId,
  type ScheduledTaskWebhookSlackSource,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { findFailedWebhookFilter } from "../scheduledTasks/webhookFilter.ts";
import { forkParked } from "../serverActivation.ts";
import * as SlackReader from "./SlackReader.ts";
import type { SlackSearchMessage } from "./slackThreadWatch.ts";

const TICK = "30 seconds";
/** Search can list a message after newer ones, so each poll reads this far back again. */
const OVERLAP_SECONDS = 5 * 60;
/** After a restart a task catches up at most this far back, like a relay-held webhook. */
const CATCH_UP_SECONDS = 24 * 60 * 60;

export class SlackTriggerPoller extends Context.Service<
  SlackTriggerPoller,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/slack/SlackTriggerPoller") {}

type SlackTask = ScheduledTask & {
  readonly schedule: Extract<ScheduledTask["schedule"], { type: "webhook" }> & {
    readonly slack: ScheduledTaskWebhookSlackSource;
  };
};

const isSlackTask = (task: ScheduledTask): task is SlackTask =>
  task.enabled &&
  task.blockedByPolicy === undefined &&
  task.schedule.type === "webhook" &&
  task.schedule.slack !== undefined;

interface PollState {
  /** A task deleted and created again with the same id starts over. */
  readonly createdAt: string;
  /** Unix seconds, inclusive, for the next search. */
  readonly since: number;
  readonly lastPolledAt: number;
  /** `channel:ts` of messages already handled, kept while they can come back in the overlap. */
  readonly seen: ReadonlyMap<string, number>;
  readonly lastError: string | null;
}

const decodeLinks = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ channelId: Schema.String, threadTs: Schema.NullOr(Schema.String) }),
    ),
  ),
);
const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1_000);
const messageKey = (message: SlackSearchMessage) => `${message.channelId}:${message.ts}`;

/** Where a new task, or one seen for the first time after a restart, starts reading. */
export function initialSince(
  task: Pick<ScheduledTask, "createdAt" | "lastRunAt">,
  nowSeconds: number,
  afterRestart: boolean,
): number {
  const created = seconds(task.createdAt);
  if (!afterRestart) return Math.max(created, nowSeconds - OVERLAP_SECONDS);
  const lastRun = task.lastRunAt === null ? created : seconds(task.lastRunAt) - OVERLAP_SECONDS;
  return Math.max(created, lastRun, nowSeconds - CATCH_UP_SECONDS);
}

/** Where the next search starts once this one handled messages up to `stoppedAt` (if it stopped). */
export function nextSince(input: {
  readonly since: number;
  readonly nowSeconds: number;
  readonly messages: ReadonlyArray<SlackSearchMessage>;
  readonly truncated: boolean;
  readonly stoppedAt: SlackSearchMessage | undefined;
}): number {
  const last = input.messages.at(-1);
  const next =
    input.stoppedAt !== undefined
      ? Math.floor(Number(input.stoppedAt.ts))
      : input.truncated && last !== undefined
        ? Math.floor(Number(last.ts))
        : input.nowSeconds - OVERLAP_SECONDS;
  return Math.max(input.since, next);
}

function slackDeliveryBody(message: SlackSearchMessage): string {
  return JSON.stringify({
    channelId: message.channelId,
    channelName: message.channelName,
    ts: message.ts,
    threadTs: message.threadTs,
    userId: message.userId,
    author: message.author,
    text: message.text,
    permalink: message.permalink,
    mentions: message.mentions,
  });
}

const make = Effect.gen(function* () {
  const tasks = yield* ScheduledTaskService.ScheduledTaskService;
  const reader = yield* SlackReader.SlackReader;
  const sql = yield* SqlClient.SqlClient;
  const sweeping = yield* Semaphore.make(1);
  const states = new Map<ScheduledTaskId, PollState>();
  let firstSweep = true;

  /** T3 threads linked to a Slack thread, by `channel:threadTs`; departed threads are left out. */
  const readLinkedThreads = Effect.gen(function* () {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly links: string | null;
      readonly handoff_state: string | null;
    }>`
      SELECT thread_id,
        json_extract(payload_json, '$.slackThreads') AS links,
        json_extract(payload_json, '$.handoff.state') AS handoff_state
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND archived_at IS NULL
        AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.slackThreads[0]') END) IS NOT NULL
    `;
    const linked = new Map<string, ThreadId>();
    for (const row of rows) {
      if (row.handoff_state === "departed" || row.links === null) continue;
      const links = Option.getOrElse(decodeLinks(row.links), () => []);
      for (const link of links) {
        if (link.threadTs === null) continue;
        // ponytail: the first linked thread wins; pick the newest if several ever share a Slack thread.
        const key = `${link.channelId}:${link.threadTs}`;
        if (!linked.has(key)) linked.set(key, ThreadId.make(row.thread_id));
      }
    }
    return linked;
  });

  const deliver = Effect.fn("SlackTriggerPoller.deliver")(function* (
    task: SlackTask,
    message: SlackSearchMessage,
    linked: ReadonlyMap<string, ThreadId>,
  ) {
    const bodyText = slackDeliveryBody(message);
    const request = {
      hookId: task.id,
      token: "",
      method: "POST",
      path: "/slack",
      query: "",
      headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(bodyText),
      bodyText,
    };
    // Filtered here too, so the delivery list shows only the messages that matched.
    if (findFailedWebhookFilter(task.schedule.filters ?? [], request) !== null) return "skipped";
    // Search drops the "Sent using Claude" footer, so one read confirms the message is the user's
    // own. Messages Claude sent through the connector never run, so a reply cannot start a loop.
    const confirmed = yield* reader.readMessage(message);
    if (confirmed === null || confirmed.sentByClaude) return "skipped";
    const result = yield* tasks.triggerWebhook({
      ...request,
      relayDeliveryId: `slack:${task.id}:${message.channelId}:${message.ts}`,
      receivedAt: DateTime.formatIso(DateTime.makeUnsafe(Number(message.ts) * 1_000)),
      slack: {
        targetThreadId:
          linked.get(`${message.channelId}:${message.threadTs ?? message.ts}`) ?? null,
      },
    });
    if (result._tag === "rate_limited") return "retry";
    const taken =
      result._tag === "accepted" &&
      (result.outcome === "accepted" || result.outcome === "coalesced");
    const reaction = task.schedule.slack.reaction;
    if (taken && reaction !== undefined) {
      yield* reader
        .addReaction({ channelId: message.channelId, ts: message.ts, emoji: reaction })
        .pipe(
          Effect.catchTags({
            SlackReadError: (error) =>
              Effect.logWarning("slack trigger reaction failed", {
                taskId: task.id,
                detail: error.detail,
              }),
          }),
        );
    }
    return "handled";
  });

  const poll = Effect.fn("SlackTriggerPoller.poll")(function* (
    task: SlackTask,
    state: PollState,
    now: number,
  ) {
    const nowSeconds = Math.floor(now / 1_000);
    const found = yield* reader
      .search({ query: task.schedule.slack.query, after: state.since })
      .pipe(Effect.result);
    if (found._tag === "Failure") {
      const detail = found.failure.detail;
      yield* Effect.logWarning("slack trigger search failed", { taskId: task.id, detail });
      // One log row per distinct error, so a long outage does not flood the delivery list.
      if (detail !== state.lastError) {
        yield* tasks
          .recordSlackPollFailure(task.id, detail)
          .pipe(
            Effect.catchCause((cause) => Effect.logWarning("slack trigger log failed", { cause })),
          );
      }
      return { ...state, lastPolledAt: now, lastError: detail };
    }
    const { messages, truncated } = found.success;
    const seen = new Map(state.seen);
    let linked: ReadonlyMap<string, ThreadId> | undefined;
    let stoppedAt: SlackSearchMessage | undefined;
    for (const message of messages) {
      const key = messageKey(message);
      if (seen.has(key)) continue;
      if (!message.sentByClaude) {
        linked ??= yield* readLinkedThreads;
        const outcome = yield* deliver(task, message, linked).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("slack trigger delivery failed", { taskId: task.id, cause }).pipe(
              Effect.as("retry" as const),
            ),
          ),
        );
        if (outcome === "retry") {
          stoppedAt = message;
          break;
        }
      }
      seen.set(key, Math.floor(Number(message.ts)));
    }
    const since = nextSince({ since: state.since, nowSeconds, messages, truncated, stoppedAt });
    for (const [key, at] of seen) if (at < since - 60) seen.delete(key);
    return { ...state, since, seen, lastPolledAt: now, lastError: null };
  });

  const sweep = sweeping
    .withPermits(1)(
      Effect.gen(function* () {
        const { tasks: all } = yield* tasks.list();
        const now = yield* Clock.currentTimeMillis;
        const active = all.filter(isSlackTask);
        const activeIds = new Set(active.map((task) => task.id));
        // A paused or deleted task forgets its place, so turning it on again skips the pause.
        for (const id of states.keys()) if (!activeIds.has(id)) states.delete(id);
        for (const task of active) {
          const existing = states.get(task.id);
          const state: PollState =
            existing !== undefined && existing.createdAt === task.createdAt
              ? existing
              : {
                  createdAt: task.createdAt,
                  since: initialSince(task, Math.floor(now / 1_000), firstSweep),
                  lastPolledAt: 0,
                  seen: new Map(),
                  lastError: null,
                };
          if (now - state.lastPolledAt < task.schedule.slack.pollEveryMs) {
            states.set(task.id, state);
            continue;
          }
          states.set(
            task.id,
            yield* poll(task, state, now).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("slack trigger poll failed", { taskId: task.id, cause }).pipe(
                  Effect.as({ ...state, lastPolledAt: now }),
                ),
              ),
            ),
          );
        }
        firstSweep = false;
      }),
    )
    .pipe(Effect.catchCause((cause) => Effect.logWarning("slack trigger sweep failed", { cause })));

  const start: SlackTriggerPoller["Service"]["start"] = Effect.fn("SlackTriggerPoller.start")(
    function* () {
      yield* forkParked(sweep.pipe(Effect.repeat(Schedule.spaced(TICK)), Effect.asVoid));
    },
  );

  return SlackTriggerPoller.of({ start });
});

export const layer = Layer.effect(SlackTriggerPoller, make);
