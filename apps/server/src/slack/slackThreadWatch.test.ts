import type { ThreadSlackThreadWatch } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateSlackWatch,
  mcpToolCursor,
  mcpToolText,
  parseSlackConversationRead,
  parseSlackConversationTarget,
  parseSlackSearchResults,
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
  threadTs: "1796997621.536459",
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

// Shaped like the claude.ai Slack connector's detailed `slack_read_channel`; people and the Files line are made up.
const CONVERSATION_READ = `Channel: DM (D0EXAMPLE1)

=== Message from Asha Rao <asha@example.com> (U0DESIGNER) at 2026-12-16 12:59:01 IST === 
Message TS: 1797406141.054899
> Here is the new mock
> Files: mock-v2.png

=== Message from Pat Lee <pat@example.com> (U0826Q8MG3Y) at 2026-12-15 13:43:58 IST === 
Message TS: 1797322438.044669
> Can you share the mock?
> *Sent using* <@U0BCB7S53A8|Claude>
> Thread: 2 replies (latest: 2026-12-15 14:57:33 IST)`;

const conversationLink = {
  url: "https://slack.com/app_redirect?channel=D0EXAMPLE1",
  channelName: null,
  threadTs: null,
};

describe("parseSlackConversationTarget", () => {
  it.each([
    ["D0EXAMPLE1", "D0EXAMPLE1"],
    ["U0826Q8MG3Y", "U0826Q8MG3Y"],
    ["https://acme.slack.com/archives/C0AT2U887TN", "C0AT2U887TN"],
    ["https://acme.slack.com/archives/D0EXAMPLE1/p1797406141054899", "D0EXAMPLE1"],
    ["https://app.slack.com/client/T0123ABCD/C0AT2U887TN", "C0AT2U887TN"],
  ])("reads %s as %s", (target, channelId) => {
    expect(parseSlackConversationTarget(target)?.channelId).toBe(channelId);
  });

  it.each(["https://example.com/archives/C0AT2U887TN", "#general", "not a url"])(
    "refuses %s",
    (target) => {
      expect(parseSlackConversationTarget(target)).toBeNull();
    },
  );
});

describe("parseSlackConversationRead", () => {
  it("reads the DM's id and its messages oldest first, without thread and Claude lines", () => {
    expect(parseSlackConversationRead(CONVERSATION_READ)).toEqual({
      channelId: "D0EXAMPLE1",
      channelName: null,
      title: null,
      replies: [
        {
          ts: "1797322438.044669",
          authorId: SELF,
          author: "Pat Lee",
          time: "2026-12-15 13:43:58 IST",
          text: "Can you share the mock?",
          sentByClaude: true,
        },
        {
          ts: "1797406141.054899",
          authorId: "U0DESIGNER",
          author: "Asha Rao",
          time: "2026-12-16 12:59:01 IST",
          text: "Here is the new mock\nFiles: mock-v2.png",
          sentByClaude: false,
        },
      ],
    });
  });

  it("reads a channel's name and an empty page", () => {
    expect(parseSlackConversationRead("Channel: #inch-prs (C0AT2U887TN)\n\n")).toEqual({
      channelId: "C0AT2U887TN",
      channelName: "inch-prs",
      title: null,
      replies: [],
    });
    expect(parseSlackConversationRead("channel_not_found")).toBeNull();
  });

  it("reads the next-page cursor from pagination_info", () => {
    const page = (pagination_info: string) => ({
      content: [{ type: "text", text: JSON.stringify({ messages: "", pagination_info }) }],
    });
    expect(mcpToolCursor(page("To view the next page, use cursor: `bmV4dF90czox`\n"))).toBe(
      "bmV4dF90czox",
    );
    expect(mcpToolCursor(page("There are no more messages available.\n"))).toBeNull();
  });
});

