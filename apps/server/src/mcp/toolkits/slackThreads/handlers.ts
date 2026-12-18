import {
  CommandId,
  threadSlackThreadKeysEqual,
  type OrchestrationV2Command,
  type ThreadSlackThreadKey,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as SlackReader from "../../../slack/SlackReader.ts";
import {
  parseSlackConversationTarget,
  parseSlackThreadUrl,
  slackConversationUrl,
} from "../../../slack/slackThreadWatch.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SlackThreadToolFailedError, SlackThreadUrlError, SlackThreadsToolkit } from "./tools.ts";

const WATCH_NEXT = "End your turn. T3 Code wakes you when someone replies in the Slack thread.";
const WATCH_CONVERSATION_NEXT =
  "End your turn. T3 Code wakes you on each new message in the Slack conversation.";
const failed = (detail: string) => new SlackThreadToolFailedError({ detail });

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const reader = yield* SlackReader.SlackReader;
  const random = yield* SecureRandom.SecureRandom;

  const resolveKey = Effect.fn("SlackThreadsToolkit.resolveKey")(function* (
    input: { readonly threadId?: ThreadId | undefined },
    key: ThreadSlackThreadKey,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    const threadId = input.threadId ?? scope.thread?.threadId;
    if (threadId === undefined) {
      return yield* failed("Pass threadId: this MCP client is not running inside a T3 thread.");
    }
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

  const resolve = Effect.fn("SlackThreadsToolkit.resolve")(function* (input: {
    readonly url: string;
    readonly threadId?: ThreadId | undefined;
  }) {
    const key = parseSlackThreadUrl(input.url);
    if (key === null) return yield* new SlackThreadUrlError({ url: input.url });
    return { ...(yield* resolveKey(input, key)), key };
  });

  const resolveConversation = Effect.fn("SlackThreadsToolkit.resolveConversation")(
    function* (input: { readonly conversation: string; readonly threadId?: ThreadId | undefined }) {
      const target = parseSlackConversationTarget(input.conversation);
      if (target === null) return yield* new SlackThreadUrlError({ url: input.conversation });
      const resolved = yield* resolveKey(input, { channelId: target.channelId, threadTs: null });
      return { ...resolved, url: target.url };
    },
  );

  const refuseSubagent = (scope: McpInvocationContext.McpInvocationScope) =>
    scope.thread?.subagent === true
      ? Effect.fail(
          failed(
            "This thread is a subagent, so it cannot watch Slack. Report back to your parent instead.",
          ),
        )
      : Effect.void;

  // Without your Slack id, other people's Claude-sent messages could not be told from yours.
  const readSelfUserId = Effect.gen(function* () {
    const selfUserId = yield* reader.readSelfUserId.pipe(
      Effect.mapError((error) => failed(`Could not read your Slack profile: ${error.detail}`)),
    );
    if (selfUserId === null) {
      return yield* failed(
        "Could not read your Slack user id from your Slack profile. Call the watch tool again.",
      );
    }
    return selfUserId;
  });

  const readConversationNow = (channelId: string, oldest: string) =>
    reader
      .readConversation({ channelId, oldest })
      .pipe(
        Effect.mapError((error) =>
          failed(`Could not read the Slack conversation: ${error.detail}`),
        ),
      );

  // Messages before now are old news, even past the first page of a long read.
  const nowTs = Effect.map(
    DateTime.now,
    (now) => `${Math.floor(DateTime.toEpochMillis(now) / 1000)}.999999`,
  );
  // To the millisecond, so a message later in the same second still wakes.
  const exactNowTs = Effect.map(DateTime.now, (now) => {
    const millis = DateTime.toEpochMillis(now);
    return `${Math.floor(millis / 1000)}.${String((millis % 1000) * 1000).padStart(6, "0")}`;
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
        yield* refuseSubagent(scope);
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
        const selfUserId = yield* readSelfUserId;
        const now = yield* nowTs;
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
            lastSeenTs: newestTs !== undefined && newestTs > now ? newestTs : now,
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
    watch_slack_conversation: writesThread((input) =>
      Effect.gen(function* () {
        const given = yield* resolveConversation(input);
        yield* refuseSubagent(given.scope);
        const now = yield* exactNowTs;
        // The first read proves T3 Code can read it, and names a DM's own id for a user id.
        const read = yield* readConversationNow(given.key.channelId, now);
        const channelId = read.channelId ?? given.key.channelId;
        const { threadId, existing } =
          channelId === given.key.channelId
            ? given
            : yield* resolveKey(input, { channelId, threadTs: null });
        const identity = { channelId, threadTs: null };
        if (existing?.watch !== undefined) {
          return { ...identity, watching: true, wasWatching: true, next: WATCH_CONVERSATION_NEXT };
        }
        const selfUserId = yield* readSelfUserId;
        if (existing === undefined) {
          yield* dispatch({
            commandId: yield* newCommandId,
            type: "thread.slack-thread.link",
            threadId,
            ...identity,
            url: channelId === given.key.channelId ? given.url : slackConversationUrl(channelId),
            title: null,
            channelName: read.channelName,
          });
        }
        const fromUserIds = input.fromUserIds?.length ? input.fromUserIds : undefined;
        yield* dispatch({
          commandId: yield* newCommandId,
          type: "thread.slack-thread.watch",
          threadId,
          ...identity,
          watching: true,
          baseline: {
            lastSeenTs: read.replies.at(-1)?.ts ?? now,
            selfUserId,
            ...(fromUserIds === undefined ? {} : { fromUserIds }),
          },
        });
        return { ...identity, watching: true, wasWatching: false, next: WATCH_CONVERSATION_NEXT };
      }),
    ),
    unwatch_slack_conversation: writesThread((input) =>
      Effect.gen(function* () {
        let resolved = yield* resolveConversation(input);
        // A watch started from a user id is kept under the DM's own id.
        if (resolved.existing === undefined && resolved.key.channelId.startsWith("U")) {
          const read = yield* readConversationNow(resolved.key.channelId, yield* exactNowTs);
          if (read.channelId !== null) {
            resolved = {
              ...resolved,
              ...(yield* resolveKey(input, { channelId: read.channelId, threadTs: null })),
            };
          }
        }
        const { threadId, key, existing } = resolved;
        const identity = { channelId: key.channelId, threadTs: null };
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
