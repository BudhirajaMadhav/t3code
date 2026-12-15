import type { ThreadSlackThreadWatch } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateSlackWatch,
  mcpToolText,
  parseSlackThreadRead,
  parseSlackThreadUrl,
  parseSlackUserId,
  SLACK_WAKE_TEXT_LIMIT,
  type SlackReply,
  type SlackThreadRead,
} from "./slackThreadWatch.ts";

// Captured from the claude.ai Slack connector (`response_format: "detailed"`, with `oldest`).
const DETAILED_READ = `Channel: #inch-prs (C0AT2U887TN)

=== THREAD PARENT MESSAGE ===
From: Madhav Budhiraja <madhav.b@zomato.com> (U0826Q8MG3Y)
Time: 2026-12-11 19:30:21 IST
Message TS: 1796997621.536459
> <@U0B7TCQNYDD|Tanishq Vyas> PRAM: <https://github.com/Zomato/inch-backend/pull/1266|github.com/Zomato/inch-backend/pull/1266>
> *Sent using* <@U0BCB7S53A8|Claude>
> Thread: 5 replies (latest: 2026-12-14 16:00:59 IST)
> Reactions: white_check_mark (1)

=== THREAD REPLIES (1 of 5 replies) ===

--- Reply 1 of 1 ---
From: Tanishq Vyas <vyas.tanishq@zomato.com> (U0B7TCQNYDD)
Time: 2026-12-14 16:00:59 IST
Message TS: 1797244259.148159
> approved
`;

const SELF = "U0826Q8MG3Y";
const watch = (overrides: Partial<ThreadSlackThreadWatch> = {}): ThreadSlackThreadWatch => ({
  startedAt: "2026-12-14T10:00:00.000Z",
  lastSeenTs: "1797244106.038629",
  selfUserId: SELF,
  wakes: 0,
  failures: 0,
  ...overrides,
});
const link = {
  url: "https://grid-z.enterprise.slack.com/archives/C0AT2U887TN/p1",
  channelName: "inch-prs",
};
const reply = (ts: string, overrides: Partial<SlackReply> = {}): SlackReply => ({
  ts,
  authorId: "U0B7TCQNYDD",
  author: "Tanishq Vyas",
  time: "2026-12-14 16:00:59 IST",
  text: "approved",
  sentByClaude: false,
  ...overrides,
});
const read = (replies: ReadonlyArray<SlackReply>): SlackThreadRead => ({
  channelName: "inch-prs",
  title: "PRAM",
  replies,
});

describe("parseSlackThreadUrl", () => {
  it("resolves a reply permalink to its thread's root message", () => {
    expect(
      parseSlackThreadUrl(
        "https://grid-z.enterprise.slack.com/archives/C0AT2U887TN/p1797244106038629?thread_ts=1796997621.536459&cid=C0AT2U887TN",
      ),
    ).toEqual({
      channelId: "C0AT2U887TN",
      threadTs: "1796997621.536459",
      url: "https://grid-z.enterprise.slack.com/archives/C0AT2U887TN/p1797244106038629?thread_ts=1796997621.536459&cid=C0AT2U887TN",
    });
  });

  it("reads a root permalink's ts from its p-number", () => {
    expect(
      parseSlackThreadUrl("https://acme.slack.com/archives/C0AT2U887TN/p1797244106038629"),
    ).toMatchObject({ channelId: "C0AT2U887TN", threadTs: "1797244106.038629" });
  });

  it.each([
    "https://app.slack.com/client/T123/C0AT2U887TN",
    "https://example.com/archives/C0AT2U887TN/p1797244106038629",
    "not a url",
  ])("refuses %s", (url) => {
    expect(parseSlackThreadUrl(url)).toBeNull();
  });
});

describe("parseSlackThreadRead", () => {
  it("reads the channel, the parent's first line and each reply", () => {
    expect(parseSlackThreadRead(DETAILED_READ)).toEqual({
      channelName: "inch-prs",
      title: "@Tanishq Vyas PRAM: github.com/Zomato/inch-backend/pull/1266",
      replies: [
        {
          ts: "1797244259.148159",
          authorId: "U0B7TCQNYDD",
          author: "Tanishq Vyas",
          time: "2026-12-14 16:00:59 IST",
          text: "approved",
          sentByClaude: false,
        },
      ],
    });
  });

  it("marks a reply the Claude connector sent", () => {
    const sent = DETAILED_READ.replace(
      "> approved\n",
      "> approved\n> *Sent using* <@U0BCB7S53A8|Claude>\n",
    );
    expect(parseSlackThreadRead(sent)?.replies[0]?.sentByClaude).toBe(true);
  });

  it("refuses text without a parent message", () => {
    expect(parseSlackThreadRead("channel_not_found")).toBeNull();
  });
});

