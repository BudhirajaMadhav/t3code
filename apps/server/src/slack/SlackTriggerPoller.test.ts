import { describe, expect, it } from "vite-plus/test";

import { initialSince, nextSince } from "./SlackTriggerPoller.ts";
import type { SlackSearchMessage } from "./slackThreadWatch.ts";

const message = (ts: string) => ({ ts }) as SlackSearchMessage;
const at = (iso: string) => Math.floor(Date.parse(iso) / 1_000);
const now = at("2026-12-22T12:00:00Z");

describe("Slack trigger read position", () => {
  it("starts a new task at its creation, and catches up after a restart from its last run", () => {
    const task = { createdAt: "2026-12-22T11:59:30Z", lastRunAt: null };
    expect(initialSince(task, now, false)).toBe(at("2026-12-22T11:59:30Z"));
    const older = { createdAt: "2026-12-01T00:00:00Z", lastRunAt: "2026-12-22T09:00:00Z" };
    // Turned on again while the server runs: the pause is skipped.
    expect(initialSince(older, now, false)).toBe(now - 5 * 60);
    // After a restart: from a little before the last run.
    expect(initialSince(older, now, true)).toBe(at("2026-12-22T08:55:00Z"));
    // Never more than a day back.
    expect(initialSince({ ...older, lastRunAt: null }, now, true)).toBe(now - 24 * 60 * 60);
  });

  it("reads the last minutes again, continues a cut-off page, and retries where it stopped", () => {
    const since = now - 3_600;
    const messages = [message(`${since + 300}.1`), message(`${since + 800}.2`)];
    const base = { since, nowSeconds: now, messages };
    expect(nextSince({ ...base, truncated: false, stoppedAt: undefined })).toBe(now - 5 * 60);
    expect(nextSince({ ...base, truncated: true, stoppedAt: undefined })).toBe(since + 800);
    expect(nextSince({ ...base, truncated: false, stoppedAt: messages[0] })).toBe(since + 300);
    // Never moves back.
    expect(nextSince({ ...base, since: now, truncated: false, stoppedAt: undefined })).toBe(now);
  });
});
