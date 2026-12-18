import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * A Slack thread is its channel and the timestamp of its root message. A null `threadTs` is the
 * whole conversation (a channel or DM): its top-level messages, not one thread's replies.
 */
export const ThreadSlackThreadKey = Schema.Struct({
  channelId: TrimmedNonEmptyString,
  threadTs: Schema.NullOr(TrimmedNonEmptyString),
});
export type ThreadSlackThreadKey = typeof ThreadSlackThreadKey.Type;

export const ThreadSlackThreadWatch = Schema.Struct({
  /** Poll results apply only while this watch is on, so an unwatch during a read wins. */
  startedAt: IsoDateTime,
  /** Newest message already reported, or present when the watch started. */
  lastSeenTs: TrimmedNonEmptyString,
  /** The Slack user the reader posts as; their Claude-sent replies are the agent's own. */
  selfUserId: Schema.NullOr(TrimmedNonEmptyString),
  /** Only these Slack users' messages wake; absent wakes on everyone's. */
  fromUserIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  wakes: NonNegativeInt,
  /** Consecutive failed reads. */
  failures: NonNegativeInt,
});
export type ThreadSlackThreadWatch = typeof ThreadSlackThreadWatch.Type;

export const ThreadSlackThreadLink = Schema.Struct({
  ...ThreadSlackThreadKey.fields,
  url: TrimmedNonEmptyString,
  title: Schema.NullOr(TrimmedNonEmptyString),
  channelName: Schema.NullOr(TrimmedNonEmptyString),
  linkedAt: IsoDateTime,
  watch: Schema.optional(ThreadSlackThreadWatch),
});
export type ThreadSlackThreadLink = typeof ThreadSlackThreadLink.Type;

export const withoutSlackThreadWatch = (link: ThreadSlackThreadLink): ThreadSlackThreadLink => {
  const { watch: _, ...unwatched } = link;
  return unwatched;
};

export const threadSlackThreadKeysEqual = (a: ThreadSlackThreadKey, b: ThreadSlackThreadKey) =>
  a.channelId === b.channelId && a.threadTs === b.threadTs;
