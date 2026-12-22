/**
 * Fork: pure logic for watched Slack threads and conversations. The claude.ai Slack connector
 * answers in text, so this parses its `response_format: "detailed"` reads and decides what a poll
 * records.
 */
import type { ThreadSlackThreadWatch } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

const SLACK_WATCH_WAKE_LIMIT = 10;
const SLACK_WATCH_FAILURE_LIMIT = 5;
export const SLACK_WAKE_TEXT_LIMIT = 4_000;
const TITLE_LIMIT = 120;
const CLAUDE_SENT_MARKER = /\*Sent using\* <@[A-Z0-9]+\|Claude>/;

export interface SlackReply {
  readonly ts: string;
  readonly authorId: string | null;
  readonly author: string;
  readonly time: string;
  readonly text: string;
  readonly sentByClaude: boolean;
}

export interface SlackThreadRead {
  readonly channelName: string | null;
  readonly title: string | null;
  /** Oldest first. A conversation read lists its top-level messages here. */
  readonly replies: ReadonlyArray<SlackReply>;
  /** The read stopped before the oldest new message, so the wake says some are not shown. */
  readonly truncated?: boolean;
}

export type SlackWatchStep = {
  readonly watch: ThreadSlackThreadWatch | null;
  readonly wake?: {
    readonly text: string;
    readonly summary: string;
    readonly outcome: "updated" | "failed";
  };
};

/** A permalink to the thread's root or to one of its replies; null for anything else. */
export function parseSlackThreadUrl(
  url: string,
): { readonly channelId: string; readonly threadTs: string; readonly url: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!parsed.hostname.endsWith(".slack.com") || parsed.hostname === "app.slack.com") return null;
  const match = /^\/archives\/([CGD][A-Z0-9]+)\/p(\d{7,})\/?$/.exec(parsed.pathname);
  if (match === null) return null;
  const [, channelId, digits] = match as unknown as [string, string, string];
  const threadTs = parsed.searchParams.get("thread_ts");
  return {
    channelId,
    threadTs:
      threadTs !== null && /^\d+\.\d+$/.test(threadTs)
        ? threadTs
        : `${digits.slice(0, -6)}.${digits.slice(-6)}`,
    url,
  };
}

/**
 * A channel or DM: any of its links (a message permalink counts as its conversation), or a bare
 * channel id. A user id stands for the DM with that user until the first read names its id.
 */
export function parseSlackConversationTarget(
  target: string,
): { readonly channelId: string; readonly url: string } | null {
  const bare = /^[CGDUW][A-Z0-9]{6,}$/.test(target) ? target : null;
  if (bare !== null) return { channelId: bare, url: slackConversationUrl(bare) };
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return null;
  }
  if (!parsed.hostname.endsWith(".slack.com")) return null;
  const match = /^\/(?:archives|client\/[TE][A-Z0-9]+)\/([CGD][A-Z0-9]+)(?:\/|$)/.exec(
    parsed.pathname,
  );
  return match?.[1] === undefined ? null : { channelId: match[1], url: target };
}

export const slackConversationUrl = (channelId: string) =>
  `https://slack.com/app_redirect?channel=${channelId}`;

const tsParts = (ts: string) => ts.split(".").map((part) => Number(part));
const tsAfter = (a: string, b: string) => {
  const [aSeconds = 0, aMicros = 0] = tsParts(a);
  const [bSeconds = 0, bMicros = 0] = tsParts(b);
  return aSeconds !== bSeconds ? aSeconds > bSeconds : aMicros > bMicros;
};

