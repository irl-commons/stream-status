// SRT Live Server (the irlserver fork NOALBS reads): GET /stats on the HTTP
// port (8181 by default).
//
//   { "status": "ok",
//     "publishers": { "publish/live/feed1": { "bitrate": 4805, "rtt": 21.6,
//        "pktRcvLoss": 0, "pktRcvDrop": 0, "mbpsRecvRate": 4.81,
//        "uptime": 120, "latency": 2000, ... } } }
//
// Units, from the server source: `bitrate` kbps, `rtt` and `latency` ms,
// `uptime` s. `pktRcvLoss`, `pktRcvDrop`, `bytesRcv*` and `mbpsRecvRate` are
// interval values: they cover the time since the previous stats request (by
// any client), so packet counts here are an estimate.
import { PayloadError, isRecord, num, selectStream } from "./types.js";
import type { Fetched, Instant, PollResult, PublisherStats, ReceiverAdapter, ReceiverSample } from "./types.js";

/** Bytes of payload in one SRT packet carrying MPEG-TS (7 x 188). */
const SRT_TS_PAYLOAD = 1316;

export interface SlsOptions {
  /** The publisher key, e.g. "publish/live/feed1", or its last part ("feed1"). Optional when there is one publisher. */
  stream?: string;
  /** The stats path; "/stats" by default. */
  path?: string;
}

/** Parse one /stats body into a sample. Pure apart from the window passed in. */
export function parseSlsStats(body: unknown, stream: string | undefined, windowMs: number | undefined): ReceiverSample {
  if (!isRecord(body)) throw new PayloadError("stats body is not a JSON object");
  if (body.status !== undefined && body.status !== "ok") throw new PayloadError("stats status is not ok", "http_error");
  const publishers = body.publishers ?? {};
  if (!isRecord(publishers)) throw new PayloadError("publishers is not an object");
  const entries = Object.entries(publishers).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]));
  const picked = selectStream(entries, stream);
  if (picked === null) return { publisher: null };
  const stat = picked[1];

  const publisher: PublisherStats = {};
  const kbps = num(stat.bitrate);
  const mbps = num(stat.mbpsRecvRate);
  if (kbps !== undefined) publisher.bitrateBps = Math.round(kbps * 1000);
  else if (mbps !== undefined) publisher.bitrateBps = Math.round(mbps * 1_000_000);
  const rtt = num(stat.rtt);
  if (rtt !== undefined) publisher.rttMs = rtt;
  const latency = num(stat.latency);
  if (latency !== undefined && latency > 0) publisher.latencyMs = latency;
  const uptime = num(stat.uptime);
  if (uptime !== undefined) publisher.connectedMs = Math.round(uptime * 1000);

  const lost = num(stat.pktRcvLoss);
  const dropped = num(stat.pktRcvDrop);
  if (windowMs !== undefined && windowMs > 0 && lost !== undefined && dropped !== undefined) {
    const rate = mbps ?? (kbps !== undefined ? kbps / 1000 : undefined);
    publisher.lostPackets = lost;
    publisher.droppedPackets = dropped;
    publisher.windowMs = Math.round(windowMs);
    if (rate !== undefined) {
      publisher.receivedPackets = Math.round(((rate * 1_000_000) / 8 / SRT_TS_PAYLOAD) * (windowMs / 1000));
      publisher.packetsEstimated = true;
    }
  }
  const sample: ReceiverSample = { publisher };
  if (uptime !== undefined) sample.clock = uptime;
  return sample;
}

export class SlsAdapter implements ReceiverAdapter {
  readonly kind = "sls" as const;
  private readonly stream: string | undefined;
  private readonly path: string;
  private lastMono: number | undefined;

  constructor(options: SlsOptions = {}) {
    this.stream = options.stream;
    this.path = options.path ?? "/stats";
  }

  paths(): string[] {
    return [this.path];
  }

  parse(responses: Map<string, Fetched>, at: Instant): PollResult {
    const monoMs = at.monoMs;
    const response = responses.get(this.path);
    if (response === undefined) return { ok: false, failure: "refused" };
    if (response.status !== 200) return { ok: false, failure: "http_error", httpStatus: response.status };
    const windowMs = this.lastMono === undefined ? undefined : monoMs - this.lastMono;
    this.lastMono = monoMs;
    try {
      return { ok: true, sample: parseSlsStats(JSON.parse(response.text), this.stream, windowMs) };
    } catch (error) {
      if (error instanceof PayloadError) return { ok: false, failure: error.failure, detail: error.message };
      return { ok: false, failure: "bad_payload", detail: "not JSON" };
    }
  }
}