describe("mcpToolText and parseSlackUserId", () => {
  it("unwraps the connector's JSON text", () => {
    const result = {
      content: [{ type: "text", text: JSON.stringify({ messages: DETAILED_READ }) }],
    };
    expect(mcpToolText(result)).toBe(DETAILED_READ);
    expect(
      mcpToolText({ content: [{ type: "text", text: '{"result":"User ID: U0826Q8MG3Y"}' }] }),
    ).toBe("User ID: U0826Q8MG3Y");
    expect(mcpToolText({ content: [] })).toBeNull();
  });

  it("reads the user id from a detailed profile", () => {
    expect(parseSlackUserId("User ID: U0826Q8MG3Y\nUsername: madhav.b")).toBe(SELF);
    expect(parseSlackUserId("Username: madhav.b")).toBeNull();
  });
});

describe("evaluateSlackWatch", () => {
  it("records nothing when no reply is newer than the last one seen", () => {
    expect(
      evaluateSlackWatch({ link, watch: watch(), read: read([reply("1797244106.038629")]) }),
    ).toBeNull();
  });

  it("wakes with a new reply and advances the watch", () => {
    const step = evaluateSlackWatch({
      link,
      watch: watch(),
      read: read([reply("1797244259.148159")]),
    });
    expect(step?.watch).toEqual(watch({ lastSeenTs: "1797244259.148159", wakes: 1 }));
    expect(step?.wake?.outcome).toBe("updated");
    expect(step?.wake?.summary).toBe("1 new Slack reply in #inch-prs");
    expect(step?.wake?.text).toContain("Tanishq Vyas at 2026-12-14 16:00:59 IST:\napproved");
    expect(step?.wake?.text).toContain("do not call watch_slack_thread again");
  });

  it("skips the agent's own reply but still advances past it", () => {
    const step = evaluateSlackWatch({
      link,
      watch: watch(),
      read: read([reply("1797244259.148159", { authorId: SELF, sentByClaude: true })]),
    });
    expect(step).toEqual({ watch: watch({ lastSeenTs: "1797244259.148159" }) });
  });

  it("wakes for someone else's Claude-sent reply", () => {
    const step = evaluateSlackWatch({
      link,
      watch: watch(),
      read: read([reply("1797244259.148159", { sentByClaude: true })]),
    });
    expect(step?.wake).toBeDefined();
  });

  it("sends one capped wake for a burst of replies", () => {
    const burst = Array.from({ length: 30 }, (_, index) =>
      reply(`1797244300.${String(index).padStart(6, "0")}`, { text: "x".repeat(300) }),
    );
    const step = evaluateSlackWatch({ link, watch: watch(), read: read(burst) });
    expect(step?.wake?.text.length).toBeLessThanOrEqual(SLACK_WAKE_TEXT_LIMIT);
    expect(step?.wake?.text).toContain("(More in the thread: read it with your Slack tool.)");
    expect(step?.watch?.lastSeenTs).toBe("1797244300.000029");
  });

  it("cuts a single reply that is too long instead of dropping its text", () => {
    const long = reply("1797244259.148159", { text: `start ${"y".repeat(6_000)}` });
    const step = evaluateSlackWatch({ link, watch: watch(), read: read([long]) });
    expect(step?.wake?.text.length).toBeLessThanOrEqual(SLACK_WAKE_TEXT_LIMIT);
    expect(step?.wake?.text).toContain("Tanishq Vyas at 2026-12-14 16:00:59 IST:\nstart yyy");
    expect(step?.wake?.text).toContain("…");
  });

  it("ends the watch on its tenth wake and says how to restart", () => {
    const step = evaluateSlackWatch({
      link,
      watch: watch({ wakes: 9 }),
      read: read([reply("1797244259.148159")]),
    });
    expect(step?.watch).toBeNull();
    expect(step?.wake?.text).toContain("stopped watching this thread after 10 wakes");
    expect(step?.wake?.text).not.toContain("The watch stays on");
  });

  it("counts a failure without waking", () => {
    expect(
      evaluateSlackWatch({ link, watch: watch({ failures: 3 }), read: { failure: "needs-auth" } }),
    ).toEqual({ watch: watch({ failures: 4 }) });
  });

  it("ends the watch on the fifth failure with the reason", () => {
    const step = evaluateSlackWatch({
      link,
      watch: watch({ failures: 4 }),
      read: { failure: "needs-auth" },
    });
    expect(step?.watch).toBeNull();
    expect(step?.wake?.outcome).toBe("failed");
    expect(step?.wake?.summary).toBe("Stopped watching #inch-prs: could not read it");
    expect(step?.wake?.text).toContain("(last error: needs-auth)");
  });

  it("resets the failure count after a good read", () => {
    expect(evaluateSlackWatch({ link, watch: watch({ failures: 2 }), read: read([]) })).toEqual({
      watch: watch({ failures: 0 }),
    });
  });
});
