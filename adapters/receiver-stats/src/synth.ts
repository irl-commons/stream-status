// The snapshot synthesizer: turns one poll result after another into
// complete stream-status snapshots.
//
// Rules it keeps (spec sections 2 and 3):
// - worse at once, better after a hold: a finding is raised or escalated on
//   the first sample that shows it, and lowered or cleared only after the
//   healthy state has held for `holdMs`;
// - no news is not good news: when the receiver's stats can't be read, or stop
//   moving, for `staleAfterMs`, the stream reads `unknown`, open findings read
//   `unknown`, and a stats_stale finding says why. Never a green lamp;
// - a feed that was live and stops leaves `live.state: not_live` with the time
//   it stopped, plus an active feed_stopped finding for `endedWindowMs`, so a
//   reader can say "ended a minute ago";
// - cleared findings stay for `keepClearedMs` (at most 10 minutes) and then go;
// - every time in a snapshot is at or before `generated`, and no finding says
//   `still_live: true` while the stream is not live.
//
// The synthesizer has no clock or I/O of its own: each call passes the time,
// so replays and tests are exact.
import type { Evidence, Finding, Snapshot } from "@irl-commons/stream-status";
import { CODE, EVIDENCE, RECEIVER_FIELD, SUBJECT } from "./codes.js";
import type { Failure, LampCode, ReceiverKind } from "./codes.js";
import { duration, iso, millis, percent, rate } from "./format.js";
import type { Instant, PollResult, PublisherStats } from "./receivers/types.js";

export interface Thresholds {
  /** Below this the bitrate is low (warning). NOALBS-style setups often use 800 kbps. */
  lowBitrateBps: number;
  /** Below this the bitrate has collapsed (critical): the picture is likely frozen. */
  collapseBitrateBps: number;
  /** SRT round-trip time at or above this is high (warning). */
  rttWarnMs: number;
  /** Share of packets lost on the way in (before resends) that counts as high (warning). */
  lossWarnRatio: number;
  /** Packets dropped as too late within the loss window that count as visible (warning). */
  dropWarnPackets: number;
  /** Share of packets dropped as too late that breaks the picture (critical). */
  dropCriticalRatio: number;
}

export interface SynthOptions {
  receiver: ReceiverKind;
  /** Stable sender id, 4 to 64 of [A-Za-z0-9_-]. A random value chosen once (spec 2.1). */
  sourceId: string;
  /** New for every process start. */
  boot: string;
  software?: string;
  /** How often a snapshot is published, ms. Sets valid_for_ms to twice this plus 2 s (spec 2). */
  intervalMs?: number;
  /** Stats unreadable or frozen for this long make everything unknown. */
  staleAfterMs?: number;
  /** How long the healthy state must hold before a finding is lowered or cleared. */
  holdMs?: number;
  /** How long a cleared finding stays in snapshots (at most 590 s; the spec removes them at 10 min). */
  keepClearedMs?: number;
  /** How long feed_stopped stays active after the feed ended. After that the stream is simply offline. */
  endedWindowMs?: number;
  /** The window packet loss is judged over. */
  lossWindowMs?: number;
  /** Bitrate is not judged in the first moments after a feed connects, while the encoder ramps up. */
  startGraceMs?: number;
  /** List the camera and the program sound as unknown in `checked`: a receiver can't see them. */
  blindSpots?: boolean;
  thresholds?: Partial<Thresholds>;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  lowBitrateBps: 800_000,
  collapseBitrateBps: 200_000,
  rttWarnMs: 1000,
  lossWarnRatio: 0.05,
  dropWarnPackets: 5,
  dropCriticalRatio: 0.05,
};

/** One point for a sparkline. Sent beside the snapshot, never inside it: raw statistics are out of scope for the format. */
export interface SamplePoint {
  t: number;
  bitrate_bps: number | null;
  rtt_ms: number | null;
  loss_ratio: number | null;
}

export interface StepResult {
  snapshot: Snapshot;
  point: SamplePoint;
  /** Whether the receiver's data is currently usable. */
  fresh: boolean;
}

