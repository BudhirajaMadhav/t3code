/**
 * Fork: pure logic for watched Slack threads. The claude.ai Slack connector answers in text, so
 * this parses its `response_format: "detailed"` thread read and decides what a poll records.
 */
import type { ThreadSlackThreadKey, ThreadSlackThreadWatch } from "@t3tools/contracts";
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
  readonly replies: ReadonlyArray<SlackReply>;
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
): (ThreadSlackThreadKey & { readonly url: string }) | null {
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
    }
  } catch {
    // Plain text, not JSON.
  }
  return item.text;
}

export const parseSlackUserId = (text: string): string | null =>
  /^User ID: ([UW][A-Z0-9]+)$/m.exec(text)?.[1] ?? null;

const tsParts = (ts: string) => ts.split(".").map((part) => Number(part));
const tsAfter = (a: string, b: string) => {
  const [aSeconds = 0, aMicros = 0] = tsParts(a);
  const [bSeconds = 0, bMicros = 0] = tsParts(b);
  return aSeconds !== bSeconds ? aSeconds > bSeconds : aMicros > bMicros;
};

export function evaluateSlackWatch(input: {
  readonly link: { readonly url: string; readonly channelName: string | null };
  readonly watch: ThreadSlackThreadWatch;
  readonly read: SlackThreadRead | { readonly failure: string };
}): SlackWatchStep | null {
  const { link, watch, read } = input;
  const channel = link.channelName === null ? null : `#${link.channelName}`;
  if ("failure" in read) {
    const failures = watch.failures + 1;
    if (failures < SLACK_WATCH_FAILURE_LIMIT) return { watch: { ...watch, failures } };
    return {
      watch: null,
      wake: {
        outcome: "failed",
        summary: `Stopped watching ${channel ?? "a Slack thread"}: could not read it`,
        text: `T3 Code stopped watching the Slack thread ${link.url} because it could not read it ${SLACK_WATCH_FAILURE_LIMIT} times in a row (last error: ${read.failure}). Check it with your Slack tool, and call watch_slack_thread again if you still need it.`,
      },
    };
  }

  const newer = read.replies.filter((reply) => tsAfter(reply.ts, watch.lastSeenTs));
  if (newer.length === 0) return watch.failures === 0 ? null : { watch: { ...watch, failures: 0 } };
  const lastSeenTs = newer.reduce(
    (latest, reply) => (tsAfter(reply.ts, latest) ? reply.ts : latest),
    watch.lastSeenTs,
  );
  const visible = newer.filter(
    (reply) =>
      !(reply.sentByClaude && (watch.selfUserId === null || reply.authorId === watch.selfUserId)),
  );
  if (visible.length === 0) return { watch: { ...watch, lastSeenTs, failures: 0 } };

  const wakes = watch.wakes + 1;
  const ended = wakes >= SLACK_WATCH_WAKE_LIMIT;
  const header = `New replies in the Slack thread ${link.url}${channel === null ? "" : ` (${channel})`}, which T3 Code is watching for you:`;
  const footer = ended
    ? `T3 Code stopped watching this thread after ${SLACK_WATCH_WAKE_LIMIT} wakes. Call watch_slack_thread again if you still need it. Reply in Slack with your Slack tool if a reply is needed.`
    : "The watch stays on: do not call watch_slack_thread again. Reply in Slack with your Slack tool if a reply is needed.";
  const more = "\n\n(More in the thread: read it with your Slack tool.)";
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
  const count = visible.length;
  return {
    watch: ended ? null : { ...watch, lastSeenTs, wakes, failures: 0 },
    wake: {
      outcome: "updated",
      summary: `${count} new Slack repl${count === 1 ? "y" : "ies"}${channel === null ? "" : ` in ${channel}`}`,
      text: `${header}\n\n${blocks.join("\n\n")}${cut ? more : ""}\n\n${footer}`,
    },
  };
}