const cleanSlackMarkup = (line: string) =>
  line
    .replace(/<([@#!]?)[^|>]*\|([^>]+)>/g, (_, sigil: string, label: string) =>
      sigil === "@" ? `@${label}` : label,
    )
    .replace(/<([^>]+)>/g, "$1")
    .trim();

const quotedLines = (block: string) =>
  block
    .split("\n")
    .filter((line) => line.startsWith("> "))
    .map((line) => line.slice(2));

export function parseSlackThreadRead(text: string): SlackThreadRead | null {
  const parentAt = text.indexOf("=== THREAD PARENT MESSAGE ===");
  if (parentAt === -1) return null;
  const repliesAt = text.indexOf("=== THREAD REPLIES", parentAt);
  const parent = text.slice(parentAt, repliesAt === -1 ? undefined : repliesAt);
  const firstLine = quotedLines(parent)[0];
  const title = firstLine === undefined ? "" : cleanSlackMarkup(firstLine).slice(0, TITLE_LIMIT);
  const replies =
    repliesAt === -1
      ? []
      : text
          .slice(repliesAt)
          .split(/^--- Reply \d+ of \d+ ---$/m)
          .slice(1)
          .flatMap((block): Array<SlackReply> => {
            const ts = /^Message TS: (\d+\.\d+)$/m.exec(block)?.[1];
            if (ts === undefined) return [];
            const from = /^From: (.+)$/m.exec(block)?.[1] ?? "Someone";
            const lines = quotedLines(block);
            return [
              {
                ts,
                authorId: /\(([UBW][A-Z0-9]+)\)\s*$/.exec(from)?.[1] ?? null,
                author: from.replace(/\s*<[^>]*>/, "").replace(/\s*\([UBW][A-Z0-9]+\)\s*$/, ""),
                time: /^Time: (.+)$/m.exec(block)?.[1] ?? "",
                text: lines
                  .filter(
                    (line) => !CLAUDE_SENT_MARKER.test(line) && !line.startsWith("Reactions: "),
                  )
                  .join("\n")
                  .trim(),
                sentByClaude: lines.some((line) => CLAUDE_SENT_MARKER.test(line)),
              },
            ];
          });
  return {
    channelName: /^Channel: #(\S+) \(/m.exec(text)?.[1] ?? null,
    title: title.length === 0 ? null : title,
    replies,
  };
}

const CONVERSATION_MESSAGE_HEADER = /^=== Message from (.+) at (.+?) ===[ \t]*$/m;

/** A `slack_read_channel` page: top-level messages, which the connector lists newest first. */
export function parseSlackConversationRead(
  text: string,
): (SlackThreadRead & { readonly channelId: string | null }) | null {
  const channel = /^Channel: (?:#(\S+)|DM|.*?) \(([CGD][A-Z0-9]+)\)/m.exec(text);
  if (channel === null) return null;
  const parts = text.split(new RegExp(CONVERSATION_MESSAGE_HEADER.source, "m"));
  const replies: Array<SlackReply> = [];
  // split() with two groups yields [preamble, from, time, body, from, time, body, ...].
  for (let index = 1; index + 2 < parts.length; index += 3) {
    const from = parts[index] ?? "Someone";
    const time = parts[index + 1] ?? "";
    const body = parts[index + 2] ?? "";
    const ts = /^Message TS: (\d+\.\d+)$/m.exec(body)?.[1];
    if (ts === undefined) continue;
    const lines = quotedLines(body);
    replies.push({
      ts,
      authorId: /\(([UBW][A-Z0-9]+)\)\s*$/.exec(from)?.[1] ?? null,
      author: from.replace(/\s*<[^>]*>/, "").replace(/\s*\([UBW][A-Z0-9]+\)\s*$/, ""),
      time,
      text: lines
        .filter(
          (line) =>
            !CLAUDE_SENT_MARKER.test(line) &&
            !line.startsWith("Reactions: ") &&
            !line.startsWith("Thread: "),
        )
        .join("\n")
        .trim(),
      sentByClaude: lines.some((line) => CLAUDE_SENT_MARKER.test(line)),
    });
  }
  replies.sort((a, b) => (tsAfter(a.ts, b.ts) ? 1 : tsAfter(b.ts, a.ts) ? -1 : 0));
  return { channelId: channel[2] ?? null, channelName: channel[1] ?? null, title: null, replies };
}

/** Fork: one `slack_search_public_and_private` result, the body of a Slack-trigger delivery. */
export interface SlackSearchMessage {
  readonly channelId: string;
  /** Null for DMs. */
  readonly channelName: string | null;
  readonly ts: string;
  /** The Slack thread a reply belongs to; null for a top-level message. */
  readonly threadTs: string | null;
  readonly userId: string | null;
  readonly author: string;
  readonly text: string;
  readonly permalink: string;
  /** User ids the message mentions, in order. */
  readonly mentions: ReadonlyArray<string>;
  readonly sentByClaude: boolean;
}

const SEARCH_RESULT_HEADER = /^### Result \d+ of \d+[ \t]*$/m;
const MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

/** A `response_format: "detailed"` search page, oldest first as asked; null if unrecognized. */
export function parseSlackSearchResults(text: string): ReadonlyArray<SlackSearchMessage> | null {
  if (!text.includes("# Search Results")) return null;
  return text
    .split(SEARCH_RESULT_HEADER)
    .slice(1)
    .flatMap((block): Array<SlackSearchMessage> => {
      const channel = /^Channel: (.*?) \(ID: ([CGD][A-Z0-9]+)\)/m.exec(block);
      const ts = /^Message_ts: (\d+\.\d+)\s*$/m.exec(block)?.[1];
      const permalink = /^Permalink: \[[^\]]*\]\((\S+?)\)\s*$/m.exec(block)?.[1];
      if (channel === null || ts === undefined || permalink === undefined) return [];
      const from = /^From: (.+?)\s*$/m.exec(block)?.[1] ?? "Someone";
      let threadTs: string | null = null;
      try {
        threadTs = new URL(permalink).searchParams.get("thread_ts");
      } catch {
        // An unparsable link has no thread.
      }
      const lines = block
        .split("\n")
        .filter((line) => line === ">" || line.startsWith("> "))
        .map((line) => line.slice(2));
      const sentByClaude = lines.some((line) => CLAUDE_SENT_MARKER.test(line));
      const body = lines.filter((line) => !CLAUDE_SENT_MARKER.test(line));
      return [
        {
          channelId: channel[2]!,
          channelName: channel[1]?.startsWith("#") ? channel[1].slice(1) : null,
          ts,
          threadTs:
            threadTs !== null && /^\d+\.\d+$/.test(threadTs) && threadTs !== ts ? threadTs : null,
          userId: /\(ID: ([UBW][A-Z0-9]+)\)/.exec(from)?.[1] ?? null,
          author: from.replace(/\s*<[^>]*>/, "").replace(/\s*\(ID: [UBW][A-Z0-9]+\)$/, ""),
          text: body.map(cleanSlackMarkup).join("\n").trim(),
          permalink,
          mentions: [
            ...new Set(body.flatMap((line) => [...line.matchAll(MENTION)].map((m) => m[1]!))),
          ],
          sentByClaude,
        },
      ];
    });
}

/** The connector's next-page cursor, which it puts in `pagination_info` beside the messages. */
export function mcpToolCursor(result: unknown): string | null {
  if (!Predicate.isObject(result) || !Array.isArray(result.content)) return null;
  for (const entry of result.content as Array<unknown>) {
    if (!Predicate.isObject(entry) || typeof entry.text !== "string") continue;
    try {
      const parsed: unknown = JSON.parse(entry.text);
      if (Predicate.isObject(parsed) && typeof parsed.pagination_info === "string") {
        return /cursor:? `([^`]+)`/.exec(parsed.pagination_info)?.[1] ?? null;
      }
    } catch {
      // Plain text has no cursor.
    }
  }
  return null;
}

/** The text a connector tool returned; it wraps its answer in JSON as `messages` or `result`. */
export function mcpToolText(result: unknown): string | null {
  if (!Predicate.isObject(result) || !Array.isArray(result.content)) return null;
  const item: unknown = result.content.find(
    (entry: unknown) => Predicate.isObject(entry) && entry.type === "text",
  );
  if (!Predicate.isObject(item) || typeof item.text !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(item.text);
    if (Predicate.isObject(parsed)) {
      if (typeof parsed.messages === "string") return parsed.messages;
      if (typeof parsed.result === "string") return parsed.result;
      if (typeof parsed.results === "string") return parsed.results;
    }
  } catch {
    // Plain text, not JSON.
  }
  return item.text;
}

export const parseSlackUserId = (text: string): string | null =>
  /^User ID: ([UW][A-Z0-9]+)$/m.exec(text)?.[1] ?? null;

export function evaluateSlackWatch(input: {
  readonly link: {
    readonly url: string;
    readonly channelName: string | null;
    readonly threadTs: string | null;
  };
  readonly watch: ThreadSlackThreadWatch;
  readonly read: SlackThreadRead | { readonly failure: string };
}): SlackWatchStep | null {
  const { link, watch, read } = input;
  const channel = link.channelName === null ? null : `#${link.channelName}`;
  const conversation = link.threadTs === null;
  const what = conversation ? "Slack conversation" : "Slack thread";
  const watchTool = conversation ? "watch_slack_conversation" : "watch_slack_thread";
  if ("failure" in read) {
    const failures = watch.failures + 1;
    if (failures < SLACK_WATCH_FAILURE_LIMIT) return { watch: { ...watch, failures } };
    return {
      watch: null,
      wake: {
        outcome: "failed",
        summary: `Stopped watching ${channel ?? `a ${what}`}: could not read it`,
        text: `T3 Code stopped watching the ${what} ${link.url} because it could not read it ${SLACK_WATCH_FAILURE_LIMIT} times in a row (last error: ${read.failure}). Check it with your Slack tool, and call ${watchTool} again if you still need it.`,
      },
    };
  }

  const newer = read.replies.filter((reply) => tsAfter(reply.ts, watch.lastSeenTs));
  if (newer.length === 0) return watch.failures === 0 ? null : { watch: { ...watch, failures: 0 } };
  const lastSeenTs = newer.reduce(
    (latest, reply) => (tsAfter(reply.ts, latest) ? reply.ts : latest),
    watch.lastSeenTs,
  );
  const from = watch.fromUserIds;
  const visible = newer.filter(
    (reply) =>
      !(reply.sentByClaude && (watch.selfUserId === null || reply.authorId === watch.selfUserId)) &&
      (from === undefined || (reply.authorId !== null && from.includes(reply.authorId))),
  );
  if (visible.length === 0) return { watch: { ...watch, lastSeenTs, failures: 0 } };

  const wakes = watch.wakes + 1;
  // A conversation watch is asked for until unwatched; a thread watch ends after a few wakes.
  const ended = !conversation && wakes >= SLACK_WATCH_WAKE_LIMIT;
  const header = `New ${conversation ? "messages" : "replies"} in the ${what} ${link.url}${channel === null ? "" : ` (${channel})`}, which T3 Code is watching for you:`;
  const footer = ended
    ? `T3 Code stopped watching this thread after ${SLACK_WATCH_WAKE_LIMIT} wakes. Call watch_slack_thread again if you still need it. Reply in Slack with your Slack tool if a reply is needed.`
    : `The watch stays on: do not call ${watchTool} again.${conversation ? " Call unwatch_slack_conversation when you no longer need it." : ""} Reply in Slack with your Slack tool if a reply is needed.`;
  const more = `\n\n(More in the ${conversation ? "conversation" : "thread"}: read it with your Slack tool.)`;
  const budget = SLACK_WAKE_TEXT_LIMIT - header.length - footer.length - more.length - 4;
  const blocks: Array<string> = [];
  let used = 0;
  let cut = false;
  for (const reply of visible) {
    const block = `${reply.author} at ${reply.time}:\n${reply.text}`;
    if (used + block.length + 2 > budget) {
      // A reply too long for the wake on its own still shows its start.
      if (blocks.length === 0) blocks.push(`${block.slice(0, budget - 1)}…`);
      cut = true;
      break;
    }
    blocks.push(block);
    used += block.length + 2;
  }
  if (read.truncated === true) cut = true;
  const count = visible.length;
  const noun = conversation
    ? `message${count === 1 ? "" : "s"}`
    : `repl${count === 1 ? "y" : "ies"}`;
  return {
    watch: ended ? null : { ...watch, lastSeenTs, wakes, failures: 0 },
    wake: {
      outcome: "updated",
      summary: `${count} new Slack ${noun}${channel === null ? "" : ` in ${channel}`}`,
      text: `${header}\n\n${blocks.join("\n\n")}${cut ? more : ""}\n\n${footer}`,
    },
  };
}
