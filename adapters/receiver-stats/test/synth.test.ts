import assert from "node:assert/strict";
import { test } from "node:test";
import { validate } from "@irl-commons/stream-status";
import type { Snapshot } from "@irl-commons/stream-status";
import { CODE, Synthesizer } from "../src/index.js";
import type { PollResult, PublisherStats } from "../src/index.js";
import { at } from "./helpers.js";

const live = (p: PublisherStats = {}, clock?: number): PollResult => ({
  ok: true,
  sample: clock === undefined ? { publisher: { bitrateBps: 5_000_000, connectedMs: 60_000, ...p } } : { publisher: { bitrateBps: 5_000_000, connectedMs: 60_000, ...p }, clock },
});
const none: PollResult = { ok: true, sample: { publisher: null } };
const fail: PollResult = { ok: false, failure: "timeout" };

function synth(extra: Partial<ConstructorParameters<typeof Synthesizer>[0]> = {}): Synthesizer {
  return new Synthesizer({ receiver: "sls", sourceId: "test-sender", boot: "b1", ...extra });
}

/** Run results at 2 s spacing from `start`; return the snapshots, each checked by the validator. */
function run(s: Synthesizer, results: PollResult[], start = 0): Snapshot[] {
  return results.map((result, i) => {
    const { snapshot } = s.step(result, at(start + i * 2000));
    assert.deepEqual(validate(snapshot), [], `snapshot at ${start + i * 2000} ms`);
    return snapshot;
  });
}

const find = (s: Snapshot, code: string) => s.findings.find((f) => f.code === code);
const repeat = <T>(n: number, value: T): T[] => Array.from({ length: n }, () => value);

test("healthy: live since the publisher connected, nothing wrong, blind spots listed as unknown", () => {
  const [s] = run(synth(), [live({ connectedMs: 90_000 })]);
  assert.equal(s!.live.state, "live");
  assert.equal(s!.live.since, new Date(Date.parse("2026-11-14T21:00:00Z") - 90_000).toISOString());
  assert.deepEqual(s!.findings, []);
  assert.deepEqual(s!.checked.map((c) => [c.subject.kind, c.state]), [["relay", "fine"], ["transport", "fine"], ["stream", "fine"], ["capture", "unknown"], ["audio", "unknown"]]);
  assert.equal(s!.valid_for_ms, 6000, "twice the 2 s interval plus 2 s");
  assert.equal((s as Record<string, unknown>).x_statuslamp_receiver, "sls");
});

test("worse at once, better after a hold", () => {
  const s = synth();
  const snaps = run(s, [
    live(),
    live({ bitrateBps: 600_000 }), // low: warning at once
    live({ bitrateBps: 50_000 }), // collapse: critical at once
    ...repeat(5, live({ bitrateBps: 600_000 })), // better, but held for 10 s at critical
    live({ bitrateBps: 600_000 }), // 10 s of "only low": down to warning
    ...repeat(5, live()), // healthy, held
    live(), // cleared after 10 s
  ]);
  assert.equal(find(snaps[1]!, CODE.LOW_BITRATE)!.severity, "warning");
  assert.equal(find(snaps[2]!, CODE.LOW_BITRATE)!.severity, "critical");
  assert.equal(find(snaps[2]!, CODE.LOW_BITRATE)!.worsened, 2);
  assert.equal(find(snaps[6]!, CODE.LOW_BITRATE)!.severity, "critical", "still held at critical");
  assert.equal(find(snaps[8]!, CODE.LOW_BITRATE)!.severity, "warning");
  assert.equal(find(snaps[12]!, CODE.LOW_BITRATE)!.status, "active", "healthy for 6 s: not yet");
  const cleared = find(snaps[14]!, CODE.LOW_BITRATE)!;
  assert.equal(cleared.status, "cleared");
  assert.equal(cleared.severity, "warning", "a cleared finding keeps its severity");
  assert.equal(snaps[14]!.checked[1]!.state, "fine");
});

test("a short dip inside the hold doesn't clear; a new episode counts as worse again", () => {
  const s = synth({ holdMs: 4000 });
  const snaps = run(s, [live({ bitrateBps: 600_000 }), live(), live({ bitrateBps: 600_000 }), live(), live(), live(), live({ bitrateBps: 600_000 })]);
  assert.equal(find(snaps[2]!, CODE.LOW_BITRATE)!.status, "active");
  assert.equal(find(snaps[5]!, CODE.LOW_BITRATE)!.status, "cleared");
  const again = find(snaps[6]!, CODE.LOW_BITRATE)!;
  assert.equal(again.status, "active");
  assert.equal(again.worsened, 2);
});

