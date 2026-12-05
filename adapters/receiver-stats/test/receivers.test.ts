import assert from "node:assert/strict";
import { test } from "node:test";
import { MediaMtxAdapter, NginxAdapter, PayloadError, SlsAdapter, parseNginxStat, parseSlsStats, parseXml, selectStream } from "../src/index.js";
import type { Fetched } from "../src/index.js";
import { at, payload, payloadJson } from "./helpers.js";

const ok = (text: string): Fetched => ({ status: 200, text });

// --- SRT Live Server ------------------------------------------------------

test("sls: reads the selected publisher with the right units", () => {
  const sample = parseSlsStats(payloadJson("sls-stats.json"), "publish/live/feed1", 2000);
  const p = sample.publisher!;
  assert.equal(p.bitrateBps, 4_810_000, "bitrate is kbps");
  assert.equal(p.rttMs, 46.215);
  assert.equal(p.latencyMs, 2000);
  assert.equal(p.connectedMs, 754_000, "uptime is seconds");
  assert.equal(p.lostPackets, 3);
  assert.equal(p.droppedPackets, 1);
  assert.equal(p.packetsEstimated, true, "SLS gives interval counts, not packet totals");
  assert.equal(p.receivedPackets, Math.round(((4.902e6 / 8) / 1316) * 2));
  assert.equal(sample.clock, 754);
});

test("sls: a name can be the last part of the key", () => {
  assert.equal(parseSlsStats(payloadJson("sls-stats.json"), "feed1", 2000).publisher!.bitrateBps, 4_810_000);
  assert.equal(parseSlsStats(payloadJson("sls-stats.json"), "backup", 2000).publisher!.bitrateBps, 498_000);
});

test("sls: several publishers and none named is ambiguous, never a guess", () => {
  assert.throws(() => parseSlsStats(payloadJson("sls-stats.json"), undefined, 2000), (e: unknown) => e instanceof PayloadError && e.failure === "ambiguous");
});

test("sls: no publisher, or a missing one, is a feed that isn't there", () => {
  assert.equal(parseSlsStats(payloadJson("sls-empty.json"), undefined, 2000).publisher, null);
  assert.equal(parseSlsStats(payloadJson("sls-empty.json"), "publish/live/feed1", 2000).publisher, null);
  assert.equal(parseSlsStats(payloadJson("sls-stats.json"), "publish/live/other", 2000).publisher, null);
});

test("sls: the smaller field set older builds send still works", () => {
  const p = parseSlsStats(payloadJson("sls-noalbs-fields.json"), undefined, 2000).publisher!;
  assert.equal(p.bitrateBps, 2_210_000);
  assert.equal(p.rttMs, 182.4);
  assert.equal(p.latencyMs, undefined);
  assert.equal(p.lostPackets, 10);
});

test("sls: no packet window on the first poll", () => {
  const adapter = new SlsAdapter();
  const first = adapter.parse(new Map([["/stats", ok(payload("sls-noalbs-fields.json"))]]), at(0));
  assert.ok(first.ok);
  assert.equal(first.sample.publisher!.lostPackets, undefined);
  const second = adapter.parse(new Map([["/stats", ok(payload("sls-noalbs-fields.json"))]]), at(2000));
  assert.ok(second.ok);
  assert.equal(second.sample.publisher!.windowMs, 2000);
});

test("sls: HTTP errors, bad JSON and an error status are failures", () => {
  const adapter = new SlsAdapter();
  assert.deepEqual(adapter.parse(new Map([["/stats", { status: 401, text: "unauthorized" }]]), at(0)), { ok: false, failure: "http_error", httpStatus: 401 });
  assert.deepEqual(adapter.parse(new Map([["/stats", ok('{"publishers": {')]]), at(0)), { ok: false, failure: "bad_payload", detail: "not JSON" });
  const error = adapter.parse(new Map([["/stats", ok('{"status":"error","message":"nope"}')]]), at(0));
  assert.equal(error.ok, false);
  assert.equal(adapter.parse(new Map(), at(0)).ok, false);
});

// --- MediaMTX --------------------------------------------------------------

