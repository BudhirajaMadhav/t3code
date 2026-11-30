import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";
import {
  CALM_HOST_PRESSURE,
  ResourceTelemetryProcess,
  type HostPressure,
  hostPressureCulprit,
  hostPressureRanking,
} from "./resourceTelemetry.ts";

const heavy = ThreadId.make("thread-heavy");
const light = ThreadId.make("thread-light");
const loaded = (overrides: Partial<HostPressure>): HostPressure => ({
  ...CALM_HOST_PRESSURE,
  heaviestAgents: [{ threadId: heavy, agent: "codex", memoryBytes: 8_000_000_000, cpuCores: 3 }],
  ...overrides,
});

describe("hostPressureCulprit", () => {
  it("names a heaviest agent only while memory or CPU is severe", () => {
    expect(hostPressureCulprit(loaded({ memory: "severe" }), heavy)?.agent).toBe("codex");
    expect(hostPressureCulprit(loaded({ cpu: "severe" }), heavy)?.agent).toBe("codex");
    expect(hostPressureCulprit(loaded({ memory: "elevated" }), heavy)).toBeNull();
    // A full disk or slow storage is not any one agent's doing.
    expect(hostPressureCulprit(loaded({ disk: "severe", io: "severe" }), heavy)).toBeNull();
    expect(hostPressureCulprit(loaded({ memory: "severe" }), light)).toBeNull();
    expect(hostPressureCulprit(undefined, heavy)).toBeNull();
  });
});

describe("hostPressureRanking", () => {
  it("ranks by the more pressured resource, memory on a tie", () => {
    expect(hostPressureRanking(loaded({ memory: "elevated", cpu: "severe" }))).toBe("cpu");
    expect(hostPressureRanking(loaded({ memory: "severe", cpu: "elevated" }))).toBe("memory");
    expect(hostPressureRanking(loaded({ memory: "severe", cpu: "severe" }))).toBe("memory");
    expect(hostPressureRanking(loaded({ cpu: "elevated" }))).toBe("cpu");
  });
});

const { threadId: _threadId, ...upstreamFields } = ResourceTelemetryProcess.fields;
const decodeUpstream = Schema.decodeUnknownSync(Schema.Struct(upstreamFields));
const encodeProcess = Schema.encodeSync(ResourceTelemetryProcess);

describe("ResourceTelemetryProcess", () => {
  it("still decodes for clients built before processes carried a thread", () => {
    const seenAt = DateTime.makeUnsafe(1_700_000_000_000);
    const wire = encodeProcess({
      identity: { pid: 42, startTimeMs: 1 },
      ppid: 1,
      childPids: [],
      depth: 1,
      name: "claude",
      command: "claude --output-format stream-json",
      status: "Running",
      category: "server-child",
      cpuPercent: 1,
      cpuTimeMs: 10,
      residentBytes: 1_024,
      peakResidentBytes: 2_048,
      virtualBytes: 4_096,
      ioReadBytes: 0,
      ioWriteBytes: 0,
      ioReadBytesPerSecond: 0,
      ioWriteBytesPerSecond: 0,
      ioSemantics: "storage",
      runTimeMs: 1_000,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
      threadId: ThreadId.make("thread-1"),
    });

    expect(wire).toHaveProperty("threadId", "thread-1");
    expect(decodeUpstream(wire)).not.toHaveProperty("threadId");
  });
});