test("no bitrate judgement while the encoder ramps up", () => {
  const snaps = run(synth(), [live({ connectedMs: 0, bitrateBps: 100_000 }), live({ connectedMs: 2000, bitrateBps: 300_000 }), live({ connectedMs: 4000, bitrateBps: 300_000 })]);
  assert.equal(find(snaps[0]!, CODE.LOW_BITRATE), undefined);
  assert.equal(find(snaps[1]!, CODE.LOW_BITRATE), undefined);
  assert.equal(find(snaps[2]!, CODE.LOW_BITRATE)!.severity, "warning");
});

test("nothing arriving on an open connection is critical and doesn't claim still live", () => {
  const [, s] = run(synth(), [live(), live({ bitrateBps: 0 })]);
  const f = find(s!, CODE.LOW_BITRATE)!;
  assert.equal(f.severity, "critical");
  assert.equal(f.still_live, null);
});

test("stale stats: unknown after the grace period, never healthy; recovery clears it", () => {
  const s = synth();
  const snaps = run(s, [live({ bitrateBps: 600_000 }), fail, fail, fail, fail, live(), live()]);
  assert.equal(snaps[2]!.live.state, "live", "4 s without data: still within the 6 s grace");
  const stale = snaps[3]!;
  assert.equal(stale.live.state, "unknown");
  assert.equal(stale.live.since, new Date(at(6000).wallMs).toISOString());
  assert.equal(find(stale, CODE.STATS_STALE)!.status, "active");
  assert.equal(find(stale, CODE.LOW_BITRATE)!.status, "unknown", "an open finding can't be checked: unknown, not cleared");
  assert.equal(find(stale, CODE.LOW_BITRATE)!.still_live, null);
  assert.deepEqual(stale.checked.map((c) => c.state), ["finding", "unknown", "unknown", "unknown", "unknown"]);
  assert.ok(!stale.checked.some((c) => c.state === "fine"), "nothing reads fine while the stats are stale");
  const back = snaps[5]!;
  assert.equal(back.live.state, "live");
  assert.equal(find(back, CODE.STATS_STALE)!.status, "cleared");
  assert.equal(find(back, CODE.LOW_BITRATE)!.status, "cleared");
});

test("no data from the start is unknown with no time", () => {
  const [s] = run(synth(), [{ ok: false, failure: "refused" }]);
  assert.equal(s!.live.state, "unknown");
  assert.equal(s!.live.since, null);
  const f = find(s!, CODE.STATS_STALE)!;
  assert.deepEqual(f.evidence!.find((e) => e.key.endsWith("failure"))!.value, "refused");
  assert.match(f.summary!, /Can't read the receiver's stats yet/);
});

test("frozen stats: a clock that stops moving makes the data stale", () => {
  const s = synth();
  const snaps = run(s, [live({}, 100), live({}, 102), live({}, 102), live({}, 102), live({}, 102), live({}, 110)]);
  assert.equal(snaps[3]!.live.state, "live", "frozen for 4 s: within grace");
  assert.equal(snaps[4]!.live.state, "unknown");
  assert.equal(find(snaps[4]!, CODE.STATS_STALE)!.evidence![0]!.value, "frozen");
  assert.equal(snaps[5]!.live.state, "live");
});

test("http errors carry the status code as evidence", () => {
  const snaps = run(synth({ staleAfterMs: 2000 }), [live(), { ok: false, failure: "http_error", httpStatus: 503 }]);
  const f = find(snaps[1]!, CODE.STATS_STALE)!;
  assert.deepEqual(f.evidence!.map((e) => e.key.split(".").pop()), ["failure", "stale_ms", "http_status"]);
  assert.equal(f.evidence![2]!.value, 503);
});

