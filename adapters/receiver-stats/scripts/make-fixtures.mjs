// Writes the scenario fixtures in fixtures/{sls,mediamtx,nginx}/ from short
// timelines, so every poll carries the full payload a real receiver sends,
// with counters that add up from one poll to the next.
//
//   node scripts/make-fixtures.mjs           write the files
//   node scripts/make-fixtures.mjs --check   fail if a file is out of date
//
// Payload shapes follow the servers' own sources: irl-srt-server
// (SLSManager::create_json_stats_for_publisher), MediaMTX's OpenAPI document
// (v1.9 to v1.12 field names, and the current ones), and nginx-rtmp-module's
// ngx_rtmp_stat_module.c. Addresses use the documentation ranges of RFC 5737.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../fixtures/", import.meta.url));
const START = "2026-11-14T21:00:00.000Z";
const INTERVAL = 2000;
const SRT_PAYLOAD = 1316;

// ---------------------------------------------------------------------------
// Deterministic noise

function prng(seed) {
  let a = 0;
  for (const ch of seed) a = (Math.imul(a, 31) + ch.charCodeAt(0)) | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function uuid(rand) {
  const hex = () => Math.floor(rand() * 16).toString(16);
  const part = (n) => Array.from({ length: n }, hex).join("");
  return `${part(8)}-${part(4)}-4${part(3)}-a${part(3)}-${part(12)}`;
}

const iso = (ms) => new Date(ms).toISOString();
const r1 = (x) => Math.round(x * 10) / 10;
const r3 = (x) => Math.round(x * 1000) / 1000;

// ---------------------------------------------------------------------------
// Timelines. A phase lasts `for` ms and has one of:
//   feed: null                 receiver answers, no publisher
//   feed: { kbps, rtt, loss, drop }   a publisher; loss/drop are shares of packets
//   fail: "timeout" | "refused" | { status, text } | "garbage"
//   frozen: true               the receiver repeats its last answer verbatim

const HEALTHY = { kbps: 5000, rtt: 48, loss: 0.002, drop: 0 };

function expand(phases) {
  const steps = [];
  let t = 0;
  for (const phase of phases) {
    const end = t + phase.for;
    for (; t < end; t += INTERVAL) steps.push({ t, phase });
  }
  return steps;
}

// ---------------------------------------------------------------------------
// Receivers. Each keeps counters across steps and renders one poll.

class Sls {
  static paths = ["/stats"];
  constructor(rand, opts) {
    this.rand = rand;
    this.key = opts.key ?? "publish/live/feed1";
    this.uptime = 0;
    this.nak = 0;
    this.retrans = 0;
    this.srtla = opts.srtla ?? false;
    this.player = { clientId: uuid(rand), playerKeyId: "play_obs", uptime: 0 };
    this.connected = false;
  }
  render(feed) {
    if (!feed) {
      this.connected = false;
      return { "/stats": { status: 200, body: { publishers: {}, status: "ok" } } };
    }
    if (!this.connected) {
      this.connected = true;
      this.uptime = 0;
      this.player.uptime = 0;
    } else {
      this.uptime += INTERVAL / 1000;
      this.player.uptime += INTERVAL / 1000;
    }
    const jitter = 1 + (this.rand() - 0.5) * 0.12;
    const kbps = Math.max(0, Math.round(feed.kbps * jitter));
    const mbps = kbps / 1000;
    const packets = (mbps * 1e6 * (INTERVAL / 1000)) / 8 / SRT_PAYLOAD;
    const lost = Math.round(packets * feed.loss * (0.8 + this.rand() * 0.4));
    const dropped = Math.round(packets * (feed.drop ?? 0) * (0.8 + this.rand() * 0.4));
    this.nak += lost;
    this.retrans += lost;
    const rtt = r3(feed.rtt * (1 + (this.rand() - 0.5) * 0.2));
    const stat = {
      pktRcvLoss: lost,
      pktRcvDrop: dropped,
      bytesRcvLoss: lost * SRT_PAYLOAD,
      bytesRcvDrop: dropped * SRT_PAYLOAD,
      mbpsRecvRate: r3(mbps * 1.02),
      pktSentNAKTotal: this.nak,
      pktRecvNAKTotal: 0,
      pktRetransTotal: 0,
      pktRcvRetrans: lost,
      ...(this.srtla ? { msSrtlaReorderHold: Math.round(rtt * 0.4) } : {}),
      rtt,
      msRcvBuf: Math.max(0, Math.round(2000 - rtt)),
      mbpsBandwidth: r3(Math.max(mbps * 2.4, 12)),
      bitrate: kbps,
      uptime: this.uptime,
      latency: 2000,
      ringOverruns: 0,
      sendBackpressure: 0,
      viewerPktSndDrop: 0,
      ingestDiscontinuities: 0,
      maxReaderBacklogBytes: Math.round(kbps * 12),
      maxReaderBacklogMs: 96,
      players: [
        {
          clientId: this.player.clientId,
          playerKeyId: this.player.playerKeyId,
          uptime: this.player.uptime,
          latency: 2000,
          rtt: 0.412,
          mbpsSendRate: r3(mbps),
          pktSndDropTotal: 0,
          pktRetransTotal: 0,
        },
      ],
    };
    return { "/stats": { status: 200, body: { publishers: { [this.key]: stat }, status: "ok" } } };
  }
}

class MediaMtx {
  constructor(rand, opts) {
    this.rand = rand;
    this.api = opts.api ?? "v1"; // v1: ready/bytesReceived + /v3/srtconns/list; v2: online/inboundBytes + /v3/srt/conns/list
    this.name = opts.path ?? "feed1";
    this.protocol = opts.protocol ?? "srt";
    this.connected = false;
    this.connCount = 0;
    this.readerId = uuid(rand);
  }
  srtPath() {
    return this.api === "v1" ? "/v3/srtconns/list" : "/v3/srt/conns/list";
  }
  connect(t) {
    this.connected = true;
    this.connCount += 1;
    this.id = uuid(this.rand);
    this.created = iso(Date.parse(START) + t - 380);
    this.readyTime = iso(Date.parse(START) + t - 120);
    this.bytes = 0;
    this.sent = 0;
    this.pkts = { received: 0, lost: 0, dropped: 0, retrans: 0, nak: 0, ack: 0, belated: 0 };
  }
  pathItem(name, online) {
    const item = { name, confName: "all_others" };
    if (!online) {
      Object.assign(item, { source: null, ready: false, readyTime: null, tracks: [], bytesReceived: 0, bytesSent: 0, readers: [] });
      if (this.api === "v2") {
        Object.assign(item, {
          available: false, availableTime: null, online: false, onlineTime: null, tracks2: [], readerCount: 0,
          inboundBytes: 0, outboundBytes: 0, inboundFramesInError: 0, forwardDestCount: 0, recording: false,
        });
      }
      return item;
    }
    const type = this.protocol === "srt" ? "srtConn" : "rtmpConn";
    Object.assign(item, {
      source: { type, id: this.id },
      ready: true,
      readyTime: this.readyTime,
      tracks: ["H264", "MPEG-4 Audio"],
      bytesReceived: this.bytes,
      bytesSent: this.sent,
      readers: [{ type: "rtmpConn", id: this.readerId }],
    });
    if (this.api === "v2") {
      Object.assign(item, {
        available: true,
        availableTime: this.readyTime,
        online: true,
        onlineTime: this.readyTime,
        tracks2: [
          { codec: "H264", codecProps: { width: 1920, height: 1080, profile: "High", level: "4.1" } },
          { codec: "MPEG-4 Audio", codecProps: { sampleRate: 48000, channelCount: 2 } },
        ],
        readerCount: 1,
        inboundBytes: this.bytes,
        outboundBytes: this.sent,
        inboundFramesInError: 0,
        forwardDestCount: 0,
        recording: false,
      });
    }
    return item;
  }
  srtItem(rtt, mbps) {
    const p = this.pkts;
    return {
      id: this.id, created: this.created, remoteAddr: "203.0.113.24:50412", state: "publish", path: this.name, query: "",
      packetsSent: p.ack, packetsReceived: p.received, packetsReceivedBelated: p.belated, packetsSentUnique: p.ack,
      packetsReceivedUnique: p.received - p.retrans, packetsSendLoss: 0, packetsReceivedLoss: p.lost, packetsRetrans: 0,
      packetsReceivedRetrans: p.retrans, packetsSentACK: p.ack, packetsReceivedACK: 0, packetsSentNAK: p.nak,
      packetsReceivedNAK: 0, packetsSentKM: 0, packetsReceivedKM: 0, usSndDuration: 0, packetsSendDrop: 0,
      packetsReceivedDrop: p.dropped, packetsReceivedUndecrypt: 0, bytesSent: p.ack * 44, bytesReceived: this.bytes,
      bytesReceivedBelated: p.belated * SRT_PAYLOAD, bytesSentUnique: p.ack * 44, bytesReceivedUnique: this.bytes - p.retrans * SRT_PAYLOAD,
      bytesReceivedLoss: p.lost * SRT_PAYLOAD, bytesRetrans: 0, bytesReceivedRetrans: p.retrans * SRT_PAYLOAD, bytesSendDrop: 0,
      bytesReceivedDrop: p.dropped * SRT_PAYLOAD, bytesReceivedUndecrypt: 0, usPacketsSendPeriod: 10.967, packetsFlowWindow: 25600,
      packetsFlightSize: 0, msRTT: rtt, mbpsSendRate: 0, mbpsReceiveRate: r3(mbps), mbpsLinkCapacity: r3(Math.max(mbps * 3, 30)),
      bytesAvailSendBuf: 12288000, bytesAvailReceiveBuf: 11520000, mbpsMaxBW: 1000, byteMSS: 1500, packetsSendBuf: 0,
      bytesSendBuf: 0, msSendBuf: 0, msSendTsbPdDelay: 120, packetsReceiveBuf: Math.round(mbps * 190), bytesReceiveBuf: Math.round(mbps * 250000),
      msReceiveBuf: 1904, msReceiveTsbPdDelay: 2000, packetsReorderTolerance: 0, packetsReceivedAvgBelatedTime: 0,
      packetsSendLossRate: 0, packetsReceivedLossRate: r3((p.lost / Math.max(1, p.received)) * 100),
    };
  }
  list(items) {
    return { status: 200, body: { pageCount: items.length ? 1 : 0, itemCount: items.length, items } };
  }
  render(feed, t) {
    const idle = this.pathItem("backup", false);
    if (!feed) {
      this.connected = false;
      return { "/v3/paths/list": this.list([idle]), [this.srtPath()]: this.list([]) };
    }
    if (!this.connected) this.connect(t);
    else {
      const jitter = 1 + (this.rand() - 0.5) * 0.12;
      const bits = feed.kbps * 1000 * jitter * (INTERVAL / 1000);
      const add = Math.round(bits / 8);
      this.bytes += add;
      this.sent += Math.round(add * 0.98);
      const packets = Math.round(add / SRT_PAYLOAD);
      const lost = Math.round(packets * feed.loss * (0.8 + this.rand() * 0.4));
      const dropped = Math.round(packets * (feed.drop ?? 0) * (0.8 + this.rand() * 0.4));
      Object.assign(this.pkts, {
        received: this.pkts.received + packets,
        lost: this.pkts.lost + lost,
        dropped: this.pkts.dropped + dropped,
        retrans: this.pkts.retrans + (lost - dropped > 0 ? lost - dropped : 0),
        nak: this.pkts.nak + lost,
        ack: this.pkts.ack + Math.round(packets / 64),
        belated: this.pkts.belated + Math.round(dropped / 2),
      });
    }
    const rtt = r3(feed.rtt * (1 + (this.rand() - 0.5) * 0.2));
    const paths = this.list([this.pathItem(this.name, true), idle]);
    const srt = this.protocol === "srt" ? this.list([this.srtItem(rtt, (feed.kbps / 1000) * 1.02)]) : this.list([]);
    return { "/v3/paths/list": paths, [this.srtPath()]: srt };
  }
}

class Nginx {
  constructor(rand, opts) {
    this.rand = rand;
    this.app = opts.app ?? "publish";
    this.stream = opts.stream ?? "live";
    this.uptime = 86400 + 1234;
    this.naccepted = 41;
    this.bytesIn = 912_345_678;
    this.bytesOut = 1_203_456_789;
    this.connected = false;
    this.clientId = 100;
  }
  render(feed) {
    this.uptime += INTERVAL / 1000;
    let streamXml = "";
    let bwIn = 0;
    if (feed) {
      if (!this.connected) {
        this.connected = true;
        this.clientId += 1;
        this.naccepted += 1;
        this.time = 0;
        this.streamBytes = 0;
      } else {
        this.time += INTERVAL;
      }
      const jitter = 1 + (this.rand() - 0.5) * 0.12;
      bwIn = Math.round(feed.kbps * 1000 * jitter);
      const audio = feed.kbps > 300 ? 128_472 : Math.round(bwIn * 0.3);
      const add = Math.round((bwIn / 8) * (INTERVAL / 1000));
      this.streamBytes += add;
      this.bytesIn += add;
      streamXml =
        `<stream><name>${this.stream}</name><time>${this.time}</time><bw_in>${bwIn}</bw_in><bytes_in>${this.streamBytes}</bytes_in>` +
        `<bw_out>0</bw_out><bytes_out>0</bytes_out><bw_audio>${audio}</bw_audio><bw_video>${Math.max(0, bwIn - audio)}</bw_video>` +
        `<client><id>${this.clientId}</id><address>198.51.100.17</address><time>${this.time + 180}</time>` +
        `<flashver>FMLE/3.0 (compatible; FMSc/1.0)</flashver><dropped>0</dropped><avsync>-${12 + Math.floor(this.rand() * 9)}</avsync>` +
        `<timestamp>${Math.max(0, this.time - 40)}</timestamp><publishing/><active/></client>` +
        `<meta><video><width>1920</width><height>1080</height><frame_rate>30</frame_rate><codec>H264</codec><profile>High</profile>` +
        `<compat>0</compat><level>4.1</level></video><audio><codec>AAC</codec><profile>LC</profile><channels>2</channels>` +
        `<sample_rate>48000</sample_rate></audio></meta><nclients>1</nclients><publishing/><active/></stream>`;
    } else {
      this.connected = false;
    }
    const xml =
      `<?xml version="1.0" encoding="utf-8" ?>\n<?xml-stylesheet type="text/xsl" href="stat.xsl" ?>\n` +
      `<rtmp><nginx_version>1.24.0</nginx_version><nginx_rtmp_version>1.1.4</nginx_rtmp_version>` +
      `<compiler>gcc 12.2.0 (Debian 12.2.0-14) </compiler><built>Jun 10 2026 08:12:41</built><pid>731</pid>` +
      `<uptime>${this.uptime}</uptime><naccepted>${this.naccepted}</naccepted><bw_in>${bwIn}</bw_in><bytes_in>${this.bytesIn}</bytes_in>` +
      `<bw_out>0</bw_out><bytes_out>${this.bytesOut}</bytes_out>` +
      `<server><application><name>${this.app}</name><live>${streamXml}<nclients>${feed ? 1 : 0}</nclients></live></application>` +
      `<application><name>play</name><live><nclients>0</nclients></live></application></server></rtmp>\n`;
    return { "/stat": { status: 200, content_type: "text/xml", text: xml } };
  }
}

const RECEIVERS = {
  sls: { dir: "sls", kind: "sls", make: (rand, o) => new Sls(rand, o), main: "/stats", stream: "publish/live/feed1" },
  mediamtx: { dir: "mediamtx", kind: "mediamtx", make: (rand, o) => new MediaMtx(rand, o), main: "/v3/paths/list", stream: "feed1" },
  nginx: { dir: "nginx", kind: "nginx_rtmp", make: (rand, o) => new Nginx(rand, o), main: "/stat", stream: "publish/live" },
};

function failure(fail, main) {
  if (fail === "timeout" || fail === "refused") return { error: fail };
  if (fail === "garbage") {
    return { responses: { [main]: { status: 200, content_type: "application/json", text: main === "/stat" ? "<rtmp><server><application>" : '{"publishers": {"publish/live/feed1": {"bitrate": 48' } } };
  }
  return { responses: { [main]: { status: fail.status, content_type: "text/plain", text: fail.text ?? "Internal Server Error" } } };
}

function build(name, receiver, spec) {
  const r = RECEIVERS[receiver];
  const rand = prng(`${receiver}/${name}`);
  const model = r.make(rand, spec.model ?? {});
  let last;
  let feed = null;
  const steps = expand(spec.phases).map(({ t, phase }) => {
    const step = { t_ms: t };
    if (phase.note) step.note = phase.note;
    if (phase.fail || phase.frozen) {
      // The server keeps receiving the feed while its stats can't be read:
      // advance its counters, then show the failure (or the stale answer).
      const frozenAnswer = phase.frozen ? structuredClone(last) : undefined;
      model.render(feed, t);
      if (phase.fail) return { ...step, ...failure(phase.fail, r.main) };
      return { ...step, responses: frozenAnswer };
    }
    feed = phase.feed ?? null;
    last = model.render(feed, t);
    return { ...step, responses: last };
  });
  // Only the first step of a phase keeps its note.
  let previousNote;
  for (const step of steps) {
    if (step.note === previousNote) delete step.note;
    else previousNote = step.note;
  }
  const scenario = {
    format: "status-lamp-scenario",
    v: 0,
    description: spec.description,
    receiver: r.kind,
  };
  if (spec.stream !== false) scenario.stream = spec.stream ?? r.stream;
  Object.assign(scenario, { start: START, interval_ms: INTERVAL });
  if (spec.options) scenario.options = spec.options;
  scenario.steps = steps;
  scenario.expect = spec.expect;
  return scenario;
}

// ---------------------------------------------------------------------------
// The scenarios. `only` limits one to some receivers; `per` overrides fields per receiver.

const LOSSY = { kbps: 4800, rtt: 70, loss: 0.09, drop: 0.015 };
const SLOW = { kbps: 4600, rtt: 1400, loss: 0.01, drop: 0 };

const SCENARIOS = {
  "00-showcase": {
    description: "A whole evening in four minutes: healthy, a bitrate dip and collapse, packet loss with a slow link, the receiver's stats going quiet, the feed ending and coming back.",
    phases: [
      { for: 30000, feed: HEALTHY, note: "healthy" },
      { for: 12000, feed: { ...HEALTHY, kbps: 700 }, note: "bitrate low" },
      { for: 8000, feed: { ...HEALTHY, kbps: 80 }, note: "bitrate collapsed" },
      { for: 24000, feed: HEALTHY, note: "recovered; clears after the 10 s hold" },
      { for: 14000, feed: { ...LOSSY, rtt: 1300 }, note: "slow link with packet loss" },
      { for: 26000, feed: HEALTHY, note: "recovered" },
      { for: 10000, fail: "timeout", note: "stats endpoint stops answering" },
      { for: 16000, feed: HEALTHY, note: "stats back" },
      { for: 70000, feed: null, note: "feed ended" },
      { for: 30000, feed: HEALTHY, note: "feed back" },
    ],
    per: {
      nginx: {
        description: "A whole evening in under four minutes: healthy, a bitrate dip and collapse, the receiver's stats going quiet, the feed ending and coming back. RTMP stats carry no packet loss or round trip, so those never show here.",
        phases: [
          { for: 30000, feed: HEALTHY, note: "healthy" },
          { for: 12000, feed: { ...HEALTHY, kbps: 700 }, note: "bitrate low" },
          { for: 8000, feed: { ...HEALTHY, kbps: 80 }, note: "bitrate collapsed" },
          { for: 40000, feed: HEALTHY, note: "recovered; clears after the 10 s hold" },
          { for: 10000, fail: "timeout", note: "stats endpoint stops answering" },
          { for: 16000, feed: HEALTHY, note: "stats back" },
          { for: 70000, feed: null, note: "feed ended" },
          { for: 30000, feed: HEALTHY, note: "feed back" },
        ],
      },
      mediamtx: { model: { api: "v2" } },
    },
    expect: [
      { t_ms: 10000, live: "live", findings: {}, lamp: "live" },
      { t_ms: 32000, lamp: "warning", says: "bitrate is low" },
      { t_ms: 44000, lamp: "critical", says: "collapsed" },
    ],
  },
  "01-healthy": {
    description: "A steady live feed at about 5 Mbps. Nothing to report.",
    phases: [{ for: 40000, feed: HEALTHY, note: "healthy" }],
    per: { sls: { model: { srtla: true } } },
    expect: [
      { t_ms: 0, live: "live", findings: {}, lamp: "live", says: "Live" },
      { t_ms: 38000, live: "live", findings: {}, lamp: "live", says: "Live" },
    ],
  },
  "02-offline-then-live": {
    description: "The receiver answers but nobody publishes; then the feed starts. Offline is not a fault, and the start time comes from the receiver.",
    stream: false,
    phases: [
      { for: 20000, feed: null, note: "no publisher" },
      { for: 20000, feed: HEALTHY, note: "feed starts" },
    ],
    per: { mediamtx: { model: { api: "v2", protocol: "rtmp" } } },
    expect: [
      { t_ms: 0, live: "not_live", findings: {}, lamp: "offline", says: "Offline" },
      { t_ms: 18000, live: "not_live", findings: {}, lamp: "offline" },
      { t_ms: 20000, live: "live", findings: {}, lamp: "live" },
      { t_ms: 38000, live: "live", findings: {}, lamp: "live" },
    ],
  },
  "03-bitrate-collapse": {
    description: "Healthy, then the bitrate drops below 800 kbps, collapses to 60 kbps, and recovers. Worse at once, better after a 10 s hold.",
    phases: [
      { for: 20000, feed: HEALTHY, note: "healthy" },
      { for: 16000, feed: { ...HEALTHY, kbps: 600 }, note: "bitrate low" },
      { for: 10000, feed: { ...HEALTHY, kbps: 60 }, note: "bitrate collapsed" },
      { for: 30000, feed: HEALTHY, note: "recovered" },
    ],
    expect: [
      { t_ms: 18000, live: "live", findings: {}, lamp: "live" },
      { t_ms: 20000, live: "live", findings: { "x_statuslamp.transport.low_bitrate": "active/warning" }, lamp: "warning", says: "bitrate is low" },
      { t_ms: 36000, findings: { "x_statuslamp.transport.low_bitrate": "active/critical" }, lamp: "critical", says: "collapsed" },
      { t_ms: 50000, findings: { "x_statuslamp.transport.low_bitrate": "active/critical" }, lamp: "critical" },
      { t_ms: 56000, live: "live", findings: { "x_statuslamp.transport.low_bitrate": "cleared/critical" }, lamp: "live", says: "recovered" },
      { t_ms: 74000, findings: { "x_statuslamp.transport.low_bitrate": "cleared/critical" }, lamp: "live" },
    ],
  },
  "04-loss-and-rtt": {
    description: "A slow link (1.4 s round trip), then heavy packet loss with packets arriving too late, then recovery.",
    only: ["sls", "mediamtx"],
    phases: [
      { for: 16000, feed: HEALTHY, note: "healthy" },
      { for: 16000, feed: SLOW, note: "slow link" },
      { for: 14000, feed: LOSSY, note: "packet loss" },
      { for: 30000, feed: HEALTHY, note: "recovered" },
    ],
    per: { mediamtx: { model: { api: "v2" } } },
    expect: [
      { t_ms: 14000, findings: {}, lamp: "live" },
      { t_ms: 16000, findings: { "x_statuslamp.transport.high_rtt": "active/warning" }, lamp: "warning", says: "round trip" },
      { t_ms: 44000, live: "live", findings: { "x_statuslamp.transport.high_rtt": "cleared/warning", "x_statuslamp.transport.packet_loss": "active/warning" }, lamp: "warning", says: "packets" },
      { t_ms: 74000, live: "live", findings: { "x_statuslamp.transport.high_rtt": "cleared/warning", "x_statuslamp.transport.packet_loss": "cleared/warning" }, lamp: "live" },
    ],
  },
  "04-quick-reconnect": {
    description: "The encoder drops for six seconds and reconnects. The feed_stopped finding clears and says how long the gap was.",
    only: ["nginx"],
    phases: [
      { for: 22000, feed: HEALTHY, note: "healthy" },
      { for: 6000, feed: null, note: "publisher gone" },
      { for: 30000, feed: HEALTHY, note: "reconnected" },
    ],
    expect: [
      { t_ms: 22000, live: "not_live", findings: { "x_statuslamp.stream.feed_stopped": "active/warning" }, lamp: "ended", says: "stopped" },
      { t_ms: 28000, live: "live", findings: { "x_statuslamp.stream.feed_stopped": "cleared/warning" }, lamp: "live", says: "back" },
      { t_ms: 56000, live: "live", findings: { "x_statuslamp.stream.feed_stopped": "cleared/warning" }, lamp: "live" },
    ],
  },
  "05-stale-stats": {
    description: "The stats endpoint errors, times out, then recovers; later it answers with frozen numbers. Stale data reads unknown, never healthy.",
    phases: [
      { for: 16000, feed: HEALTHY, note: "healthy" },
      { for: 4000, fail: { status: 500, text: "Internal Server Error" }, note: "HTTP 500" },
      { for: 8000, fail: "timeout", note: "no answer" },
      { for: 14000, feed: HEALTHY, note: "stats back" },
      { for: 14000, frozen: true, note: "stats frozen: the same answer every time" },
      { for: 12000, feed: HEALTHY, note: "stats moving again" },
    ],
    per: {
      mediamtx: {
        phases: [
          { for: 16000, feed: HEALTHY, note: "healthy" },
          { for: 4000, fail: "refused", note: "connection refused" },
          { for: 4000, fail: { status: 401, text: "{\"error\":\"authentication error\"}" }, note: "HTTP 401" },
          { for: 4000, fail: "garbage", note: "truncated JSON" },
          { for: 14000, feed: HEALTHY, note: "stats back" },
        ],
        model: { api: "v1" },
      },
      nginx: {
        phases: [
          { for: 16000, feed: HEALTHY, note: "healthy" },
          { for: 4000, fail: "garbage", note: "truncated XML" },
          { for: 8000, fail: "timeout", note: "no answer" },
          { for: 14000, feed: HEALTHY, note: "stats back" },
          { for: 14000, frozen: true, note: "stats frozen: server uptime stops" },
          { for: 12000, feed: HEALTHY, note: "stats moving again" },
        ],
      },
    },
    expect: [
      { t_ms: 14000, live: "live", findings: {}, lamp: "live" },
      { t_ms: 18000, live: "live", lamp: "live" },
      { t_ms: 20000, live: "unknown", findings: { "x_statuslamp.relay.stats_stale": "active/warning" }, lamp: "unknown", says: "stats stopped updating" },
      { t_ms: 28000, live: "live", findings: { "x_statuslamp.relay.stats_stale": "cleared/warning" }, lamp: "live" },
    ],
    perExpect: {
      sls: [
        { t_ms: 46000, live: "unknown", findings: { "x_statuslamp.relay.stats_stale": "active/warning" }, lamp: "unknown" },
        { t_ms: 56000, live: "live", findings: { "x_statuslamp.relay.stats_stale": "cleared/warning" }, lamp: "live" },
      ],
      nginx: [
        { t_ms: 46000, live: "unknown", findings: { "x_statuslamp.relay.stats_stale": "active/warning" }, lamp: "unknown" },
        { t_ms: 56000, live: "live", findings: { "x_statuslamp.relay.stats_stale": "cleared/warning" }, lamp: "live" },
      ],
    },
  },
  "06-ended": {
    description: "Live, then the feed ends. The lamp says when it ended; after the ended window (2 min here, 10 by default) the stream is simply offline. Then a new show starts.",
    options: { endedWindowMs: 120000 },
    phases: [
      { for: 30000, feed: HEALTHY, note: "healthy" },
      { for: 172000, feed: null, note: "feed ended" },
      { for: 20000, feed: HEALTHY, note: "a new show starts" },
    ],
    per: { mediamtx: { model: { api: "v2" } } },
    expect: [
      { t_ms: 28000, live: "live", findings: {}, lamp: "live" },
      { t_ms: 30000, live: "not_live", findings: { "x_statuslamp.stream.feed_stopped": "active/warning" }, lamp: "ended", says: "just stopped" },
      { t_ms: 90000, live: "not_live", findings: { "x_statuslamp.stream.feed_stopped": "active/warning" }, lamp: "ended", says: "1 min ago" },
      { t_ms: 150000, live: "not_live", findings: {}, lamp: "offline", says: "Offline" },
      { t_ms: 202000, live: "live", findings: {}, lamp: "live" },
    ],
  },
};

// ---------------------------------------------------------------------------

function serialize(scenario) {
  const { steps, expect, ...head } = scenario;
  const lines = JSON.stringify(head, null, 2).split("\n");
  lines.pop(); // closing brace
  lines[lines.length - 1] += ",";
  const body = [
    ...lines,
    '  "steps": [',
    steps.map((step) => "    " + JSON.stringify(step)).join(",\n"),
    "  ],",
    '  "expect": [',
    (expect ?? []).map((item) => "    " + JSON.stringify(item)).join(",\n"),
    "  ]",
    "}",
  ];
  return body.join("\n") + "\n";
}

const check = process.argv.includes("--check");
let stale = 0;
let written = 0;
for (const [name, spec] of Object.entries(SCENARIOS)) {
  for (const receiver of Object.keys(RECEIVERS)) {
    if (spec.only && !spec.only.includes(receiver)) continue;
    const merged = { ...spec, ...(spec.per?.[receiver] ?? {}) };
    merged.expect = [...(spec.expect ?? []), ...(spec.perExpect?.[receiver] ?? [])].sort((a, b) => a.t_ms - b.t_ms);
    const text = serialize(build(name, receiver, merged));
    const dir = `${ROOT}${RECEIVERS[receiver].dir}/`;
    const file = `${dir}${name}.json`;
    if (check) {
      let current = "";
      try {
        current = readFileSync(file, "utf8");
      } catch {}
      if (current !== text) {
        console.error(`out of date: fixtures/${RECEIVERS[receiver].dir}/${name}.json`);
        stale += 1;
      }
    } else {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, text);
      written += 1;
    }
  }
}
if (check) {
  if (stale) {
    console.error("run: npm run fixtures");
    process.exit(1);
  }
  console.log("scenario fixtures are up to date");
} else {
  console.log(`wrote ${written} scenario fixtures`);
}
