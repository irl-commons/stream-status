# Status Lamp: receiver stats in, stream-status out

Most IRL streams end at a receiver: SRT Live Server, MediaMTX or nginx-rtmp
on a small server. Each one already knows whether a feed is arriving and how
well, but says it in its own stats format. Status Lamp reads those stats,
turns them into [stream-status v0](../../spec/v0.md) snapshots, and serves two
pages that read the snapshots:

- **`lamp.html`**: a small dock for OBS. One shape, one word, one plain
  sentence, a badge that says how fresh the news is, and a bitrate/RTT
  sparkline. Works from 240 to 400 px wide, dark or light.
- **`mod.html`**: for a moderator. What is wrong right now, a rolling
  timeline, and a link to the matching section of the
  [howtoirl.org](https://howtoirl.org) fix guide (open it, or copy it into
  chat).

Both pages are single files with no network access beyond the bridge that
serves them. They read any valid stream-status snapshot, not only this
adapter's.

```text
receiver /stats ──poll──▶ adapter ──▶ synthesizer ──▶ bridge ──SSE──▶ lamp.html / mod.html
 (SLS, MediaMTX,          (parse,      (findings,      (/status.json,
  nginx-rtmp)              units)       hold, stale)    /events)
```

## Try it

Node 22 or later (Bun works too: `bun src/cli.ts ...`). From a clone of this repository:

```sh
(cd packages/typescript && npm ci && npm run build)
cd adapters/receiver-stats
npm ci && npm run build
node dist/src/cli.js demo            # replays an evening; open http://127.0.0.1:8787/
```

`demo --receiver mediamtx` or `--receiver nginx` replays the same evening
as the other receivers report it. `--speed 4` plays it faster.

## Point it at your receiver

```sh
# SRT Live Server (irl-srt-server): the stats URL, and the publisher if there are several
node dist/src/cli.js serve --source sls --url http://127.0.0.1:8181/stats --stream publish/live/feed1

# MediaMTX: the control API (api: yes in mediamtx.yml), and the path
node dist/src/cli.js serve --source mediamtx --url http://127.0.0.1:9997 --stream live

# nginx-rtmp: the rtmp_stat page, and app/stream
node dist/src/cli.js serve --source nginx --url http://127.0.0.1:8080/stat --stream live/feed1
```

Then, in OBS:

- **Dock**: *Docks → Custom Browser Docks*, URL `http://127.0.0.1:8787/lamp.html`.
- **On the stream itself** (for the streamer's own view, not viewers'):
  a Browser source with `http://127.0.0.1:8787/lamp.html?compact=1&bg=transparent`.
- **Moderators**: `http://127.0.0.1:8787/mod.html`.

The bridge listens on 127.0.0.1 only. To read it from another machine, run it
with `--host 0.0.0.0` on a network you trust, or put it behind your own
reverse proxy; the pages take `?src=http://host:8787` to read a bridge other
than the one that served them (also add `--allow-origin` for that page's
origin). Pass `--source-id $(node dist/src/cli.js new-id)` once and keep the
value, so readers know a restart is the same sender.

Run `node dist/src/cli.js --help` for every option.

## What it reads