type Level = 0 | 1 | 2; // none, warning, critical
const SEVERITY = ["info", "warning", "critical"] as const;

interface Verdict {
  level: Level;
  evidence: Evidence[];
  summary: string;
  confidence: "measured" | "likely";
  stillLive: boolean | null;
}

interface FindingState {
  code: LampCode;
  subject: { kind: string; id: string };
  status: "active" | "cleared" | "unknown";
  level: Level;
  sinceWall: number;
  sinceMono: number;
  asOfWall?: number;
  stillLive: boolean | null;
  evidence: Evidence[];
  summary: string;
  confidence?: "measured" | "likely";
  recovery?: { by: "guide" };
  worsened: number;
  healthySinceMono?: number;
  lowerSinceMono?: number;
}

interface LossEntry {
  monoMs: number;
  received: number;
  lost: number;
  dropped: number;
  estimated: boolean;
  windowMs: number;
}

type LiveState = "live" | "not_live" | "unknown";

const TRANSPORT_CODES: LampCode[] = [CODE.LOW_BITRATE, CODE.PACKET_LOSS, CODE.HIGH_RTT];

function stoppedSummary(downMs: number): string {
  const when = downMs < 5000 ? "just stopped reaching the receiver" : `stopped reaching the receiver ${duration(downMs)} ago`;
  return `The feed ${when}. If that wasn't on purpose, check the encoder and its connection.`;
}

