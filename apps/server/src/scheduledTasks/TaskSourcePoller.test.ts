import { assert, describe, it } from "@effect/vitest";

import { isInsideWindowHours, parseHandlerOutput, parseSourceOutput } from "./TaskSourcePoller.ts";

describe("parseSourceOutput", () => {
  it("reads a JSON array, JSON lines and {items, cursor}", () => {
    const ids = (stdout: string) => {
      const parsed = parseSourceOutput(stdout);
      return "error" in parsed ? parsed.error : parsed.items.map((item) => item.id);
    };
    assert.deepStrictEqual(ids('[{"id":"a"},{"id":7}]'), ["a", "7"]);
    assert.deepStrictEqual(ids('{"id":"a"}\n\n{"id":"b"}\n'), ["a", "b"]);
    assert.deepStrictEqual(ids(""), []);
    assert.deepStrictEqual(parseSourceOutput('{"items":[{"id":"a"}],"cursor":"c2"}'), {
      items: [{ id: "a", bodyText: '{"id":"a"}' }],
      cursor: "c2",
    });
  });

  it("refuses items without an id and output that is not JSON", () => {
    assert.deepStrictEqual(parseSourceOutput('[{"id":"a"},{"name":"b"}]'), {
      error: "Item 1 has no string or number `id`.",
    });
    assert.isTrue("error" in parseSourceOutput("not json"));
  });
});

describe("parseHandlerOutput", () => {
  const ran = (stdout: string, code = 0) =>
    parseHandlerOutput({
      _tag: "ran",
      code,
      stdout,
      stderr: "",
      stdoutTruncated: false,
      timedOut: false,
    });

  it("reads the decision from the first line and the note from the rest", () => {
    assert.deepStrictEqual(ran("handled\nacked P1\n"), { decision: "handled", note: "acked P1" });
    assert.deepStrictEqual(ran("DROP"), { decision: "drop", note: null });
    assert.deepStrictEqual(ran("escalate\nlooks real"), {
      decision: "escalate",
      note: "looks real",
    });
  });

  it("escalates when the script fails or answers something else", () => {
    assert.equal(ran("handled", 2).decision, "escalate");
    assert.equal(ran("maybe").decision, "escalate");
    assert.equal(parseHandlerOutput({ _tag: "failed", reason: "Timed out" }).decision, "escalate");
  });
});

describe("isInsideWindowHours", () => {
  // Wednesday 2026-12-30.
  const at = (iso: string) => Date.parse(iso);

  it("reads hours and days in the window's time zone", () => {
    const window = {
      start: "09:00",
      end: "18:00",
      weekdays: [1, 2, 3, 4, 5],
      timeZone: "Asia/Kolkata",
    };
    assert.isTrue(isInsideWindowHours(window, at("2026-12-30T04:00:00Z"), "UTC")); // 09:30 IST
    assert.isFalse(isInsideWindowHours(window, at("2026-12-30T13:00:00Z"), "UTC")); // 18:30 IST
    assert.isFalse(isInsideWindowHours(window, at("2027-01-02T04:00:00Z"), "UTC")); // Saturday
  });

  it("gives the hours past midnight to the day the window opened", () => {
    const window = { start: "22:00", end: "06:00", weekdays: [3] };
    assert.isTrue(isInsideWindowHours(window, at("2026-12-30T23:00:00Z"), "UTC"));
    assert.isTrue(isInsideWindowHours(window, at("2026-12-31T05:00:00Z"), "UTC"));
    assert.isFalse(isInsideWindowHours(window, at("2026-12-30T05:00:00Z"), "UTC"));
    assert.isFalse(isInsideWindowHours(window, at("2026-12-30T12:00:00Z"), "UTC"));
  });
});
