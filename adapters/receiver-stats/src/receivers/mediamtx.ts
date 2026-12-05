// MediaMTX control API (port 9997 by default):
//
//   GET /v3/paths/list       { "itemCount", "pageCount", "items": [Path] }
//   GET /v3/srtconns/list    { "itemCount", "pageCount", "items": [SRTConn] }   (v1.x releases)
//   GET /v3/srt/conns/list   the same list on newer releases
//
// Path fields differ between releases: older ones have `ready`, `readyTime`
// and `bytesReceived`; newer ones add `online`, `onlineTime` and
// `inboundBytes` and mark the old names deprecated. Both are read here.
// SRTConn counters (`packetsReceived`, `packetsReceivedLoss`,
// `packetsReceivedDrop`, `bytesReceived`) are totals since the connection
// started, so rates come from the difference between two polls. `msRTT` and
// `msReceiveTsbPdDelay` are instant values in milliseconds.
import { PayloadError, isRecord, num, selectStream } from "./types.js";
import type { Fetched, Instant, PollResult, PublisherStats, ReceiverAdapter, ReceiverSample } from "./types.js";

export const PATHS_LIST = "/v3/paths/list";
export const SRT_CONNS_LIST = ["/v3/srtconns/list", "/v3/srt/conns/list"] as const;

export interface MediaMtxOptions {
  /** The path name, e.g. "live/feed1". Optional when one path is online. */
  stream?: string;
  /**
   * Rates come from the difference between two polls. When polls are further
   * apart than this (the API was down for a while), the average would hide
   * what happened, so the rate is skipped once and counting starts again.
   */
  maxRateWindowMs?: number;
}

interface Counter {
  key: string;
  monoMs: number;
  bytes: number;
}

interface SrtCounter {
  id: string;
  monoMs: number;
  received: number;
  lost: number;
  dropped: number;
}

function listItems(body: unknown): Record<string, unknown>[] {
  if (!isRecord(body) || !Array.isArray(body.items)) throw new PayloadError("not a MediaMTX list (no items array)");
  return body.items.filter(isRecord);
}

function isOnline(path: Record<string, unknown>): boolean {
  if (typeof path.online === "boolean") return path.online;
  return path.ready === true;
}

function sourceOf(path: Record<string, unknown>): { type?: string; id?: string } {
  const source = isRecord(path.source) ? path.source : {};
  const result: { type?: string; id?: string } = {};
  if (typeof source.type === "string") result.type = source.type;
  if (typeof source.id === "string") result.id = source.id;
  return result;
}

export class MediaMtxAdapter implements ReceiverAdapter {
  readonly kind = "mediamtx" as const;
  private readonly stream: string | undefined;
  /** Which SRT list path this server answers; null once neither exists. */
  private srtPath: string | null = SRT_CONNS_LIST[0];
  private srtTried = 0;
  private bytes: Counter | undefined;
  private srt: SrtCounter | undefined;
  private readonly maxWindow: number;

  constructor(options: MediaMtxOptions = {}) {
    this.stream = options.stream;
    this.maxWindow = options.maxRateWindowMs ?? 10_000;
  }

  paths(): string[] {
    return this.srtPath === null ? [PATHS_LIST] : [PATHS_LIST, this.srtPath];
  }

  parse(responses: Map<string, Fetched>, at: Instant): PollResult {
    const list = responses.get(PATHS_LIST);
    if (list === undefined) return { ok: false, failure: "refused" };
    if (list.status !== 200) return { ok: false, failure: "http_error", httpStatus: list.status };
    let conns: Record<string, unknown>[] | undefined;
    if (this.srtPath !== null) {
      const srt = responses.get(this.srtPath);
      if (srt?.status === 404) {
        // Older and newer releases name the list differently; try the other once.
        this.srtTried += 1;
        this.srtPath = this.srtTried < SRT_CONNS_LIST.length ? SRT_CONNS_LIST[this.srtTried]! : null;
      } else if (srt?.status === 200) {
        try {
          conns = listItems(JSON.parse(srt.text));
        } catch {
          conns = undefined; // SRT numbers are extra; a bad SRT list doesn't hide the path stats
        }
      }
    }
    try {
      return { ok: true, sample: this.sample(JSON.parse(list.text), conns, at) };
    } catch (error) {
      if (error instanceof PayloadError) return { ok: false, failure: error.failure, detail: error.message };
      return { ok: false, failure: "bad_payload", detail: "not JSON" };
    }
  }

  private sample(body: unknown, conns: Record<string, unknown>[] | undefined, at: Instant): ReceiverSample {
    const items = listItems(body);
    const named = items
      .filter((item) => typeof item.name === "string")
      .map((item): [string, Record<string, unknown>] => [item.name as string, item]);
    const wanted = this.stream;
    const candidates = wanted ? named : named.filter(([, item]) => isOnline(item));
    const picked = selectStream(candidates, wanted);
    if (picked === null || !isOnline(picked[1])) {
      this.bytes = undefined;
      this.srt = undefined;
      return { publisher: null };
    }
    const [name, path] = picked;
    const source = sourceOf(path);
    const publisher: PublisherStats = {};

    const bytes = num(path.inboundBytes) ?? num(path.bytesReceived);
    const key = `${name}\u0000${source.id ?? ""}`;
    if (bytes !== undefined) {
      const previous = this.bytes;
      const window = previous ? at.monoMs - previous.monoMs : 0;
      if (previous && previous.key === key && bytes >= previous.bytes && window > 0 && window <= this.maxWindow) {
        publisher.bitrateBps = Math.round(((bytes - previous.bytes) * 8 * 1000) / (at.monoMs - previous.monoMs));
      }
      this.bytes = { key, monoMs: at.monoMs, bytes };
    }

    const since = typeof path.onlineTime === "string" ? path.onlineTime : path.readyTime;
    if (typeof since === "string") {
      const started = Date.parse(since);
      if (Number.isFinite(started) && started <= at.wallMs) publisher.connectedMs = at.wallMs - started;
    }

    if (conns !== undefined && source.type === "srtConn") {
      const conn =
        conns.find((item) => source.id !== undefined && item.id === source.id) ??
        conns.find((item) => item.path === name && item.state === "publish");
      if (conn) this.readSrt(conn, publisher, at.monoMs);
      else this.srt = undefined;
    } else {
      this.srt = undefined;
    }
    return { publisher };
  }

  private readSrt(conn: Record<string, unknown>, publisher: PublisherStats, monoMs: number): void {
    const rtt = num(conn.msRTT);
    if (rtt !== undefined) publisher.rttMs = rtt;
    const latency = num(conn.msReceiveTsbPdDelay);
    if (latency !== undefined && latency > 0) publisher.latencyMs = latency;
    const id = typeof conn.id === "string" ? conn.id : "";
    const received = num(conn.packetsReceived);
    const lost = num(conn.packetsReceivedLoss);
    const dropped = num(conn.packetsReceivedDrop);
    if (received === undefined || lost === undefined || dropped === undefined) {
      this.srt = undefined;
      return;
    }
    const previous = this.srt;
    if (
      previous &&
      previous.id === id &&
      monoMs > previous.monoMs &&
      monoMs - previous.monoMs <= this.maxWindow &&
      received >= previous.received &&
      lost >= previous.lost &&
      dropped >= previous.dropped
    ) {
      publisher.receivedPackets = received - previous.received;
      publisher.lostPackets = lost - previous.lost;
      publisher.droppedPackets = dropped - previous.dropped;
      publisher.windowMs = Math.round(monoMs - previous.monoMs);
    }
    this.srt = { id, monoMs, received, lost, dropped };
  }
}
