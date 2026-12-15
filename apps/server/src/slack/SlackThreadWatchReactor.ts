/** Fork: polls watched Slack threads every two minutes and wakes their threads on new replies. */
import {
  CommandId,
  isProviderNativeSubagentThread,
  MessageId,
  ThreadId,
  type OrchestrationV2AppThread,
  type ThreadSlackThreadLink,
  type ThreadSlackThreadWatch,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as SlackReader from "./SlackReader.ts";
import { evaluateSlackWatch, type SlackWatchStep } from "./slackThreadWatch.ts";

const SWEEP_INTERVAL = "2 minutes";

export class SlackThreadWatchReactor extends Context.Service<
  SlackThreadWatchReactor,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/slack/SlackThreadWatchReactor") {}

const endsWatch = (thread: OrchestrationV2AppThread) =>
  thread.handoff?.state === "departed" ||
  thread.settledOverride === "settled" ||
  thread.settledAt !== null ||
  isProviderNativeSubagentThread(thread) ||
  thread.lineage.relationshipToParent === "subagent";

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const reader = yield* SlackReader.SlackReader;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const sweeping = yield* Semaphore.make(1);

  /** The orchestrator applies this only while the same watch is on, so an unwatch mid-read wins. */
  const record = Effect.fn("SlackThreadWatchReactor.record")(
    function* (
      threadId: ThreadId,
      link: ThreadSlackThreadLink,
      watch: ThreadSlackThreadWatch,
      step: SlackWatchStep,
    ) {
      const uuid = yield* random.uuidV4();
      yield* engine.dispatch({
        type: "thread.slack-thread-watch.sync",
        commandId: CommandId.make(`server:slack-watch:${threadId}:${uuid}`),
        threadId,
        channelId: link.channelId,
        threadTs: link.threadTs,
        startedAt: watch.startedAt,
        watch: step.watch,
        ...(step.wake === undefined
          ? {}
          : {
              wake: {
                messageId: MessageId.make(`message:slack-watch:${uuid}`),
                text: step.wake.text,
                notification: {
                  source: { kind: "monitor" as const },
                  outcome: step.wake.outcome,
                  summary: step.wake.summary,
                },
              },
            }),
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("slack thread watch sync was not applied", { threadId, cause }),
        ),
      ),
  );

  const follow = Effect.fn("SlackThreadWatchReactor.follow")(function* (
    thread: OrchestrationV2AppThread,
    link: ThreadSlackThreadLink,
    watch: ThreadSlackThreadWatch,
  ) {
    if (endsWatch(thread)) return yield* record(thread.id, link, watch, { watch: null });
    // A move in progress may still come back; the next sweep decides.
    if (thread.handoff?.state === "departing") return;
    const read = yield* reader
      .readThread({ channelId: link.channelId, threadTs: link.threadTs, oldest: watch.lastSeenTs })
      .pipe(
        Effect.catchTags({
          SlackReadError: (error) =>
            Effect.logWarning("slack thread watch read failed", {
              threadId: thread.id,
              failures: watch.failures + 1,
              detail: error.detail,
            }).pipe(Effect.as({ failure: error.detail })),
        }),
      );
    const step = evaluateSlackWatch({
      link: { url: link.url, channelName: link.channelName },
      watch,
      read,
    });
    if (step !== null) yield* record(thread.id, link, watch, step);
  });

  const sweep = sweeping
    .withPermits(1)(
      Effect.gen(function* () {
        // ponytail: no index on slackThreads; add one if watched threads grow past a few hundred.
        const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND archived_at IS NULL
          AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.slackThreads[0]') END) IS NOT NULL
      `;
        let watched = 0;
        for (const row of rows) {
          const thread = yield* projections.getThread(ThreadId.make(row.thread_id));
          for (const link of thread.slackThreads ?? []) {
            if (link.watch === undefined) continue;
            watched += 1;
            yield* follow(thread, link, link.watch).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("slack thread watch read failed", { threadId: thread.id, cause }),
              ),
            );
          }
        }
        if (watched === 0) yield* reader.close;
      }),
    )
    .pipe(
      Effect.catchCause((cause) => Effect.logWarning("slack thread watch sweep failed", { cause })),
    );

  const start: SlackThreadWatchReactor["Service"]["start"] = Effect.fn(
    "SlackThreadWatchReactor.start",
  )(function* () {
    yield* forkParked(sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)), Effect.asVoid));
  });

  return SlackThreadWatchReactor.of({ start });
});

export const layer = Layer.effect(SlackThreadWatchReactor, make);
