// What every receiver adapter hands to the synthesizer: one normalised sample
// per poll. Adapters only translate; they never judge good or bad.
import type { Failure, ReceiverKind } from "../codes.js";

/** A moment on two clocks: wall time for timestamps, monotonic time for durations. */
export interface Instant {
  wallMs: number;
  monoMs: number;
}

/** One HTTP response as the poller saw it. */
export interface Fetched {
  status: number;
  text: string;
}

/** Numbers about the incoming feed. Every field is optional: absent means the receiver doesn't say. */
export interface PublisherStats {
  /** Bits per second arriving at the receiver. `undefined` until a rate can be computed. */
  bitrateBps?: number;
  /** SRT round-trip time, milliseconds. */
  rttMs?: number;
  /** Configured SRT receive latency, milliseconds. */
  latencyMs?: number;
  /** Packets reported lost during `windowMs` (SRT ARQ usually resends them). */
  lostPackets?: number;
  /** Packets dropped during `windowMs`: they came too late and never reached the picture. */
  droppedPackets?: number;
  /** Packets received during `windowMs`. */
  receivedPackets?: number;
  /** True when `receivedPackets` is estimated from the rate rather than counted. */
  packetsEstimated?: boolean;
  /** The window the packet counts cover, milliseconds. */
  windowMs?: number;
  /** How long the receiver says this publisher has been connected, milliseconds. */
  connectedMs?: number;
}

/** A successfully read and parsed stats response. */
export interface ReceiverSample {
  /** The selected feed, or null when the receiver has no publisher for it. */
  publisher: PublisherStats | null;
  /**
   * A value from the receiver that moves while its statistics are live (an
   * uptime counter). When it stops moving the stats are frozen, and the
   * synthesizer treats them as stale. Absent when the receiver has none.
   */
  clock?: number;
}

/** The result of one poll. */
export type PollResult =
  | { ok: true; sample: ReceiverSample }
  | { ok: false; failure: Failure; httpStatus?: number; detail?: string };

/**
 * A receiver adapter: which URLs to read each poll and how to turn the
 * responses into a sample. Adapters keep the little state they need to turn
 * byte counters into rates.
 */
export interface ReceiverAdapter {
  readonly kind: ReceiverKind;
  /** The URL paths to request, relative to the configured base URL. */
  paths(): string[];
  /**
   * Turn the responses into a sample. `at` is when the poll was made; the
   * monotonic part is for computing rates.
   */
  parse(responses: Map<string, Fetched>, at: Instant): PollResult;
}

/** Raised by payload parsers for a response that isn't what the receiver sends. */
export class PayloadError extends Error {
  readonly failure: Failure;
  constructor(message: string, failure: Failure = "bad_payload") {
    super(message);
    this.failure = failure;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A finite, non-negative number, or undefined. */
export function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)) && Number(value) >= 0) {
    return Number(value);
  }
  return undefined;
}

/**
 * Pick the stream to follow. With a name, match it exactly, or as the last
 * path segment(s) ("feed1" matches "publish/live/feed1"). Without one, take
 * the only candidate. Several candidates and no name is ambiguous: the bridge
 * then says unknown rather than guess.
 */
export function selectStream<T>(entries: Array<[string, T]>, wanted: string | undefined): [string, T] | null {
  if (wanted !== undefined && wanted !== "") {
    const exact = entries.find(([name]) => name === wanted);
    if (exact) return exact;
    const suffix = entries.filter(([name]) => name.endsWith(`/${wanted}`));
    if (suffix.length === 1) return suffix[0]!;
    if (suffix.length > 1) throw new PayloadError("several streams match the configured name", "ambiguous");
    return null;
  }
  if (entries.length === 0) return null;
  if (entries.length === 1) return entries[0]!;
  throw new PayloadError(`${entries.length} streams at the receiver and none configured`, "ambiguous");
}
