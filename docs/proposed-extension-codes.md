# Proposed extension codes for v0 (draft RFC)

Draft proposal. [`codes/v0.json`](../codes/v0.json) and [`spec/v0.md`](../spec/v0.md)
are unchanged while these codes are reviewed. The machine-readable draft registry
lives in [`drafts/proposed-codes-v0-ext.json`](../drafts/proposed-codes-v0-ext.json).

## Why nine new codes

v0 starts with ten codes covering bonded uplinks, long camera and audio outages,
standby screens, and power supervision. Two gaps show up quickly in practice:

1. **What an ingest receiver sees (5 codes).** Common IRL receivers (SRT Live
   Server, MediaMTX, nginx-rtmp) already measure bitrate, SRT packet loss and
   late drops, round-trip time, feed disconnects, and whether their own stats
   endpoint is still updating. [`adapters/receiver-stats/`](../adapters/receiver-stats/README.md)
   publishes these under `x_statuslamp.` today so every snapshot passes
   unmodified v0 validation.
2. **Short degradation and hub-side faults (4 codes).** `capture.signal_lost`
   waits for two stalled 5 s samples (roughly 10 to 15 s) and `audio.silent`
   waits for 10 s of digital silence. Both catch full outages, not short or
   repeated picture freezes, brief audio dropouts, wrong-source audio mix
   changes, or a single platform output dropping frames. Because the spec says a
   code never changes meaning (section 5), new codes are cleaner than tightening
   existing v0 thresholds.

## Namespace reconciliation

All nine proposed codes fit inside the existing v0 `areas` list with zero
collisions against `codes/v0.json` or against each other.

| Area | Existing in `codes/v0.json` | Proposed in `drafts/proposed-codes-v0-ext.json` |
| --- | --- | --- |
| `stream` | `stream.standby` | `stream.feed_stopped` |
| `capture` | `capture.signal_lost` | `capture.frames_held` |
| `audio` | `audio.silent` | `audio.dropouts`, `audio.mix_changed` |
| `power` | `power.on_reserve`, `power.weak_input`, `power.input_resting`, `power.shutting_down`, `power.protection_reduced`, `power.board_not_reporting` | none |
| `link` | `link.idle_connected` | none |
| `transport` | none | `transport.low_bitrate`, `transport.packet_loss`, `transport.high_rtt` |
| `relay` | none | `relay.stats_stale` |
| `upstream` | none | `upstream.frames_dropped` |

`heat`, `hardware`, `hub`, and `platform` remain unused by both `codes/v0.json`
and this draft.

## Receiver and transport codes (5)

These five codes describe what an ingest server observes on the incoming feed
and on its own stats endpoint. While they remain in draft,
`adapters/receiver-stats` emits them with the `x_statuslamp.` owner prefix.

| Proposed code | Current adapter code | Subject kind | Default severity | Evidence keys |
| --- | --- | --- | --- | --- |
| `transport.low_bitrate` | `x_statuslamp.transport.low_bitrate` | `transport` | `warning` (escalates to `critical`) | `transport.bitrate` (`bit/s`), `transport.bitrate_floor` (`bit/s`) |
| `transport.packet_loss` | `x_statuslamp.transport.packet_loss` | `transport` | `warning` (escalates to `critical`) | `transport.loss_ratio` (unitless), `transport.lost_packets` (`count`), `transport.dropped_packets` (`count`) |
| `transport.high_rtt` | `x_statuslamp.transport.high_rtt` | `transport` | `warning` | `transport.rtt` (`ms`), `transport.latency` (`ms`) |
| `stream.feed_stopped` | `x_statuslamp.stream.feed_stopped` | `stream` | `warning` | `stream.down_ms` (`ms`), `stream.live_ms` (`ms`), `stream.gap_ms` (`ms`) |
| `relay.stats_stale` | `x_statuslamp.relay.stats_stale` | `relay` | `warning` | `relay.failure` (enum), `relay.stale_ms` (`ms`), `relay.http_status` (unitless) |

Key behavior across all five:

- **Worse at once, better after a hold.** Transport findings raise or escalate
  on the first bad poll and lower or clear after 10 s of healthy samples (or
  immediately when the feed stops).
- **Ramp-up grace.** `transport.low_bitrate` does not judge the first 4 s of a
  new connection while the encoder ramps up.
