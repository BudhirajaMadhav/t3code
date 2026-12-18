/** Fork: MCP tools to link and watch Slack threads and conversations on a T3 thread. */
import {
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SlackReader from "../../../slack/SlackReader.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  Orchestrator.OrchestratorV2,
  SlackReader.SlackReader,
];

export class SlackThreadUrlError extends Schema.TaggedError<SlackThreadUrlError>()(
  "SlackThreadUrlError",
  { url: Schema.String },
) {
  override get message(): string {
    return `${this.url} is not a Slack message link. Pass the message's permalink (Copy link in Slack).`;
  }
}

export class SlackThreadToolFailedError extends Schema.TaggedError<SlackThreadToolFailedError>()(
  "SlackThreadToolFailedError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export const SlackThreadToolError = Schema.Union([
  OrchestratorMcpFailure,
  McpCapabilityUnavailableError,
  SlackThreadUrlError,
  SlackThreadToolFailedError,
]);

const SlackThreadInput = Schema.Struct({
  url: TrimmedNonEmptyString.annotate({ description: "The Slack message's permalink." }),
  threadId: Schema.optional(ThreadId.annotate({ description: "Thread. Default: this thread." })),
});

const SlackConversationInput = Schema.Struct({
  conversation: TrimmedNonEmptyString.annotate({
    description:
      "A channel or DM: its link, a message link in it, or its id (C…, G…, D…, or U… for a DM).",
  }),
  threadId: Schema.optional(ThreadId.annotate({ description: "Thread. Default: this thread." })),
});

const SlackThreadIdentity = { channelId: Schema.String, threadTs: Schema.NullOr(Schema.String) };

export const LinkSlackThreadResult = Schema.Struct({
  ...SlackThreadIdentity,
  url: Schema.String,
  title: Schema.NullOr(Schema.String),
  channelName: Schema.NullOr(Schema.String),
  alreadyLinked: Schema.Boolean,
});

export const UnlinkSlackThreadResult = Schema.Struct({
  ...SlackThreadIdentity,
  wasLinked: Schema.Boolean,
});

export const WatchSlackThreadResult = Schema.Struct({
  ...SlackThreadIdentity,
  watching: Schema.Boolean,
  wasWatching: Schema.Boolean,
  next: Schema.optional(Schema.String),
});

const LinkSlackThreadTool = Tool.make("link_slack_thread", {
  description:
    "Link a Slack thread to this thread. T3 shows it with the thread. Pass the message's permalink; a reply's link resolves to its thread.",
  parameters: SlackThreadInput,
  success: LinkSlackThreadResult,
  failure: SlackThreadToolError,
  dependencies,
})
  .annotate(Tool.Title, "Link Slack thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const UnlinkSlackThreadTool = Tool.make("unlink_slack_thread", {
  description: "Remove a Slack thread link. Also stops watching it.",
  parameters: SlackThreadInput,
  success: UnlinkSlackThreadResult,
  failure: SlackThreadToolError,
  dependencies,
})
  .annotate(Tool.Title, "Unlink Slack thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const WatchSlackThreadTool = Tool.make("watch_slack_thread", {
  description:
    "Watch a Slack thread for this thread, linking it if needed. T3 wakes you with new replies; your own replies don't wake you. After this call, end your turn. The watch stays on: do not call this again on a wake.",
  parameters: SlackThreadInput,
  success: WatchSlackThreadResult,
  failure: SlackThreadToolError,
  dependencies,
})
  .annotate(Tool.Title, "Watch Slack thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const UnwatchSlackThreadTool = Tool.make("unwatch_slack_thread", {
  description: "Stop watching a Slack thread for this thread. It stays linked.",
  parameters: SlackThreadInput,
  success: WatchSlackThreadResult,
  failure: SlackThreadToolError,
  dependencies,
})
  .annotate(Tool.Title, "Stop watching Slack thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const WatchSlackConversationTool = Tool.make("watch_slack_conversation", {
  description:
    "Watch a whole Slack channel or DM for this thread: T3 wakes you with each new top-level message, not thread replies (use watch_slack_thread for those). Your own messages don't wake you. After this call, end your turn. The watch stays on until unwatch_slack_conversation.",
  parameters: Schema.Struct({
    ...SlackConversationInput.fields,
    fromUserIds: Schema.optional(
      Schema.Array(TrimmedNonEmptyString).annotate({
        description: "Wake only on these Slack users' messages (U… ids). Default: anyone's.",
      }),
    ),
  }),
  success: WatchSlackThreadResult,
  failure: SlackThreadToolError,
  dependencies,
})
  .annotate(Tool.Title, "Watch Slack conversation")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const UnwatchSlackConversationTool = Tool.make("unwatch_slack_conversation", {
  description: "Stop watching a Slack channel or DM for this thread. It stays linked.",
  parameters: SlackConversationInput,
  success: WatchSlackThreadResult,
  failure: SlackThreadToolError,
  dependencies,
})
  .annotate(Tool.Title, "Stop watching Slack conversation")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

export const SlackThreadsToolkit = Toolkit.make(
  LinkSlackThreadTool,
  UnlinkSlackThreadTool,
  WatchSlackThreadTool,
  UnwatchSlackThreadTool,
  WatchSlackConversationTool,
  UnwatchSlackConversationTool,
);
