import { assert, describe, expect, it } from "@effect/vitest";
import type { OtlpTraceRecord, TraceRecord, TraceSink } from "@t3tools/shared/observability";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Effect from "effect/Effect";

import * as BrowserTraceCollector from "./BrowserTraceCollector.ts";

const makeOtlpSpan = (overrides: Partial<OtlpTraceRecord>): OtlpTraceRecord => ({
  type: "otlp-span",
  name: "EnvironmentRegistry.getEntry",
  traceId: "trace-1",
  spanId: "aaaaaaaaaaaaaa01",
  sampled: true,
  kind: "internal",
  startTimeUnixNano: "1000000",
  endTimeUnixNano: "2000000",
  durationMs: 0.2,
  attributes: {},
  resourceAttributes: {},
  scope: { attributes: {} },
  events: [],
  links: [],
  status: { code: "0" },
  ...overrides,
});

const span = (overrides: Partial<OtlpTraceRecord>): OtlpTraceRecord => ({
  type: "otlp-span",
  name: "EnvironmentRegistry.getEntry",
  kind: "internal",
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  sampled: true,
  startTimeUnixNano: "1000000",
  endTimeUnixNano: "1100000",
  durationMs: 0.1,
  attributes: routineSpan,
  events: [],
  links: [],
  resourceAttributes: {},
  scope: { attributes: {} },
  status: { code: "0" },
  ...overrides,
});

const collect = (records: ReadonlyArray<TraceRecord>, sampleRoutineSpans: boolean) =>
  Effect.gen(function* () {
    const written: Array<string> = [];
    const sink: TraceSink = {
      filePath: "unused",
      push: (record) => written.push(record.spanId),
      flush: Effect.void,
      flushSync: () => {},
      close: () => Effect.void,
    };
    yield* BrowserTraceCollector.make(sink, { sampleRoutineSpans }).record(records);
    return written;
  });

describe("BrowserTraceCollector", () => {
  it.effect(
    "filters fast successful event-less browser OTLP spans when minSpanDurationMs is set",
    () =>
      Effect.gen(function* () {
        const recorded: Array<TraceRecord> = [];
        const collector = BrowserTraceCollector.make(
          {
            filePath: "unused",
            push: (record) => recorded.push(record),
            flush: Effect.void,
            flushSync: () => {},
            close: () => Effect.void,
          },
          { minSpanDurationMs: 10 },
        );

        yield* collector.record([
          makeOtlpSpan({ name: "fast-dropped", durationMs: 0.1 }),
          makeOtlpSpan({ name: "fast-sampled", spanId: "aaaaaaaaaaaaaa00", durationMs: 0.1 }),
          makeOtlpSpan({ name: "slow-kept", durationMs: 12 }),
          makeOtlpSpan({ name: "failed-kept", status: { code: "2", message: "boom" } }),
          makeOtlpSpan({
            name: "logged-kept",
            events: [{ name: "warn", timeUnixNano: "1000000", attributes: {} }],
          }),
        ]);

        assert.deepStrictEqual(
          recorded.map((record) => record.name),
          ["fast-sampled", "slow-kept", "failed-kept", "logged-kept"],
        );
      }),
  );

  it.effect("samples fast successful routine client spans like local routine spans", () =>
    Effect.gen(function* () {
      const records = [
        span({ spanId: "routine-fast" }),
        span({ spanId: "routine-sampled00" }),
        span({ spanId: "not-routine", attributes: {} }),
        span({ spanId: "slow", durationMs: 25 }),
        span({ spanId: "failed", status: { code: "2", message: "boom" } }),
        span({
          spanId: "interrupted",
          attributes: { ...routineSpan, "effect.fiber.interrupted": true },
        }),
        span({
          spanId: "with-event",
          events: [{ name: "log", timeUnixNano: "1050000", attributes: {} }],
        }),
      ];

      expect(yield* collect(records, true)).toEqual([
        "routine-sampled00",
        "not-routine",
        "slow",
        "failed",
        "interrupted",
        "with-event",
      ]);
      expect(yield* collect(records, false)).toHaveLength(records.length);
    }),
  );
});
