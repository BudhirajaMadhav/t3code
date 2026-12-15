import {
  CommandId,
  threadSlackThreadKeysEqual,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as SlackReader from "../../../slack/SlackReader.ts";
import { parseSlackThreadUrl } from "../../../slack/slackThreadWatch.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SlackThreadToolFailedError, SlackThreadUrlError, SlackThreadsToolkit } from "./tools.ts";

const WATCH_NEXT = "End your turn. T3 Code wakes you when someone replies in the Slack thread.";
const failed = (detail: string) => new SlackThreadToolFailedError({ detail });

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const reader = yield* SlackReader.SlackReader;
  const random = yield* SecureRandom.SecureRandom;

  const resolve = Effect.fn("SlackThreadsToolkit.resolve")(function* (input: {
    readonly url: string;
    readonly threadId?: ThreadId | undefined;
  }) {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    const threadId = input.threadId ?? scope.thread?.threadId;
    if (threadId === undefined) {
      return yield* failed("Pass threadId: this MCP client is not running inside a T3 thread.");
    }
    const key = parseSlackThreadUrl(input.url);
    if (key === null) return yield* new SlackThreadUrlError({ url: input.url });
    const thread = yield* engine
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => failed(cause.message)));
    if (thread === null || thread.deletedAt !== null) {
      return yield* failed(`Thread ${threadId} was not found.`);
    }
    const existing = (thread.slackThreads ?? []).find((link) =>
      threadSlackThreadKeysEqual(link, key),
    );
    return { scope, threadId, key, existing };
  });

  const newCommandId = Effect.map(random.uuidV4(), (uuid) =>
    CommandId.make(`server:mcp-slack:${uuid}`),
  );
  const dispatch = (command: OrchestrationV2Command) =>
    engine.dispatch(command).pipe(
      Effect.mapError((cause) => failed(cause.message)),
      Effect.asVoid,
    );

  const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
    handle: (params: P) => Effect.Effect<A, E, R>,
  ) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

  return {
    link_slack_thread: writesThread((input) =>
      Effect.gen(function* () {
        const { threadId, key, existing } = yield* resolve(input);
        if (existing !== undefined && existing.title !== null) {
          return {
            channelId: key.channelId,
            threadTs: key.threadTs,
            url: existing.url,
            title: existing.title,
            channelName: existing.channelName,
            alreadyLinked: true,
          };
        }
        // The read only names the row; a thread it cannot read still links.
        const read = Option.getOrUndefined(yield* reader.readThread(key).pipe(Effect.option));
        const title = existing?.title ?? read?.title ?? null;
        const channelName = existing?.channelName ?? read?.channelName ?? null;
        yield* dispatch({
          commandId: yield* newCommandId,
          type: "thread.slack-thread.link",
          threadId,
          channelId: key.channelId,
          threadTs: key.threadTs,
          url: existing?.url ?? key.url,
          title,
          channelName,
        });
        return {
          channelId: key.channelId,
          threadTs: key.threadTs,
          url: existing?.url ?? key.url,
          title,
          channelName,
          alreadyLinked: existing !== undefined,
        };
      }),
    ),
    unlink_slack_thread: writesThread((input) =>
      Effect.gen(function* () {
        const { threadId, key, existing } = yield* resolve(input);
        if (existing !== undefined) {
          yield* dispatch({
            commandId: yield* newCommandId,
            type: "thread.slack-thread.unlink",
            threadId,
            channelId: key.channelId,
            threadTs: key.threadTs,
          });
        }
        return {
          channelId: key.channelId,
          threadTs: key.threadTs,
          wasLinked: existing !== undefined,
        };
      }),
    ),
    watch_slack_thread: writesThread((input) =>
      Effect.gen(function* () {
        const { scope, threadId, key, existing } = yield* resolve(input);
        if (scope.thread?.subagent === true) {
          return yield* failed(
            "This thread is a subagent, so it cannot watch Slack threads. Report back to your parent instead.",
          );
        }
        const identity = { channelId: key.channelId, threadTs: key.threadTs };
        if (existing?.watch !== undefined) {
          return { ...identity, watching: true, wasWatching: true, next: WATCH_NEXT };
        }
        // The first read proves T3 Code can read the thread before the agent ends its turn.
        const read = yield* reader
          .readThread(key)
          .pipe(
            Effect.mapError((error) => failed(`Could not read the Slack thread: ${error.detail}`)),
          );
        // Without your Slack id, other people's Claude-sent replies could not be told from yours.
        const selfUserId = yield* reader.readSelfUserId.pipe(
          Effect.mapError((error) => failed(`Could not read your Slack profile: ${error.detail}`)),
        );
        if (selfUserId === null) {
          return yield* failed(
            "Could not read your Slack user id from your Slack profile. Call watch_slack_thread again.",
          );
        }
        // Replies before now are old news, even past the first page of a long thread.
        const nowTs = `${Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1000)}.999999`;
        const newestTs = read.replies.at(-1)?.ts;
        if (existing === undefined) {
          yield* dispatch({
            commandId: yield* newCommandId,
            type: "thread.slack-thread.link",
            threadId,
            ...identity,
            url: key.url,
            title: read.title,
            channelName: read.channelName,
          });
        }
        yield* dispatch({
          commandId: yield* newCommandId,
          type: "thread.slack-thread.watch",
          threadId,
          ...identity,
          watching: true,
          baseline: {
            lastSeenTs: newestTs !== undefined && newestTs > nowTs ? newestTs : nowTs,
            selfUserId,
          },
        });
        return { ...identity, watching: true, wasWatching: false, next: WATCH_NEXT };
      }),
    ),
    unwatch_slack_thread: writesThread((input) =>
      Effect.gen(function* () {
        const { threadId, key, existing } = yield* resolve(input);
        const identity = { channelId: key.channelId, threadTs: key.threadTs };
        if (existing?.watch === undefined) {
          return { ...identity, watching: false, wasWatching: false };
        }
        yield* dispatch({
          type: "thread.slack-thread.watch",
          commandId: yield* newCommandId,
          threadId,
          ...identity,
          watching: false,
        });
        return { ...identity, watching: false, wasWatching: true };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof SlackThreadsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(SlackThreadsToolkit, make);