| Receiver | Endpoint | Fields used | Units |
| --- | --- | --- | --- |
| SRT Live Server ([irl-srt-server](https://github.com/irlserver/irl-srt-server)) | `GET /stats` (optional `Authorization` from `--api-key-env`) | `publishers.<key>`: `bitrate`, `mbpsRecvRate`, `rtt`, `latency`, `uptime`, `pktRcvLoss`, `pktRcvDrop` | kbit/s, Mbit/s, ms, ms, s, packets per interval |
| [MediaMTX](https://github.com/bluenviron/mediamtx) v1.x | `GET /v3/paths/list`, `GET /v3/srtconns/list` | path `ready`, `readyTime`, `bytesReceived`, `source`; SRT conn `msRTT`, `msReceiveTsbPdDelay`, `packetsReceived`, `packetsReceivedLoss`, `packetsReceivedDrop` | bytes (counter), ms, packets (counters) |
| MediaMTX, newer releases | `GET /v3/paths/list`, `GET /v3/srt/conns/list` | the same, with `online`, `onlineTime`, `inboundBytes` | as above |
| [nginx-rtmp-module](https://github.com/arut/nginx-rtmp-module) | `GET /stat` (XML, `rtmp_stat all`) | `server/application/live/stream`: `bw_in`, `publishing`, the publishing client's `time`; `uptime` | bit/s, ms, s |

- **Rates from counters.** MediaMTX gives byte and packet counters; the
  adapter turns two polls into a rate. A counter that goes back (a
  reconnect) or a gap longer than 10 s starts over instead of averaging
  across it. SLS gives a per-interval packet count but no packet total, so
  loss from SLS is an estimate and says `confidence: "likely"`.
- **Which stream.** `--stream` matches the full name or its last part. With
  one stream on the receiver it can be left out; with several and no name,
  the adapter refuses to guess and reports the stats as unreadable.
- **Frozen stats.** If SLS's `uptime` or nginx's server `uptime` stops moving
  while a feed is reported, the page is a cached or stuck copy: the adapter
  treats it as stale.
- **What RTMP can't say.** nginx-rtmp has no round trip or packet counts, so
  those findings never come from it.

## What it reports

Live state follows the spec: `live` while a publisher is connected,
`not_live` when the receiver answers and nobody publishes, `unknown` when the
stats can't be read or have stopped changing. `unknown` never reads better
than the last known state, and a lamp never shows green on old news.

Codes use the extension prefix `x_statuslamp.` until the registry has
transport codes of its own (see below).

| Code | Raised when | Severity | `still_live` |
| --- | --- | --- | --- |
| `x_statuslamp.transport.low_bitrate` | bitrate under 800 kbit/s / under 200 kbit/s | warning / critical | true (null when nothing arrives at all) |
| `x_statuslamp.transport.packet_loss` | over 10 s: 5 % or more lost, or 5 or more packets too late / 5 % or more too late | warning / critical | true |
| `x_statuslamp.transport.high_rtt` | round trip 1 s or more | warning | true |
| `x_statuslamp.stream.feed_stopped` | the publisher went away after being live; cleared with the gap length when it returns; dropped after the ended window (10 min) | warning | false |
| `x_statuslamp.relay.stats_stale` | stats unreadable or frozen for 6 s (3 polls); every open finding turns `unknown` | warning | null |

- **Worse at once, better after a hold.** A finding is raised or made worse
  on the first poll that shows it, and cleared only after 10 s of good
  numbers. A cleared finding stays in the snapshot for 5 minutes so a reader
  arriving late still sees what happened.
- **No judgement while ramping up**: bitrate isn't judged in the first 4 s
  of a connection.
- **Blind spots are said out loud.** `checked` lists the camera picture and
  the program sound as `unknown`: a receiver can't see them.
- **Nothing private.** Subjects have fixed ids (`relay:receiver`,
  `transport:ingest`, `stream:feed`). Stream keys, path names and addresses
  never appear in a snapshot; the tests check every fixture for them.
- **Evidence** uses `x_statuslamp.` keys in registered units: `bit/s`, `ms`,
  `count` (loss ratio has no unit). The relay finding carries the kind of
  failure (`timeout`, `refused`, `http_error`, `bad_payload`, `frozen`,
  `ambiguous`) and the HTTP status if there was one.

Thresholds are options: `--low-kbps`, `--collapse-kbps`, `--rtt-warn-ms`,
`--loss-warn`, `--drop-warn`, `--hold`, `--stale-after`, `--interval`.

### Codes the registry could adopt

Every IRL receiver can report these, which makes them good candidates for
`codes/v0.json`: `transport.low_bitrate`, `transport.packet_loss`,
`transport.high_rtt` (subject kind `transport`), `stream.feed_stopped`
(`stream`), and `relay.stats_stale` (`relay`), with the evidence keys above
minus the prefix. See the [proposed extension codes RFC](../../docs/proposed-extension-codes.md)
and [`drafts/proposed-codes-v0-ext.json`](../../drafts/proposed-codes-v0-ext.json)
for the reconciled draft entries. Until then the extension codes keep every
snapshot valid.

## Fix guide links

| Code | Link |
| --- | --- |
| `x_statuslamp.transport.low_bitrate` | https://howtoirl.org/something-wrong#lower-bitrate |
| `x_statuslamp.transport.packet_loss` | https://howtoirl.org/something-wrong#time-to-recover |
| `x_statuslamp.transport.high_rtt` | https://howtoirl.org/protocols#latency |
| `x_statuslamp.stream.feed_stopped` | https://howtoirl.org/something-wrong#drops |
| `x_statuslamp.relay.stats_stale` | https://howtoirl.org/something-wrong#where-to-look |
| `capture.signal_lost` | https://howtoirl.org/fix/picture-frozen |
| `audio.silent` | https://howtoirl.org/fix/no-sound-or-alerts |
| `link.idle_connected` | https://howtoirl.org/fix/second-link-idle |
| `stream.standby` | https://howtoirl.org/something-wrong#show-something |
| anything else | https://howtoirl.org/fix |

The section ids were checked against the live pages on 2026-12-05. Pages
move, so the map is configurable: `--fix-guide map.json` merges
`{"default": url, "codes": {code: url}}` over these, and `--fix-base URL`
swaps the origin for a mirror or translation. Only `http(s)` links are
followed.

## The bridge

| Path | What |
| --- | --- |
| `/lamp.html`, `/mod.html` | the pages (`/` links to both) |
| `/status.json` | the latest snapshot (503 until the first poll) |
| `/events` | Server-Sent Events: `config`, `backlog`, `samples`, then `snapshot` and `sample` per poll |
| `/config.json`, `/backlog.json`, `/samples.json`, `/healthz` | page setup, recent changes, sparkline history, liveness |

GET and HEAD only. Every snapshot is checked with the TypeScript validator
before it is served; one that fails is logged and replaced by a minimal
`unknown` snapshot, never sent. Pages carry a Content-Security-Policy with
`default-src 'none'` and hashes for their own inline code. On a loopback
address, requests with a foreign `Host` header get 421 (DNS rebinding).
CORS is off unless `--allow-origin` names an origin.

## Testing

```sh
npm test                 # build, then 90 tests: parsers, synthesizer, scenarios,
                         # bridge over loopback HTTP, CLI processes, pages, and
                         # (with python3 + jsonschema) the Python cross-check
npm run validate:all     # play all 21 scenarios through mock receivers over real
                         # HTTP/SSE, then check every snapshot with both validators
npm run test:browser     # lamp.html and mod.html in headless Chromium (see below)
npm run fixtures:check   # fixtures match scripts/make-fixtures.mjs
npm run ui:check         # ui/*.html match ui/src/
```

**Fixtures.** `fixtures/payloads/` holds single responses for the parser
tests. `fixtures/{sls,mediamtx,nginx}/` hold seven scenarios per receiver
(healthy, offline then live, bitrate collapse, loss and RTT or a quick
reconnect, stale stats, ended, and a showcase), generated from one model of
a feed by `scripts/make-fixtures.mjs`, each with the states it must reach.
A scenario step is a full receiver response, an HTTP error, a hang until
the poll times out, or a refused connection.

**Mock receiver.** `status-lamp mock-receiver --scenario FILE` serves a
scenario on 127.0.0.1 as the real receiver would, step by step (`--advance
request`) or in real time (`--advance time`), so the bridge can be pointed
at it exactly as at a receiver:

```sh
node dist/src/cli.js mock-receiver --scenario fixtures/sls/00-showcase.json --port 8181 --loop
node dist/src/cli.js serve --source sls --url http://127.0.0.1:8181/stats --stream publish/live/feed1
```

**Both validators.** `npm run cross-validate` renders every scenario and
checks each snapshot with the TypeScript package and with
`tools/stream_status.py validate`, unchanged, then feeds them in order to
both reference readers. `npm run validate:all` adds the snapshots captured
from the loopback run. The pages' own reader passes `fixtures/reader/` and
agrees with the Python reader under `tools/conformance.py`.

**Browser check.** `scripts/browser-check.mjs` needs `playwright-core` and a
Chromium it can start; it isn't a dependency. For example:

```sh
mkdir -p .cache/pw && (cd .cache/pw && npm init -y && npm i playwright-core@1.65.1 \
  && node node_modules/playwright-core/cli.js install --only-shell chromium)
STATUS_LAMP_PLAYWRIGHT=.cache/pw npm run test:browser
```

On a bare Linux server Chromium may also need a few system libraries
(`node .cache/pw/node_modules/playwright-core/cli.js install-deps chromium`).

It loads each lamp state at 240, 320 and 400 px in both themes and checks
that the shape and the word are there, text contrast is at least 4.5:1 and
shapes 3:1, nothing scrolls sideways, no request leaves the bridge, the
console stays clean, Tab order and focus rings in the mod view, the skip
link, the copy buttons and the compact overlay mode.

**What has and hasn't met a real receiver.** The response shapes follow each
server's source and documentation, field by field (see
`fixtures/payloads/README.md`), and the whole path from HTTP poll to SSE runs
for real against the mock receivers. No running SLS, MediaMTX or nginx-rtmp
daemon was part of these tests. Captures from real servers are the most
useful contribution: add one as a payload fixture and a parser test.
