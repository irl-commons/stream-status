// The finding codes and evidence keys this adapter publishes.
//
// The v0 registry (codes/v0.json) has no codes yet for what an ingest server
// sees, so these use the owner prefix the spec reserves for that
// (`x_<owner>.<area>.<condition>`, spec section 5). Each one names what was
// observed at the receiver, not a guessed cause. They are candidates for the
// shared registry once a second app could use them; see the README.

/** Owner token for codes, evidence keys and extension fields. */
export const OWNER = "statuslamp";

export const CODE = {
  /** The bitrate arriving at the receiver is below the floor. Severity rises to critical when it collapses. */
  LOW_BITRATE: "x_statuslamp.transport.low_bitrate",
  /** SRT reports packets lost on the way in, or dropped because they arrived too late. */
  PACKET_LOSS: "x_statuslamp.transport.packet_loss",
  /** SRT round-trip time between the encoder and the receiver is high. */
  HIGH_RTT: "x_statuslamp.transport.high_rtt",
  /** The feed was reaching the receiver and stopped. */
  FEED_STOPPED: "x_statuslamp.stream.feed_stopped",
  /** The receiver's statistics can't be read, or stopped moving. Everything else reads unknown meanwhile. */
  STATS_STALE: "x_statuslamp.relay.stats_stale",
} as const;

export type LampCode = (typeof CODE)[keyof typeof CODE];

export const EVIDENCE = {
  BITRATE: "x_statuslamp.transport.bitrate",
  BITRATE_FLOOR: "x_statuslamp.transport.bitrate_floor",
  RTT: "x_statuslamp.transport.rtt",
  LATENCY: "x_statuslamp.transport.latency",
  LOST_PACKETS: "x_statuslamp.transport.lost_packets",
  DROPPED_PACKETS: "x_statuslamp.transport.dropped_packets",
  LOSS_RATIO: "x_statuslamp.transport.loss_ratio",
  LIVE_MS: "x_statuslamp.stream.live_ms",
  DOWN_MS: "x_statuslamp.stream.down_ms",
  GAP_MS: "x_statuslamp.stream.gap_ms",
  STALE_MS: "x_statuslamp.relay.stale_ms",
  FAILURE: "x_statuslamp.relay.failure",
  HTTP_STATUS: "x_statuslamp.relay.http_status",
} as const;

/** Why the receiver's statistics couldn't be used. A fixed list, never free text (spec 3.3). */
export const FAILURES = ["timeout", "refused", "http_error", "bad_payload", "frozen", "ambiguous"] as const;
export type Failure = (typeof FAILURES)[number];

/** The parts this adapter reports on. Ids are fixed: never a stream name or key. */
export const SUBJECT = {
  receiver: { kind: "relay", id: "receiver" },
  ingest: { kind: "transport", id: "ingest" },
  feed: { kind: "stream", id: "feed" },
  // A receiver can't see these. Listing them as unknown lets a reader say so (spec 2.3).
  camera: { kind: "capture", id: "camera" },
  sound: { kind: "audio", id: "program" },
} as const;

/** Top-level extension field naming the receiver software the findings come from. */
export const RECEIVER_FIELD = "x_statuslamp_receiver";
export const RECEIVERS = ["sls", "mediamtx", "nginx_rtmp"] as const;
export type ReceiverKind = (typeof RECEIVERS)[number];

export const RECEIVER_NAMES: Record<ReceiverKind, string> = {
  sls: "SRT Live Server",
  mediamtx: "MediaMTX",
  nginx_rtmp: "nginx-rtmp",
};