function mtx(paths: string, srt?: string, srtPath = "/v3/srtconns/list"): Map<string, Fetched> {
  const map = new Map<string, Fetched>([["/v3/paths/list", ok(paths)]]);
  map.set(srtPath, srt === undefined ? { status: 404, text: "404 page not found" } : ok(srt));
  return map;
}

function bump(text: string, bytes: number, counters: Partial<Record<string, number>> = {}): string {
  const body = JSON.parse(text);
  for (const item of body.items) {
    if (typeof item.bytesReceived === "number" && item.bytesReceived > 0) item.bytesReceived += bytes;
    if (typeof item.inboundBytes === "number" && item.inboundBytes > 0) item.inboundBytes += bytes;
    for (const [key, add] of Object.entries(counters)) if (typeof item[key] === "number") item[key] += add ?? 0;
  }
  return JSON.stringify(body);
}

test("mediamtx v1: bitrate from the byte counter, SRT numbers from the connection", () => {
  const adapter = new MediaMtxAdapter({ stream: "feed1" });
  const paths = payload("mediamtx-v1-paths.json");
  const srt = payload("mediamtx-v1-srtconns.json");
  const first = adapter.parse(mtx(paths, srt), at(0));
  assert.ok(first.ok);
  assert.equal(first.sample.publisher!.bitrateBps, undefined, "a rate needs two polls");
  assert.equal(first.sample.publisher!.rttMs, 61.38);
  assert.equal(first.sample.publisher!.latencyMs, 2000);
  const second = adapter.parse(
    mtx(bump(paths, 1_250_000), bump(srt, 1_250_000, { packetsReceived: 950, packetsReceivedLoss: 19, packetsReceivedDrop: 2 })),
    at(2000),
  );
  assert.ok(second.ok);
  const p = second.sample.publisher!;
  assert.equal(p.bitrateBps, 5_000_000);
  assert.equal(p.receivedPackets, 950);
  assert.equal(p.lostPackets, 19);
  assert.equal(p.droppedPackets, 2);
  assert.equal(p.windowMs, 2000);
  assert.equal(p.packetsEstimated, undefined, "MediaMTX counts packets exactly");
  assert.equal(second.sample.clock, undefined);
});

test("mediamtx: falls back to /v3/srt/conns/list on newer releases", () => {
  const adapter = new MediaMtxAdapter();
  assert.deepEqual(adapter.paths(), ["/v3/paths/list", "/v3/srtconns/list"]);
  const paths = payload("mediamtx-v1-paths.json");
  adapter.parse(mtx(paths), at(0)); // 404 on the old name
  assert.deepEqual(adapter.paths(), ["/v3/paths/list", "/v3/srt/conns/list"]);
  const result = adapter.parse(mtx(paths, payload("mediamtx-v1-srtconns.json"), "/v3/srt/conns/list"), at(2000));
  assert.ok(result.ok);
  assert.equal(result.sample.publisher!.rttMs, 61.38);
  adapter.parse(mtx(paths, undefined, "/v3/srt/conns/list"), at(4000)); // and 404 there too: stop asking
  assert.deepEqual(adapter.paths(), ["/v3/paths/list"]);
});

test("mediamtx v2: online and inboundBytes; RTMP publishers have no SRT numbers", () => {
  const adapter = new MediaMtxAdapter();
  const paths = payload("mediamtx-v2-paths.json");
  adapter.parse(mtx(paths), at(0));
  const result = adapter.parse(mtx(bump(paths, 500_000)), at(2000));
  assert.ok(result.ok);
  assert.equal(result.sample.publisher!.bitrateBps, 2_000_000);
  assert.equal(result.sample.publisher!.rttMs, undefined);
  assert.ok(result.sample.publisher!.connectedMs! > 0);
});

test("mediamtx: an offline path is no publisher; one online path is picked without a name", () => {
  const adapter = new MediaMtxAdapter({ stream: "backup" });
  const r = adapter.parse(mtx(payload("mediamtx-v1-paths.json")), at(0));
  assert.ok(r.ok);
  assert.equal(r.sample.publisher, null);
  const auto = new MediaMtxAdapter().parse(mtx(payload("mediamtx-v1-paths.json")), at(0));
  assert.ok(auto.ok && auto.sample.publisher !== null);
});