- **No false green on stale stats.** When `relay.stats_stale` is active (after
  6 s / 3 bad or frozen polls), `live.state` becomes `unknown` and open findings
  become `unknown`.
- **No guessed intent on disconnect.** `stream.feed_stopped` uses `warning`
  because a receiver cannot tell whether the operator ended the stream on
  purpose. It stays active for up to 10 minutes after disconnect, then drops so
  an idle receiver reads offline cleanly.

## Viewer-signal and hub-side codes (4)

These four codes cover viewer-visible degradation that sits below v0's full
outage rules or happens at the hub/output stage.

| Proposed code | Subject kind | Default severity | Confidence | Evidence keys |
| --- | --- | --- | --- | --- |
| `capture.frames_held` | `capture` | `warning` | `measured` | `capture.holds` (`count`), `capture.longest_hold_ms` (`ms`), `capture.input` (enum) |
| `audio.dropouts` | `audio` | `warning` | `likely` | `audio.gaps` (`count`), `audio.longest_gap_ms` (`ms`) |
| `upstream.frames_dropped` | `upstream` | `warning` | `measured` | `upstream.dropped_frames` (`count`), `upstream.send_rate` (`bit/s`), `upstream.backlog_ms` (`ms`) |
| `audio.mix_changed` | `audio` | `info` | `measured` | `audio.inputs_active` (`count`), `audio.inputs_muted` (`count`), `audio.change` (enum) |

Key behavior and interactions with existing v0 codes:

- **`capture.frames_held`** fires on a single hold of 1 s or more, or three
  holds of 0.5 s or more within 30 s, and clears after 30 s without such a hold.
  It reuses `capture.input` with the same enum values as `capture.signal_lost`.
  A long stall raises both codes instead of changing `capture.signal_lost`.
- **`audio.dropouts`** fires on a digital-silence gap of 3 s or more, or three
  gaps of 2 s or more within 60 s, and clears after 60 s without such a gap.
  Confidence is `likely` because quiet ambient scenes can produce near-silent
  gaps. A 10 s silence raises `audio.silent` alongside it.
- **`upstream.frames_dropped`** reports per-platform output drops (30 or more
  dropped frames in 10 s, or send backlog above 2000 ms for 5 s; clears after
  30 s clean with backlog under 500 ms). The subject `id` names the output,
  never an account name or stream key.
- **`audio.mix_changed`** is `info`, not an alarm. It stays active for 30 s
  after a program audio input is switched, muted, or unmuted so a reader or
  moderator can see why the sound changed even when the program meter is not
  silent.

## Open items before promotion to `codes/v0.json`

1. **Unitless numeric evidence (`transport.loss_ratio`, `relay.http_status`).**
   Every numeric evidence key in `codes/v0.json` currently declares a `unit`
   from `["bit/s", "ms", "count", "dB", "V", "A", "W", "Cel"]`. In this draft,
   `transport.loss_ratio` (a 0 to 1 fraction) and `relay.http_status` (an HTTP
   status code) have empty specs `{}`. Before merging into `codes/v0.json`,
   decide whether to add a unit (such as `ratio` or `%`), add explicit
   validator support for unitless numeric keys (checking number type and
   forbidding a `unit`), or replace `relay.http_status` with a different
   representation.
2. **Escalating severity on one code.** `transport.low_bitrate` and
   `transport.packet_loss` escalate from `warning` to `critical` when bitrate
   collapses or late drops reach 5%. Confirm whether `codes/v0.json` should keep
   a single default `severity` per code while allowing escalation in the rule,
   or split severe collapse into separate codes.
3. **Clean-footage false-positive tuning.** `capture.frames_held` and
   `audio.dropouts` can fire briefly on quiet scenes or minor non-disruptive
   frame holds. Both need a threshold pass across more clean recordings before
   freezing their default rules.
4. **Live sender validation for proxy-motivated codes.** `upstream.frames_dropped`
   and `audio.mix_changed` need real hub/encoder telemetry traces to verify
   their default thresholds and clear windows.
5. **Real receiver payload captures.** `adapters/receiver-stats` fixtures follow
   each server's source and docs, but have not yet been checked against live
   captures from running SRT Live Server, MediaMTX, and nginx-rtmp daemons.
   Verify those captures before migrating the adapter from `x_statuslamp.*` to
   registered codes.
