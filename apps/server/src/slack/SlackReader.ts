/**
 * Fork: one prompt-less Claude CLI the server owns, used only to call the claude.ai Slack
 * connector's read tools with `mcp_call`. No prompt is ever sent, so it spends no tokens.
 */
import { query as claudeQuery, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSettings, defaultInstanceIdForDriver, ProviderDriverKind } from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as LaunchedChild from "../process/launchedChild.ts";
import { buildClaudeCapabilitiesProbeQueryOptions } from "../provider/ClaudeProvider.ts";
import { resolveClaudeSdkExecutablePath } from "../provider/Drivers/ClaudeExecutable.ts";
import { makeClaudeEnvironment } from "../provider/Drivers/ClaudeHome.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  mcpToolCursor,
  mcpToolText,
  parseSlackConversationRead,
  parseSlackSearchResults,
  parseSlackThreadRead,
  type SlackReply,
  type SlackSearchMessage,
  parseSlackUserId,
  type SlackThreadRead,
} from "./slackThreadWatch.ts";

const SLACK_SERVER = "claude.ai Slack";
const SLACK_TOOL_PREFIX = "mcp__claude_ai_Slack__";
const CONNECT_ATTEMPTS = 40;
const CONNECT_POLL_MS = 500;
// ponytail: past 500 new messages in one poll the oldest are skipped (the wake says so); keep a
// gap cursor if a watched conversation ever moves that fast.
const CONVERSATION_PAGE_LIMIT = 5;
// Search pages hold 20 results; the rest wait for the next poll, which starts after the last one read.
const SEARCH_PAGE_LIMIT = 5;
const IDLE_CLOSE_MS = 5 * 60_000;

/** A Slack ts moved by whole microseconds, such as "1797941668.020059" to "...020058". */
const shiftTs = (ts: string, micros: bigint) => {
  const [seconds = "0", fraction = "0"] = ts.split(".");
  const total = BigInt(seconds) * 1_000_000n + BigInt(fraction.padEnd(6, "0").slice(0, 6)) + micros;
  return `${total / 1_000_000n}.${String(total % 1_000_000n).padStart(6, "0")}`;
};