test("mediamtx: counters that go back (a reconnect) or a long gap restart the rate", () => {
  const adapter = new MediaMtxAdapter({ stream: "feed1" });
  const paths = payload("mediamtx-v1-paths.json");
  adapter.parse(mtx(paths), at(0));
  const back = adapter.parse(mtx(bump(paths, -700_000_000)), at(2000));
  assert.ok(back.ok);
  assert.equal(back.sample.publisher!.bitrateBps, undefined);
  const gap = adapter.parse(mtx(bump(paths, -690_000_000)), at(30_000));
  assert.ok(gap.ok);
  assert.equal(gap.sample.publisher!.bitrateBps, undefined, "an average over 28 s would hide what happened");
});

test("mediamtx: errors are failures, a broken SRT list is not", () => {
  const adapter = new MediaMtxAdapter();
  assert.deepEqual(adapter.parse(new Map([["/v3/paths/list", { status: 500, text: "" }]]), at(0)), { ok: false, failure: "http_error", httpStatus: 500 });
  assert.equal(adapter.parse(new Map([["/v3/paths/list", ok("{}")]]), at(0)).ok, false);
  const r = adapter.parse(mtx(payload("mediamtx-v1-paths.json"), "{not json"), at(0));
  assert.ok(r.ok);
});

// --- nginx-rtmp --------------------------------------------------------------

test("nginx: reads the publishing stream; bw_in is bits per second", () => {
  const sample = parseNginxStat(payload("nginx-stat.xml"), undefined);
  assert.equal(sample.publisher!.bitrateBps, 4_721_880);
  assert.equal(sample.publisher!.connectedMs, 754_390, "the publishing client's time, ms");
  assert.equal(sample.publisher!.rttMs, undefined, "RTMP has no RTT to read");
  assert.equal(sample.clock, 87634, "server uptime, for frozen-page detection");
});

test("nginx: app/stream, stream name, and players-only streams", () => {
  assert.equal(parseNginxStat(payload("nginx-stat.xml"), "publish/live").publisher!.bitrateBps, 4_721_880);
  assert.equal(parseNginxStat(payload("nginx-stat.xml"), "live").publisher!.bitrateBps, 4_721_880);
  assert.equal(parseNginxStat(payload("nginx-stat.xml"), "play/live_8f3a2c9e1d").publisher, null, "a stream with players but no publisher");
  assert.equal(parseNginxStat(payload("nginx-stat-idle.xml"), undefined).publisher, null);
});

test("nginx: malformed or foreign XML is a bad payload", () => {
  const adapter = new NginxAdapter();
  for (const text of ["<rtmp><server>", "<html><body>hi</body></html>", "not xml", '<!DOCTYPE x [<!ENTITY a "b">]><rtmp/>', "<rtmp></server></rtmp>"]) {
    const r = adapter.parse(new Map([["/stat", ok(text)]]), at(0));
    assert.equal(r.ok, false, text);
    if (!r.ok) assert.equal(r.failure, "bad_payload");
  }
});

test("xml: entities, CDATA, comments and empty elements", () => {
  const root = parseXml('<?xml version="1.0"?><!-- c --><a x="1"><b>&lt;1 &amp; 2&gt; &#65;&#x42;</b><c/><d><![CDATA[<raw>]]></d></a>');
  assert.equal(root.name, "a");
  assert.equal(root.children[0]!.text, "<1 & 2> AB");
  assert.equal(root.children[1]!.name, "c");
  assert.equal(root.children[2]!.text, "<raw>");
});

test("selectStream: exact, suffix, none, ambiguous", () => {
  const entries: Array<[string, number]> = [["publish/live/a", 1], ["publish/live/b", 2], ["other/b", 3]];
  assert.deepEqual(selectStream(entries, "publish/live/a"), ["publish/live/a", 1]);
  assert.deepEqual(selectStream(entries, "a"), ["publish/live/a", 1]);
  assert.equal(selectStream(entries, "zzz"), null);
  assert.throws(() => selectStream(entries, "b"), /several streams/);
  assert.throws(() => selectStream(entries, undefined), /3 streams/);
  assert.deepEqual(selectStream([["only", 1]], undefined), ["only", 1]);
});