test("ended: not live since the stop, feed_stopped for the ended window, then simply offline", () => {
  const s = synth({ endedWindowMs: 20_000 });
  const snaps = run(s, [live({ bitrateBps: 600_000 }), live({ bitrateBps: 600_000 }), ...repeat(12, none), live({ connectedMs: 0 })]);
  const stop = snaps[2]!;
  assert.equal(stop.live.state, "not_live");
  assert.equal(stop.live.since, new Date(at(4000).wallMs).toISOString());
  const f = find(stop, CODE.FEED_STOPPED)!;
  assert.equal(f.status, "active");
  assert.equal(f.still_live, false);
  assert.equal(find(stop, CODE.LOW_BITRATE)!.status, "cleared", "transport findings end with the feed");
  assert.equal(find(stop, CODE.LOW_BITRATE)!.still_live, false);
  assert.match(find(snaps[7]!, CODE.FEED_STOPPED)!.summary!, /stopped reaching the receiver 10 s ago/);
  assert.equal(find(snaps[12]!, CODE.FEED_STOPPED), undefined, "after the ended window: no longer an incident");
  assert.equal(snaps[12]!.live.since, stop.live.since, "offline since the stop");
  assert.equal(snaps[14]!.live.state, "live");
});

test("a quick reconnect clears feed_stopped with the gap", () => {
  const snaps = run(synth(), [live(), none, none, live({ connectedMs: 0 })]);
  const back = find(snaps[3]!, CODE.FEED_STOPPED)!;
  assert.equal(back.status, "cleared");
  assert.equal(back.still_live, true);
  assert.equal(back.evidence![0]!.value, 4000);
  assert.match(back.summary!, /back after a 4 s gap/);
});

test("offline from the start has no stop time and no finding", () => {
  const [s] = run(synth(), [none]);
  assert.deepEqual([s!.live.state, s!.live.since, s!.findings.length], ["not_live", null, 0]);
});

test("cleared findings go after keepClearedMs", () => {
  const s = synth({ keepClearedMs: 6000, holdMs: 2000 });
  const snaps = run(s, [live({ bitrateBps: 600_000 }), live(), live(), live(), live(), live(), live()]);
  assert.equal(find(snaps[2]!, CODE.LOW_BITRATE)!.status, "cleared");
  assert.equal(find(snaps[5]!, CODE.LOW_BITRATE), undefined);
});

test("keepClearedMs is capped below the spec's 10 minutes", () => {
  assert.equal(synth({ keepClearedMs: 3_600_000 }).options.keepClearedMs, 590_000);
});

test("packet loss over the window; drops count; estimated counts say likely", () => {
  const lossy = (lost: number, dropped: number, estimated = false) =>
    live({ receivedPackets: 1000, lostPackets: lost, droppedPackets: dropped, windowMs: 2000, packetsEstimated: estimated });
  const snaps = run(synth(), [lossy(10, 0), lossy(10, 0), lossy(200, 0, true), lossy(0, 300)]);
  assert.equal(find(snaps[1]!, CODE.PACKET_LOSS), undefined, "1% loss is normal for SRT");
  const warn = find(snaps[2]!, CODE.PACKET_LOSS)!;
  assert.equal(warn.severity, "warning");
  assert.equal(warn.confidence, "likely");
  assert.equal(find(snaps[3]!, CODE.PACKET_LOSS)!.severity, "critical", "7% of packets too late to use");
});

test("high RTT is a warning with the latency as evidence", () => {
  const [s] = run(synth(), [live({ rttMs: 1400, latencyMs: 2000 })]);
  const f = find(s!, CODE.HIGH_RTT)!;
  assert.equal(f.severity, "warning");
  assert.deepEqual(f.evidence!.map((e) => [e.key.split(".").pop(), e.value, e.unit]), [["rtt", 1400, "ms"], ["latency", 2000, "ms"]]);
});

test("times never run past generated, even when the wall clock steps back", () => {
  const s = synth();
  s.step(live({ bitrateBps: 600_000 }), { wallMs: Date.parse("2026-11-14T21:00:10Z"), monoMs: 0 });
  const { snapshot } = s.step(live({ bitrateBps: 600_000 }), { wallMs: Date.parse("2026-11-14T21:00:00Z"), monoMs: 2000 });
  assert.deepEqual(validate(snapshot), []);
  assert.equal(find(snapshot, CODE.LOW_BITRATE)!.since, snapshot.generated);
});

test("seq counts up within a boot; bad ids are refused", () => {
  const s = synth();
  const snaps = run(s, [live(), live(), live()]);
  assert.deepEqual(snaps.map((x) => x.source.seq), [0, 1, 2]);
  assert.throws(() => synth({ sourceId: "no spaces allowed" }), /sourceId/);
  assert.throws(() => synth({ boot: "" }), /boot/);
});