describe("evaluateSlackWatch for a conversation", () => {
  const conversationRead = parseSlackConversationRead(CONVERSATION_READ)!;

  it("wakes on other people's messages, leaves out your own, and never ends on wakes", () => {
    const step = evaluateSlackWatch({
      link: conversationLink,
      watch: watch({ lastSeenTs: "1797300000.000000", wakes: 50 }),
      read: conversationRead,
    });
    expect(step?.watch).toMatchObject({ lastSeenTs: "1797406141.054899", wakes: 51 });
    expect(step?.wake?.summary).toBe("1 new Slack message");
    expect(step?.wake?.text).toContain(
      "Asha Rao at 2026-12-16 12:59:01 IST:\nHere is the new mock",
    );
    expect(step?.wake?.text).toContain("mock-v2.png");
    expect(step?.wake?.text).not.toContain("Can you share the mock?");
    expect(step?.wake?.text).toContain("unwatch_slack_conversation");
  });

  it("wakes only on the chosen authors, but still moves past the others", () => {
    expect(
      evaluateSlackWatch({
        link: conversationLink,
        watch: watch({ lastSeenTs: "1797300000.000000", fromUserIds: ["U0SOMEONE"] }),
        read: conversationRead,
      }),
    ).toEqual({
      watch: watch({ lastSeenTs: "1797406141.054899", fromUserIds: ["U0SOMEONE"] }),
    });
  });

  it("says so when the read could not reach the oldest new message", () => {
    const step = evaluateSlackWatch({
      link: conversationLink,
      watch: watch({ lastSeenTs: "1797300000.000000" }),
      read: { ...conversationRead, truncated: true },
    });
    expect(step?.wake?.text).toContain("More in the conversation");
  });
});

// Shaped like a claude.ai connector search page (`response_format: "detailed"`, oldest first).
const SEARCH_PAGE = JSON.stringify({
  results: `# Search Results for: 

## Messages (3 results)
### Result 1 of 3
Channel: #deploys (ID: C0AAAAAAAA1)
From: Dev One <dev@example.com> (ID: U0DEV00001) 
Time: 2026-12-22 16:40:00 IST
Message_ts: 1797937800.000100
Permalink: [link](https://acme.enterprise.slack.com/archives/C0AAAAAAAA1/p1797937800000100?thread_ts=1797930000.000200&cid=C0AAAAAAAA1)
Text: 
> <@U0CLAUDE01|Claude> retry the <https://ci.example.com/1|failed deploy>
>
> and tell <@U0PEER0001|Peer>

---

### Result 2 of 3
Channel: DM (ID: D0DM000001)
Participants: Dev One (ID: U0DEV00001), Dev One (ID: U0DEV00001)
From: Dev One <dev@example.com> (ID: U0DEV00001) 
Time: 2026-12-22 16:44:04 IST
Message_ts: 1797938044.182559
Permalink: [link](https://acme.enterprise.slack.com/archives/D0DM000001/p1797938044182559)
Text: 
> <@U0CLAUDE01|Claude>

---

### Result 3 of 3
Channel: #deploys (ID: C0AAAAAAAA1)
From: Dev One <dev@example.com> (ID: U0DEV00001) 
Time: 2026-12-22 16:45:00 IST
Message_ts: 1797938100.000300
Permalink: [link](https://acme.enterprise.slack.com/archives/C0AAAAAAAA1/p1797938100000300)
Text: 
> Done.
> *Sent using* <@U0CLAUDE01|Claude>

---

`,
  pagination_info: "For the next page of results use cursor `Q1VSUkVOVF9QQUdFOjI=`\n",
});

describe("parseSlackSearchResults", () => {
  it("reads each result's place, thread, author, text and mentions", () => {
    const page = { content: [{ type: "text", text: SEARCH_PAGE }] };
    expect(mcpToolCursor(page)).toBe("Q1VSUkVOVF9QQUdFOjI=");
    const messages = parseSlackSearchResults(mcpToolText(page) ?? "");
    expect(messages).toEqual([
      {
        channelId: "C0AAAAAAAA1",
        channelName: "deploys",
        ts: "1797937800.000100",
        threadTs: "1797930000.000200",
        userId: "U0DEV00001",
        author: "Dev One",
        text: "@Claude retry the failed deploy\n\nand tell @Peer",
        permalink:
          "https://acme.enterprise.slack.com/archives/C0AAAAAAAA1/p1797937800000100?thread_ts=1797930000.000200&cid=C0AAAAAAAA1",
        mentions: ["U0CLAUDE01", "U0PEER0001"],
        sentByClaude: false,
      },
      expect.objectContaining({
        channelId: "D0DM000001",
        channelName: null,
        threadTs: null,
        mentions: ["U0CLAUDE01"],
      }),
      // The "Sent using" line is not a mention, so a reply Claude sent never matches a mention filter.
      expect.objectContaining({ text: "Done.", mentions: [], sentByClaude: true }),
    ]);
  });

  it("refuses text that is not a search page", () => {
    expect(parseSlackSearchResults("Error: not_authed")).toBeNull();
  });
});