function round(value: number, digits = 0): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export class Synthesizer {
  readonly options: Required<Omit<SynthOptions, "thresholds" | "software">> & { software: string };
  readonly thresholds: Thresholds;
  readonly validForMs: number;

  private seq = 0;
  private readonly findings = new Map<LampCode, FindingState>();
  private live: LiveState = "unknown";
  private liveSinceWall: number | null = null;
  private liveSinceMono: number | undefined;
  /** The last state the receiver's data showed, kept through a stale spell. */
  private lastFreshLive: "live" | "not_live" | undefined;
  private lastFreshWall: number | undefined;
  private lastFreshMono: number | undefined;
  private lastPublisherWall: number | undefined;
  private stoppedAtWall: number | undefined;
  private stoppedAtMono: number | undefined;
  private liveForMsAtStop = 0;
  private offlineSinceWall: number | null = null;
  private staleSinceWall: number | undefined;
  private staleSinceMono: number | undefined;
  private lastFailure: { failure: Failure; httpStatus?: number } | undefined;
  private clockValue: number | undefined;
  private clockChangedMono: number | undefined;
  private loss: LossEntry[] = [];

  constructor(options: SynthOptions) {
    this.options = {
      receiver: options.receiver,
      sourceId: options.sourceId,
      boot: options.boot,
      software: options.software ?? "status-lamp/0.1.0",
      intervalMs: options.intervalMs ?? 2000,
      staleAfterMs: options.staleAfterMs ?? 6000,
      holdMs: options.holdMs ?? 10_000,
      keepClearedMs: Math.min(options.keepClearedMs ?? 300_000, 590_000),
      endedWindowMs: options.endedWindowMs ?? 600_000,
      lossWindowMs: options.lossWindowMs ?? 10_000,
      startGraceMs: options.startGraceMs ?? 4000,
      blindSpots: options.blindSpots ?? true,
    };
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(options.sourceId)) throw new Error("sourceId must be 4 to 64 of [A-Za-z0-9_-]");
    if (!/^\S{1,64}$/.test(options.boot)) throw new Error("boot must be 1 to 64 characters without spaces");
    this.validForMs = Math.min(600_000, Math.max(1000, 2 * this.options.intervalMs + 2000));
  }

  /** Feed one poll result; get the snapshot to publish. */
  step(result: PollResult, at: Instant): StepResult {
    let fresh = false;
    let publisher: PublisherStats | null = null;
    if (result.ok) {
      const clock = result.sample.clock;
      const frozen =
        result.sample.publisher !== null &&
        clock !== undefined &&
        clock === this.clockValue &&
        this.clockChangedMono !== undefined;
      if (clock !== undefined && clock !== this.clockValue) {
        this.clockValue = clock;
        this.clockChangedMono = at.monoMs;
      }
      if (frozen) {
        this.lastFailure = { failure: "frozen" };
      } else {
        fresh = true;
        publisher = result.sample.publisher;
      }
    } else {
      this.lastFailure = result.httpStatus === undefined ? { failure: result.failure } : { failure: result.failure, httpStatus: result.httpStatus };
    }

    if (fresh) {
      this.onFresh(publisher, at);
    } else {
      const age = this.lastFreshMono === undefined ? Infinity : at.monoMs - this.lastFreshMono;
      if (age >= this.options.staleAfterMs) this.onStale(at);
    }
    this.expire(at);
    return { snapshot: this.build(at), point: this.point(at, fresh ? publisher : null), fresh: this.staleSinceMono === undefined };
  }

  // ------------------------------------------------------------------
  // Fresh data

  private onFresh(publisher: PublisherStats | null, at: Instant): void {
    if (this.staleSinceMono !== undefined) this.leaveStale(at);
    this.lastFreshWall = at.wallMs;
    this.lastFreshMono = at.monoMs;

    if (publisher === null) {
      this.loss = [];
      for (const code of TRANSPORT_CODES) this.clear(code, at, false);
      if (this.lastFreshLive === "live") {
        this.feedStopped(at);
      } else if (this.live !== "not_live") {
        // Offline before, and still offline after a stale spell: keep the time it went offline.
        this.setLive("not_live", this.lastFreshLive === "not_live" ? this.offlineSinceWall : null);
      }
      this.lastFreshLive = "not_live";
      const stopped = this.findings.get(CODE.FEED_STOPPED);
      if (stopped && stopped.status !== "cleared" && this.stoppedAtMono !== undefined) {
        if (stopped.status === "unknown") {
          stopped.status = "active";
          stopped.sinceWall = at.wallMs;
          stopped.sinceMono = at.monoMs;
          stopped.stillLive = false;
        }
        const down = at.monoMs - this.stoppedAtMono;
        stopped.asOfWall = at.wallMs;
        stopped.evidence = this.stoppedEvidence(down);
        stopped.summary = stoppedSummary(down);
      }
      return;
    }

    this.lastPublisherWall = at.wallMs;
    if (this.live !== "live") {
      const connected = publisher.connectedMs;
      const since = connected !== undefined && connected >= 0 ? at.wallMs - connected : at.wallMs;
      this.setLive("live", since);
      this.liveSinceMono = at.monoMs - (connected ?? 0);
      const stopped = this.findings.get(CODE.FEED_STOPPED);
      if (stopped && stopped.status !== "cleared" && this.stoppedAtMono !== undefined) {
        const gap = at.monoMs - this.stoppedAtMono;
        stopped.status = "cleared";
        stopped.sinceWall = at.wallMs;
        stopped.sinceMono = at.monoMs;
        stopped.asOfWall = at.wallMs;
        stopped.stillLive = true;
        stopped.evidence = [{ key: EVIDENCE.GAP_MS, value: Math.round(gap), unit: "ms" }];
        stopped.summary = `The feed is back after a ${duration(gap)} gap.`;
      }
    }
    this.lastFreshLive = "live";
    this.stoppedAtMono = undefined;
    this.stoppedAtWall = undefined;

    const connectedFor = publisher.connectedMs ?? at.monoMs - (this.liveSinceMono ?? at.monoMs);
    this.judge(CODE.LOW_BITRATE, this.bitrateVerdict(publisher, connectedFor), at);
    this.judge(CODE.PACKET_LOSS, this.lossVerdict(publisher, at), at);
    this.judge(CODE.HIGH_RTT, this.rttVerdict(publisher), at);
  }

  private feedStopped(at: Instant): void {
    const liveFor = this.liveSinceMono === undefined ? 0 : Math.max(0, at.monoMs - this.liveSinceMono);
    this.liveForMsAtStop = liveFor;
    this.setLive("not_live", at.wallMs);
    this.liveSinceMono = undefined;
    this.stoppedAtWall = at.wallMs;
    this.stoppedAtMono = at.monoMs;
    const previous = this.findings.get(CODE.FEED_STOPPED);
    this.findings.set(CODE.FEED_STOPPED, {
      code: CODE.FEED_STOPPED,
      subject: { ...SUBJECT.feed },
      status: "active",
      level: 1,
      sinceWall: at.wallMs,
      sinceMono: at.monoMs,
      asOfWall: at.wallMs,
      stillLive: false,
      evidence: this.stoppedEvidence(0),
      summary: stoppedSummary(0),
      confidence: "measured",
      recovery: { by: "guide" },
      worsened: (previous?.worsened ?? 0) + 1,
    });
  }

  private stoppedEvidence(downMs: number): Evidence[] {
    return [
      { key: EVIDENCE.DOWN_MS, value: Math.round(downMs), unit: "ms" },
      { key: EVIDENCE.LIVE_MS, value: Math.round(this.liveForMsAtStop), unit: "ms" },
    ];
  }

  private bitrateVerdict(publisher: PublisherStats, connectedFor: number): Verdict | undefined {
    const bps = publisher.bitrateBps;
    if (bps === undefined || connectedFor < this.options.startGraceMs) return undefined;
    const { lowBitrateBps: low, collapseBitrateBps: collapse } = this.thresholds;
    const level: Level = bps < collapse ? 2 : bps < low ? 1 : 0;
    const floor = level === 2 ? collapse : low;
    const evidence: Evidence[] = [
      { key: EVIDENCE.BITRATE, value: Math.round(bps), unit: "bit/s" },
      { key: EVIDENCE.BITRATE_FLOOR, value: floor, unit: "bit/s" },
    ];
    let summary: string;
    let stillLive: boolean | null = true;
    if (level === 2 && bps === 0) {
      summary = "The feed is connected but nothing is arriving. Viewers likely see a frozen picture.";
      stillLive = null;
    } else if (level === 2) {
      summary = `Bitrate collapsed to ${rate(bps)}. Still connected; viewers likely see a frozen picture.`;
    } else {
      summary = `Bitrate is low: ${rate(bps)} (floor ${rate(low)}). Still live; viewers may see a blocky picture.`;
    }
    return { level, evidence, summary, confidence: "measured", stillLive };
  }

  private lossVerdict(publisher: PublisherStats, at: Instant): Verdict | undefined {
    const { lostPackets: lost, droppedPackets: dropped, receivedPackets: received, windowMs } = publisher;
    if (lost === undefined || dropped === undefined || received === undefined || windowMs === undefined) {
      return undefined;
    }
    this.loss.push({ monoMs: at.monoMs, received, lost, dropped, estimated: publisher.packetsEstimated === true, windowMs });
    const start = at.monoMs - this.options.lossWindowMs;
    this.loss = this.loss.filter((entry) => entry.monoMs > start);
    let sumReceived = 0;
    let sumLost = 0;
    let sumDropped = 0;
    let span = 0;
    let estimated = false;
    for (const entry of this.loss) {
      sumReceived += entry.received;
      sumLost += entry.lost;
      sumDropped += entry.dropped;
      span += entry.windowMs;
      estimated ||= entry.estimated;
    }
    const total = Math.max(1, sumReceived + sumLost);
    const lossRatio = sumLost / total;
    const dropRatio = sumDropped / total;
    const t = this.thresholds;
    const level: Level = dropRatio >= t.dropCriticalRatio ? 2 : lossRatio >= t.lossWarnRatio || sumDropped >= t.dropWarnPackets ? 1 : 0;
    const window = Math.round(Math.min(span, this.options.lossWindowMs));
    const evidence: Evidence[] = [
      { key: EVIDENCE.LOSS_RATIO, value: round(lossRatio, 4), window_ms: window },
      { key: EVIDENCE.LOST_PACKETS, value: sumLost, unit: "count", window_ms: window },
      { key: EVIDENCE.DROPPED_PACKETS, value: sumDropped, unit: "count", window_ms: window },
    ];
    const late = sumDropped > 0 ? `, ${sumDropped} too late to use` : "";
    const summary =
      level === 2
        ? `${percent(dropRatio)} of packets arrive too late to use. Still connected; the picture is breaking up.`
        : `${percent(lossRatio)} of packets lost on the way in${late}. Still live; viewers may see glitches.`;
    return { level, evidence, summary, confidence: estimated ? "likely" : "measured", stillLive: true };
  }

  private rttVerdict(publisher: PublisherStats): Verdict | undefined {
    const rtt = publisher.rttMs;
    if (rtt === undefined) return undefined;
    const level: Level = rtt >= this.thresholds.rttWarnMs ? 1 : 0;
    const evidence: Evidence[] = [{ key: EVIDENCE.RTT, value: round(rtt, 1), unit: "ms" }];
    if (publisher.latencyMs !== undefined) evidence.push({ key: EVIDENCE.LATENCY, value: round(publisher.latencyMs), unit: "ms" });
    const summary = `Round trip to the encoder is ${millis(rtt)} (warn at ${millis(this.thresholds.rttWarnMs)}). Still live; the picture may stutter.`;
    return { level, evidence, summary, confidence: "measured", stillLive: true };
  }

  /** Apply a rule's verdict: worse at once, better after a hold. */
  private judge(code: LampCode, verdict: Verdict | undefined, at: Instant): void {
    if (verdict === undefined) return;
    const existing = this.findings.get(code);
    const hold = this.options.holdMs;
    if (verdict.level > 0) {
      if (!existing || existing.status !== "active") {
        const worse = !existing || existing.status === "cleared" || verdict.level > existing.level;
        this.findings.set(code, {
          code,
          subject: { ...SUBJECT.ingest },
          status: "active",
          level: verdict.level,
          sinceWall: at.wallMs,
          sinceMono: at.monoMs,
          asOfWall: at.wallMs,
          stillLive: verdict.stillLive,
          evidence: verdict.evidence,
          summary: verdict.summary,
          confidence: verdict.confidence,
          worsened: (existing?.worsened ?? 0) + (worse ? 1 : 0),
        });
        return;
      }
      existing.healthySinceMono = undefined;
      if (verdict.level > existing.level) {
        existing.level = verdict.level;
        existing.worsened += 1;
        existing.lowerSinceMono = undefined;
      } else if (verdict.level < existing.level) {
        existing.lowerSinceMono ??= at.monoMs;
        if (at.monoMs - existing.lowerSinceMono >= hold) {
          existing.level = verdict.level;
          existing.lowerSinceMono = undefined;
        } else {
          // Keep the worse picture (and its numbers) until the better one has held.
          existing.asOfWall = at.wallMs;
          return;
        }
      } else {
        existing.lowerSinceMono = undefined;
      }
      existing.asOfWall = at.wallMs;
      existing.stillLive = verdict.stillLive;
      existing.evidence = verdict.evidence;
      existing.summary = verdict.summary;
      existing.confidence = verdict.confidence;
      return;
    }
    if (!existing) return;
    if (existing.status === "unknown") {
      this.clear(code, at, true);
      return;
    }
    if (existing.status !== "active") return;
    existing.healthySinceMono ??= at.monoMs;
    if (at.monoMs - existing.healthySinceMono >= hold) this.clear(code, at, true);
  }

  private clear(code: LampCode, at: Instant, stillLive: boolean): void {
    const existing = this.findings.get(code);
    if (!existing || existing.status === "cleared") return;
    existing.status = "cleared";
    existing.sinceWall = at.wallMs;
    existing.sinceMono = at.monoMs;
    existing.stillLive = stillLive;
    existing.healthySinceMono = undefined;
    existing.lowerSinceMono = undefined;
    existing.summary = this.clearedSummary(code, stillLive);
  }

  private clearedSummary(code: LampCode, stillLive: boolean): string {
    if (!stillLive && code !== CODE.FEED_STOPPED) return "Ended when the feed stopped.";
    switch (code) {
      case CODE.LOW_BITRATE:
        return `Bitrate is back above ${rate(this.thresholds.lowBitrateBps)}.`;
      case CODE.PACKET_LOSS:
        return "Packet loss is back to normal.";
      case CODE.HIGH_RTT:
        return "Round-trip time is back to normal.";
      default:
        return "Back to normal.";
    }
  }

  // ------------------------------------------------------------------
  // Stale data: unknown, never fine

  private onStale(at: Instant): void {
    const failure = this.lastFailure ?? { failure: "timeout" as Failure };
    if (this.staleSinceMono === undefined) {
      this.staleSinceWall = at.wallMs;
      this.staleSinceMono = at.monoMs;
      this.setLive("unknown", this.lastFreshMono === undefined ? null : at.wallMs);
      for (const finding of this.findings.values()) {
        if (finding.status !== "active") continue;
        finding.status = "unknown";
        finding.sinceWall = at.wallMs;
        finding.sinceMono = at.monoMs;
        finding.stillLive = null;
        finding.healthySinceMono = undefined;
        finding.lowerSinceMono = undefined;
      }
      const previous = this.findings.get(CODE.STATS_STALE);
      this.findings.set(CODE.STATS_STALE, {
        code: CODE.STATS_STALE,
        subject: { ...SUBJECT.receiver },
        status: "active",
        level: 1,
        sinceWall: at.wallMs,
        sinceMono: at.monoMs,
        stillLive: null,
        evidence: [],
        summary: "",
        confidence: "measured",
        recovery: { by: "guide" },
        worsened: (previous?.worsened ?? 0) + 1,
      });
    }
    const stale = this.findings.get(CODE.STATS_STALE)!;
    const staleMs = this.lastFreshMono === undefined ? at.monoMs - this.staleSinceMono! : at.monoMs - this.lastFreshMono;
    stale.asOfWall = at.wallMs;
    stale.evidence = [
      { key: EVIDENCE.FAILURE, value: failure.failure },
      { key: EVIDENCE.STALE_MS, value: Math.round(staleMs), unit: "ms" },
    ];
    if (failure.httpStatus !== undefined) stale.evidence.push({ key: EVIDENCE.HTTP_STATUS, value: failure.httpStatus });
    stale.summary = this.lastFreshMono === undefined
      ? "Can't read the receiver's stats yet. Can't tell whether the stream is live."
      : `The receiver's stats stopped updating ${duration(staleMs)} ago. Can't tell whether the stream is live.`;
    for (const finding of this.findings.values()) {
      if (finding.status === "unknown") finding.summary = this.unknownSummary(finding.code);
    }
  }

  private unknownSummary(code: LampCode): string {
    switch (code) {
      case CODE.FEED_STOPPED:
        return "The feed had stopped. Whether it is back can't be checked while the receiver's stats are stale.";
      default:
        return "Can't check this while the receiver's stats are stale. It may still hold.";
    }
  }

  private leaveStale(at: Instant): void {
    const stale = this.findings.get(CODE.STATS_STALE);
    if (stale && stale.status === "active") {
      const spell = at.monoMs - (this.staleSinceMono ?? at.monoMs);
      stale.status = "cleared";
      stale.sinceWall = at.wallMs;
      stale.sinceMono = at.monoMs;
      stale.asOfWall = at.wallMs;
      stale.evidence = stale.evidence.filter((item) => item.key !== EVIDENCE.STALE_MS);
      stale.evidence.push({ key: EVIDENCE.STALE_MS, value: Math.round(spell), unit: "ms" });
      stale.summary = `The receiver's stats are updating again after ${duration(spell)}.`;
      stale.stillLive = null;
    }
    this.staleSinceWall = undefined;
    this.staleSinceMono = undefined;
  }

  // ------------------------------------------------------------------

  private setLive(state: LiveState, sinceWall: number | null): void {
    if (this.live === state) return;
    this.live = state;
    this.liveSinceWall = sinceWall;
    if (state === "not_live") this.offlineSinceWall = sinceWall;
  }

  private expire(at: Instant): void {
    for (const [code, finding] of this.findings) {
      if (finding.status === "cleared" && at.monoMs - finding.sinceMono >= this.options.keepClearedMs) {
        this.findings.delete(code);
      }
    }
    const stopped = this.findings.get(CODE.FEED_STOPPED);
    if (
      stopped &&
      stopped.status !== "cleared" &&
      this.stoppedAtMono !== undefined &&
      at.monoMs - this.stoppedAtMono >= this.options.endedWindowMs
    ) {
      // The show is over: no longer an incident, just offline since then.
      this.findings.delete(CODE.FEED_STOPPED);
    }
  }

  private point(at: Instant, publisher: PublisherStats | null): SamplePoint {
    const recent = this.loss.length ? this.loss : [];
    let received = 0;
    let lost = 0;
    for (const entry of recent) {
      received += entry.received;
      lost += entry.lost;
    }
    return {
      t: at.wallMs,
      bitrate_bps: publisher?.bitrateBps ?? null,
      rtt_ms: publisher?.rttMs ?? null,
      loss_ratio: publisher && recent.length ? round(lost / Math.max(1, received + lost), 4) : null,
    };
  }

  private build(at: Instant): Snapshot {
    const now = at.wallMs;
    const clamp = (t: number): string => iso(Math.min(t, now));
    const liveState = this.live;
    const findings: Finding[] = [];
    for (const state of this.findings.values()) {
      if (state.status === "cleared" && now - Math.min(state.sinceWall, now) > this.options.keepClearedMs) continue;
      let stillLive = state.stillLive;
      if (liveState === "not_live" && stillLive === true) stillLive = null;
      const finding: Finding = {
        code: state.code,
        subject: { ...state.subject },
        status: state.status,
        severity: SEVERITY[state.level === 0 ? 1 : state.level],
        since: clamp(state.sinceWall),
        still_live: stillLive,
      };
      if (state.confidence) finding.confidence = state.confidence;
      if (state.asOfWall !== undefined) finding.as_of = clamp(state.asOfWall);
      if (state.evidence.length) finding.evidence = state.evidence.map((item) => ({ ...item }));
      if (state.recovery) finding.recovery = { ...state.recovery };
      finding.worsened = state.worsened;
      finding.summary = state.summary.slice(0, 160);
      findings.push(finding);
    }

    const active = (code: LampCode) => this.findings.get(code)?.status === "active";
    const stale = this.staleSinceMono !== undefined;
    const freshAsOf = this.lastFreshWall === undefined ? null : clamp(this.lastFreshWall);
    const publisherAsOf = this.lastPublisherWall === undefined ? null : clamp(this.lastPublisherWall);
    const checked: Snapshot["checked"] = [
      { subject: { ...SUBJECT.receiver }, state: active(CODE.STATS_STALE) ? "finding" : stale ? "unknown" : "fine", as_of: freshAsOf },
    ];
    if (stale || liveState !== "live") {
      checked.push({ subject: { ...SUBJECT.ingest }, state: "unknown", as_of: publisherAsOf });
    } else {
      const transportFinding = TRANSPORT_CODES.some(active);
      checked.push({ subject: { ...SUBJECT.ingest }, state: transportFinding ? "finding" : "fine", as_of: publisherAsOf });
    }
    checked.push({
      subject: { ...SUBJECT.feed },
      state: stale ? "unknown" : active(CODE.FEED_STOPPED) ? "finding" : "fine",
      as_of: freshAsOf,
    });
    if (this.options.blindSpots) {
      checked.push({ subject: { ...SUBJECT.camera }, state: "unknown", as_of: null });
      checked.push({ subject: { ...SUBJECT.sound }, state: "unknown", as_of: null });
    }

    const snapshot: Snapshot = {
      format: "stream-status",
      v: 0,
      source: { id: this.options.sourceId, boot: this.options.boot, seq: this.seq, software: this.options.software },
      generated: iso(now),
      valid_for_ms: this.validForMs,
      live: { state: liveState, since: this.liveSinceWall === null ? null : clamp(this.liveSinceWall) },
      findings,
      checked,
    };
    (snapshot as Record<string, unknown>)[RECEIVER_FIELD] = this.options.receiver;
    this.seq += 1;
    return snapshot;
  }
}