export class SlackReadError extends Schema.TaggedError<SlackReadError>()("SlackReadError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export class SlackReader extends Context.Service<
  SlackReader,
  {
    readonly readThread: (input: {
      readonly channelId: string;
      readonly threadTs: string;
      readonly oldest?: string | undefined;
    }) => Effect.Effect<SlackThreadRead, SlackReadError>;
    /** Top-level messages after `oldest`, oldest first. `channelId` is the conversation's own id. */
    readonly readConversation: (input: {
      readonly channelId: string;
      readonly oldest?: string | undefined;
    }) => Effect.Effect<SlackThreadRead & { readonly channelId: string | null }, SlackReadError>;
    /** The Slack user the connector acts as; null when the profile has no id. */
    readonly readSelfUserId: Effect.Effect<string | null, SlackReadError>;
    /** Messages matching `query` from `after` (Unix seconds, inclusive) on, oldest first. */
    readonly search: (input: {
      readonly query: string;
      readonly after: number;
    }) => Effect.Effect<
      { readonly messages: ReadonlyArray<SlackSearchMessage>; readonly truncated: boolean },
      SlackReadError
    >;
    /** One message as a channel or thread read shows it, with the "Sent using" footer search drops. */
    readonly readMessage: (input: {
      readonly channelId: string;
      readonly ts: string;
      readonly threadTs: string | null;
    }) => Effect.Effect<SlackReply | null, SlackReadError>;
    readonly addReaction: (input: {
      readonly channelId: string;
      readonly ts: string;
      readonly emoji: string;
    }) => Effect.Effect<void, SlackReadError>;
    /** Stops the CLI; the next read starts a new one. */
    readonly close: Effect.Effect<void>;
    /** Stops the CLI only when no call used it for a few minutes, so other pollers keep it warm. */
    readonly closeIfIdle: Effect.Effect<void>;
  }
>()("t3/slack/SlackReader") {}

type ClaudeQuery = ReturnType<typeof claudeQuery>;
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const failure = (detail: string) => new SlackReadError({ detail });
const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** The SDK's `request` sends a control request; the adapter uses it the same way for `mcp_call`. */
async function mcpCall(query: ClaudeQuery, tool: string, args: Record<string, unknown>) {
  const send: unknown = Reflect.get(query, "request");
  if (typeof send !== "function") throw new Error("This Claude Agent SDK cannot send mcp_call.");
  const reply: unknown = await Reflect.apply(send, query, [
    { subtype: "mcp_call", tool, arguments: args, result_not_for_model: true },
  ]);
  return Predicate.isObject(reply) ? reply.response : undefined;
}

const waitForSlackConnector = Effect.fn("SlackReader.waitForSlackConnector")(function* (
  query: ClaudeQuery,
) {
  for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt++) {
    const statuses = yield* Effect.tryPromise({
      try: () => query.mcpServerStatus(),
      catch: (cause) => failure(describe(cause)),
    });
    const status = statuses.find((server) => server.name === SLACK_SERVER);
    if (status?.status === "connected") return;
    if (status?.status === "needs-auth" || status?.status === "failed") {
      return yield* failure(`The ${SLACK_SERVER} connector is ${status.status} in Claude Code.`);
    }
    yield* Effect.sleep(`${CONNECT_POLL_MS} millis`);
  }
  return yield* failure(`The ${SLACK_SERVER} connector did not connect in Claude Code.`);
});

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);
  let live: { readonly query: ClaudeQuery; readonly abort: AbortController } | undefined;
  let lastCallAt = 0;

  const abortLive = Effect.sync(() => {
    live?.abort.abort();
    live = undefined;
  });
  // Under the lock, so a sweep's close cannot abort a CLI that a tool call is starting or using.
  const close = lock.withPermits(1)(abortLive);
  const closeIfIdle = lock.withPermits(1)(
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      now - lastCallAt < IDLE_CLOSE_MS ? Effect.void : abortLive,
    ),
  );

  // ponytail: always the default Claude instance; pick the thread's instance if several logins matter.
  const launch = Effect.gen(function* () {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => failure(`Server settings unreadable: ${describe(cause)}`)),
    );
    const instance =
      deriveProviderInstanceConfigMap(settings)[
        defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent"))
      ];
    const claudeSettings = Option.getOrUndefined(decodeClaudeSettings(instance?.config ?? {}));
    if (claudeSettings === undefined) return yield* failure("Claude settings are unreadable.");
    const environment = yield* makeClaudeEnvironment(
      claudeSettings,
      yield* mergeProviderInstanceEnvironment(instance?.environment),
    );
    const executablePath = yield* resolveClaudeSdkExecutablePath(
      claudeSettings.binaryPath,
      environment,
    );
    // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- the SDK takes an AbortController, and close aborts it.
    const abort = new AbortController();
    const probe = buildClaudeCapabilitiesProbeQueryOptions({
      executablePath,
      abortController: abort,
      environment,
      cwd: stateDir,
      // Leaves out strict MCP mode, which also drops the claude.ai connectors.
      managedMcpConfig: true,
      spawnVia:
        platform === "win32"
          ? "launcher-thread"
          : platform === "linux"
            ? LaunchedChild.makeLaunch(spawner)
            : undefined,
    });
    const { ENABLE_CLAUDEAI_MCP_SERVERS: _, ...env } = probe.env ?? {};
    const query = claudeQuery({
      // oxlint-disable-next-line require-yield -- never yields, so no prompt reaches the API
      prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
        await new Promise<void>((resolve) =>
          abort.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      })(),
      // No user settings, plugins or hooks: only the claude.ai connectors are needed.
      options: { ...probe, settingSources: [], env },
    });
    const opened = { query, abort };
    live = opened;
    yield* waitForSlackConnector(query);
    return opened;
  }).pipe(Effect.provideService(Path.Path, path));

  const call = (tool: string, args: Record<string, unknown>) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const opened = live ?? (yield* launch);
        lastCallAt = yield* Clock.currentTimeMillis;
        const result = yield* Effect.tryPromise({
          try: () => mcpCall(opened.query, `${SLACK_TOOL_PREFIX}${tool}`, args),
          catch: (cause) => failure(describe(cause)),
        });
        const text = mcpToolText(result);
        if (text === null) return yield* failure(`${tool} returned no text.`);
        if (Predicate.isObject(result) && result.isError === true) return yield* failure(text);
        return { text, cursor: mcpToolCursor(result) };
      }).pipe(
        // One deadline for starting the CLI and the call, so a CLI that never answers frees the lock.
        Effect.timeoutOrElse({
          duration: "60 seconds",
          orElse: () => Effect.fail(failure(`${tool} timed out.`)),
        }),
        Effect.tapError(() => abortLive),
      ),
    );

  yield* Effect.addFinalizer(() => abortLive);

  return SlackReader.of({
    readThread: Effect.fn("SlackReader.readThread")(function* (input) {
      const { text } = yield* call("slack_read_thread", {
        channel_id: input.channelId,
        message_ts: input.threadTs,
        ...(input.oldest === undefined ? {} : { oldest: input.oldest }),
        limit: 100,
        response_format: "detailed",
      });
      const read = parseSlackThreadRead(text);
      return (
        read ?? (yield* failure(`Unreadable reply from slack_read_thread: ${text.slice(0, 200)}`))
      );
    }),
    readConversation: Effect.fn("SlackReader.readConversation")(function* (input) {
      // The connector pages newest first, so every page is read before any message counts as seen.
      const pages: Array<SlackThreadRead & { readonly channelId: string | null }> = [];
      let cursor: string | null = null;
      do {
        const page: { readonly text: string; readonly cursor: string | null } = yield* call(
          "slack_read_channel",
          {
            channel_id: input.channelId,
            ...(input.oldest === undefined ? {} : { oldest: input.oldest }),
            ...(cursor === null ? {} : { cursor }),
            limit: 100,
            response_format: "detailed",
          },
        );
        const read = parseSlackConversationRead(page.text);
        if (read === null) {
          return yield* failure(
            `Unreadable reply from slack_read_channel: ${page.text.slice(0, 200)}`,
          );
        }
        pages.push(read);
        cursor = page.cursor;
      } while (cursor !== null && pages.length < CONVERSATION_PAGE_LIMIT);
      const [first] = pages;
      return {
        channelId: first?.channelId ?? null,
        channelName: first?.channelName ?? null,
        title: null,
        replies: pages.toReversed().flatMap((page) => page.replies),
        truncated: cursor !== null,
      };
    }),
    readSelfUserId: call("slack_read_user_profile", { response_format: "detailed" }).pipe(
      Effect.map(({ text }) => parseSlackUserId(text)),
    ),
    search: Effect.fn("SlackReader.search")(function* (input) {
      const messages: Array<SlackSearchMessage> = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: { readonly text: string; readonly cursor: string | null } = yield* call(
          "slack_search_public_and_private",
          {
            filters: input.query,
            after: String(input.after),
            sort: "timestamp",
            sort_dir: "asc",
            content_types: "messages",
            include_context: false,
            limit: 20,
            response_format: "detailed",
            natural_language_query: "",
            ...(cursor === null ? {} : { cursor }),
          },
        );
        const read = parseSlackSearchResults(page.text);
        if (read === null) {
          return yield* failure(
            `Unreadable reply from slack_search_public_and_private: ${page.text.slice(0, 200)}`,
          );
        }
        messages.push(...read);
        cursor = page.cursor;
        pages += 1;
      } while (cursor !== null && pages < SEARCH_PAGE_LIMIT);
      return { messages, truncated: cursor !== null };
    }),
    readMessage: Effect.fn("SlackReader.readMessage")(function* (input) {
      // Slack's bounds are exclusive, so read from one microsecond either side of the message.
      const before = shiftTs(input.ts, -1n);
      const { text } =
        input.threadTs === null
          ? yield* call("slack_read_channel", {
              channel_id: input.channelId,
              oldest: before,
              latest: shiftTs(input.ts, 1n),
              limit: 1,
              response_format: "detailed",
            })
          : yield* call("slack_read_thread", {
              channel_id: input.channelId,
              message_ts: input.threadTs,
              oldest: before,
              limit: 1,
              response_format: "detailed",
            });
      const read =
        input.threadTs === null ? parseSlackConversationRead(text) : parseSlackThreadRead(text);
      if (read === null) return yield* failure(`Unreadable message read: ${text.slice(0, 200)}`);
      return read.replies.find((reply) => reply.ts === input.ts) ?? null;
    }),
    addReaction: Effect.fn("SlackReader.addReaction")(function* (input) {
      yield* call("slack_add_reaction", {
        channel_id: input.channelId,
        message_ts: input.ts,
        emoji: input.emoji,
      });
    }),
    close,
    closeIfIdle,
  });
});

export const layer = Layer.effect(SlackReader, make);
