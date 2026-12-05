# Draft: an optional clock-uncertainty bound (`cu`) for in-band v0

Status: **draft proposal with simulation evidence.** Nothing here is a decided
rule of stream-status. The numbers come from a seeded Monte Carlo simulation,
not from field captures; the model and its assumptions are listed at the end.
Both the `cu` bounds and the HEVC type-136 time-code layout still need
verification against real hardware encoder and phone (Moblin) captures before
leaving draft.

## The problem

The in-band v0 frame tag carries `t` (the sender's wall clock at capture, ms)
and `ck` (`s` synced, `f` free-running, `u` unknown). A hub that lines up
several live feeds by capture time can use `t` from every feed with
`ck = s`. What it cannot do is tell how good "synced" is. Two clocks that
chrony reports as synced within 6.5 ms and two that it reports within 18.8 ms
(both values measured on real equipment: a single-board encoder and a relay
server) look identical on the wire, but they support different promises:

* lip sync needs the feeds within about **±40 ms**
* frame-exact switching at 60 fps needs them within **16 ms**

## Proposal

Add one optional key to the in-band v0 map:

| Key | Required | Type | Meaning | Expands to |
| --- | --- | --- | --- | --- |
| `cu` | no | uint, 1-65535 | Upper bound on the error of `t`, in milliseconds, rounded up: the sender clock's error bound at the frame's capture time plus the capture timestamp's own uncertainty | `frame.clock_bound_ms` |

Rules for senders:

1. `cu` is a **bound**, not a standard deviation. Send it only with `ck = s`.
2. Compute it **at capture time**, from the time daemon's current bound plus
   the capture path's timestamp uncertainty, and round up. Do not cache it.
3. After a clock step, a loss of sync or any doubt, **omit `cu`** (and set
   `ck` as today) until the daemon's bound is valid again. A stale or
   optimistic `cu` is worse than none (Table 4, last rows).
4. With chrony, `chronyc tracking` documents an absolute bound on the clock
   error: |System time| + Root dispersion + Root delay / 2. With a daemon
   that does not grow its bound between samples, add an allowance for the
   time since the last sample.

Rules for readers and hubs:

1. Unknown keys are already ignored in v0, so `cu` is backwards compatible.
   A missing `cu` means unknown.
2. For a pair of feeds a and b, the hub's guaranteed alignment bound is
   **G = cu_a + cu_b + max(q_a, q_b)**, where q is the timestamp quantization
   (1 ms for `t`; one frame period for a time-code feed). For N feeds, use
   the worst pair.
3. Claim frame-exact only when G <= 16 ms and lip sync only when G <= 40 ms.
   If any feed lacks `cu`, report the alignment as unqualified.
4. G is also the right search window for any content-based refinement
   (audio correlation, a shared flash): a peak outside it is rejected.

Wire cost: `cu` adds at most 6 bytes of CBOR (`62 63 75 19 xx xx`). The
largest possible per-frame timing tag with `cu = 65535` and `f`, `t` at their
uint64 maximum is 62 B of CBOR, inside the 64 B per-frame cap, so the
on-wire budget of a timing tag (132 B after emulation prevention) does not
change. The golden vector `timing-draft-cu` in
[`vectors/golden_vectors.json`](../vectors/golden_vectors.json) has the exact
bytes.

## What the evidence says

1. **The measured bounds sit exactly on the thresholds.** Two 18.8 ms clocks
   give G = 39 ms: lip sync is guaranteed with 1 ms to spare and frame-exact
   never is. Two 6.5 ms clocks give G = 15 ms: frame-exact is guaranteed with
   1 ms to spare (Table 1). A single relay-class clock in a set of feeds is
   enough to lose the frame-exact guarantee.
2. **Without `cu`, a hub is either wrong or silent.** A `ck`-only hub that
   claims frame-exact for synced feeds is wrong in 7 % (2 feeds, typical
   errors) to 87 % (4 feeds, errors near the bound) of instants with
   relay-class clocks, and right every time with 6.5 ms clocks; it cannot
   tell which case it is in (Table 3).
3. **With `cu`, claims are never wrong while the bounds hold.** Across 2-4
   feeds and every bounded error model (typical, uniform, near-the-edge,
   path asymmetry, drift with a growing bound), the `cu`-gated hub made
   0 false claims in 20,000 trials per configuration. With fresh bounds it
   claimed the full tier they allow in 100 % of trials (Tables 3 and 4).
4. **More feeds, more spread.** The worst-pair error grows with feed count:
   with 18.8 ms clocks and errors spread across the bound, the frame-exact
   pass rate falls from 67 % (2 feeds) to 39 % (3) and 21 % (4). With 6.5 ms
   clocks it stays at 100 % for 2-4 feeds (Table 2). The guaranteed bound G
   does not grow with N because it is a worst-pair bound.
5. **`cu` must cover the capture timestamp, not only the clock.** Capture
   jitter outside the bound breaks the tight 6.5 ms tier first: sigma = 2 ms
   gives <= 0.1 % false frame-exact claims, sigma = 4 ms gives 1.3 % (2 feeds)
   to 6.2 % (4 feeds), sigma = 8 ms gives 17-52 % (Table 4). Hence sender
   rule 2.
6. **A bound is only as good as its freshness.** When the reported bound
   grows between clock updates (15 ppm allowance), the 18.8 ms pair loses
   its lip-sync guarantee as soon as the growth passes 0.2 ms (about 13 s):
   ceil(19.0) = 20 and G = 41 ms. Coverage is 37.5 % at up to 64 s since the
   update and 3 % at 256 s, with no false claims. Steps outside the bound
   (2 % of samples) produce 2.9-7.7 % false claims (Table 4). Hence sender
   rules 2 and 3.
7. **A frame-quantized time code cannot support frame-exact claims.** A
   feed that only carries a 60 fps time code adds up to one frame period
   (16.7 ms) of quantization: G becomes 30.7 ms even between 6.5 ms clocks,
   and the empirical frame-exact pass rate drops from 100 % to 76-86 %
   (Table 5). The ms-resolution `t` is the better carrier for sync.
8. **`cu` makes content refinement safe.** A content cue with 10 % false
   peaks searched over ±250 ms has a p99 error above 200 ms. Restricting the
   search to G and taking the median of five measurements brings p99 to
   4.4-7.1 ms and caps the maximum at 10.8 ms (6.5 ms clocks) and 20-43 ms
   (18.8 ms clocks); the same median without the window still reaches
   194-216 ms (Table 6).
9. **"Within 16 ms" is not "the same frame".** Even when every instant passes
   the 16 ms threshold, timestamps alone pick the frame that perfect clocks
   would pick only 42-74 % of the time with 6.5 ms clocks, because two
   non-genlocked 60 fps sources are up to a frame apart anyway. Refinement
   inside the `cu` window raises that to 78-92 % (Table 6). If an
   application needs the identical frame, it needs a content cue or genlock;
   `cu` tells it when timestamps alone are not enough.

## Evidence tables

Seed 20261205, 20,000 trials per configuration, 150 configurations.

**Table 1. What a hub can guarantee from the bounds alone** (G = cu_a + cu_b + max(q_a, q_b); q = 1 ms for a timing tag, one frame for a time code)

| Pair | cu (ms) | G (ms) | Lip sync (<= 40 ms) | Frame-exact (<= 16 ms) |
| --- | --- | --- | --- | --- |
| two relay-class clocks (18.8 ms) | 19 + 19 | 39 | guaranteed | no |
| two single-board clocks (6.5 ms) | 7 + 7 | 15 | guaranteed | guaranteed |
| single-board + relay-class | 7 + 19 | 27 | guaranteed | no |
| single-board + phone time code at 60 fps (6.5 ms clocks) | 7 + 7 | 30.7 | guaranteed | no |
| relay-class + phone time code at 60 fps | 19 + 19 | 54.7 | no | no |

**Table 2. Timestamp alignment error (worst pair) by feed count, timing tags only**

| Clock bounds | Feeds | Model | p50 | p95 | p99 | max | Frame-exact pass | Lip-sync pass |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 6.5 ms (single-board) | 2 | typical | 2.1 | 6.1 | 7.9 | 12.8 | 100 % (100.0-100.0) | 100 % |
| 6.5 ms (single-board) | 2 | uniform | 3.8 | 10.2 | 11.7 | 13.4 | 100 % (100.0-100.0) | 100 % |
| 6.5 ms (single-board) | 3 | typical | 3.5 | 7.2 | 8.9 | 12.7 | 100 % (100.0-100.0) | 100 % |
| 6.5 ms (single-board) | 3 | uniform | 6.5 | 11.3 | 12.3 | 13.6 | 100 % (100.0-100.0) | 100 % |
| 6.5 ms (single-board) | 4 | typical | 4.3 | 7.9 | 9.5 | 12.5 | 100 % (100.0-100.0) | 100 % |
| 6.5 ms (single-board) | 4 | uniform | 8.0 | 11.8 | 12.6 | 13.5 | 100 % (100.0-100.0) | 100 % |
| 18.8 ms (relay) | 2 | typical | 6.1 | 17.3 | 22.6 | 34.2 | 93.0 % (92.6-93.3) | 100 % |
| 18.8 ms (relay) | 2 | uniform | 11.1 | 29.3 | 34.1 | 37.8 | 67.1 % (66.4-67.7) | 100 % |
| 18.8 ms (relay) | 3 | typical | 10.0 | 20.8 | 25.5 | 37.4 | 83.5 % (82.9-84.0) | 100 % |
| 18.8 ms (relay) | 3 | uniform | 18.7 | 32.5 | 35.4 | 37.9 | 38.9 % (38.2-39.6) | 100 % |
| 18.8 ms (relay) | 4 | typical | 12.4 | 23.0 | 27.1 | 38.1 | 73.2 % (72.6-73.8) | 100 % |
| 18.8 ms (relay) | 4 | uniform | 23.2 | 33.9 | 36.1 | 37.9 | 21.3 % (20.8-21.9) | 100 % |
| one 6.5 ms + rest 18.8 ms | 2 | typical | 4.5 | 13.0 | 16.9 | 24.1 | 98.5 % (98.3-98.6) | 100 % |
| one 6.5 ms + rest 18.8 ms | 2 | uniform | 9.5 | 20.4 | 23.1 | 25.6 | 82.5 % (82.0-83.0) | 100 % |
| one 6.5 ms + rest 18.8 ms | 3 | typical | 8.1 | 17.8 | 22.7 | 34.8 | 91.5 % (91.1-91.9) | 100 % |
| one 6.5 ms + rest 18.8 ms | 3 | uniform | 15.6 | 28.9 | 34.0 | 37.5 | 51.9 % (51.2-52.6) | 100 % |
| one 6.5 ms + rest 18.8 ms | 4 | typical | 10.7 | 20.7 | 25.5 | 38.1 | 82.2 % (81.6-82.7) | 100 % |
| one 6.5 ms + rest 18.8 ms | 4 | uniform | 20.1 | 32.6 | 35.4 | 38.0 | 29.2 % (28.5-29.8) | 100 % |

**Table 3. Claims: a `ck`-only hub versus a `cu`-gated hub (frame-exact tier)**

| Clock bounds | Feeds | Model | `ck`-only false claims | `cu`-gated coverage | `cu`-gated false claims |
| --- | --- | --- | --- | --- | --- |
| 6.5 ms (single-board) | 2 | typical | 0 % | 100 % | 0 % |
| 6.5 ms (single-board) | 2 | uniform | 0 % | 100 % | 0 % |
| 6.5 ms (single-board) | 2 | edge | 0 % | 100 % | 0 % |
| 6.5 ms (single-board) | 2 | violation | 2.9 % | 100 % | 2.9 % |
| 6.5 ms (single-board) | 4 | typical | 0 % | 100 % | 0 % |
| 6.5 ms (single-board) | 4 | uniform | 0 % | 100 % | 0 % |
| 6.5 ms (single-board) | 4 | edge | 0 % | 100 % | 0 % |
| 6.5 ms (single-board) | 4 | violation | 7.2 % | 100 % | 7.2 % |
| 18.8 ms (relay) | 2 | typical | 7.0 % | 0 % | 0 % |
| 18.8 ms (relay) | 2 | uniform | 32.9 % | 0 % | 0 % |
| 18.8 ms (relay) | 2 | edge | 49.9 % | 0 % | 0 % |
| 18.8 ms (relay) | 2 | violation | 10.5 % | 0 % | 0 % |
| 18.8 ms (relay) | 4 | typical | 26.8 % | 0 % | 0 % |
| 18.8 ms (relay) | 4 | uniform | 78.7 % | 0 % | 0 % |
| 18.8 ms (relay) | 4 | edge | 87.3 % | 0 % | 0 % |
| 18.8 ms (relay) | 4 | violation | 32.6 % | 0 % | 0 % |
| one 6.5 ms + rest 18.8 ms | 2 | typical | 1.5 % | 0 % | 0 % |
| one 6.5 ms + rest 18.8 ms | 2 | uniform | 17.5 % | 0 % | 0 % |
| one 6.5 ms + rest 18.8 ms | 2 | edge | 50.5 % | 0 % | 0 % |
| one 6.5 ms + rest 18.8 ms | 2 | violation | 4.6 % | 0 % | 0 % |
| one 6.5 ms + rest 18.8 ms | 4 | typical | 17.8 % | 0 % | 0 % |
| one 6.5 ms + rest 18.8 ms | 4 | uniform | 70.8 % | 0 % | 0 % |
| one 6.5 ms + rest 18.8 ms | 4 | edge | 87.4 % | 0 % | 0 % |
| one 6.5 ms + rest 18.8 ms | 4 | violation | 24.4 % | 0 % | 0 % |

**Table 4. Where a bound stops being enough** (typical model; frame-exact tier at 6.5 ms, lip-sync tier at 18.8 ms)

| Effect | Feeds | 6.5 ms: frame-exact coverage / false | 18.8 ms: lip-sync coverage / false |
| --- | --- | --- | --- |
| capture jitter sigma 2 ms (outside cu) | 2 | 100 % / 0 % | 100 % / 0 % |
| capture jitter sigma 2 ms (outside cu) | 4 | 100 % / 0.1 % | 100 % / 0 % |
| capture jitter sigma 4 ms (outside cu) | 2 | 100 % / 1.3 % | 100 % / 0.0 % |
| capture jitter sigma 4 ms (outside cu) | 4 | 100 % / 6.2 % | 100 % / 0.0 % |
| capture jitter sigma 8 ms (outside cu) | 2 | 100 % / 17.4 % | 100 % / 0.5 % |
| capture jitter sigma 8 ms (outside cu) | 4 | 100 % / 52.4 % | 100 % / 2.8 % |
| up to 64 s since clock update (bound grows) | 2 | 77.0 % / 0 % | 37.5 % / 0 % |
| up to 64 s since clock update (bound grows) | 4 | 34.4 % / 0 % | 3.1 % / 0 % |
| up to 256 s since clock update | 2 | 8.4 % / 0 % | 2.9 % / 0 % |
| up to 256 s since clock update | 4 | 0.3 % / 0 % | 0.0 % / 0 % |
| up to 1024 s since clock update | 2 | 0.5 % / 0 % | 0.2 % / 0 % |
| up to 1024 s since clock update | 4 | 0 % / 0 % | 0 % / 0 % |
| 2 % of feed samples step 2-4 x outside the bound | 2 | 100 % / 2.9 % | 100 % / 3.2 % |
| 2 % of feed samples step 2-4 x outside the bound | 4 | 100 % / 7.2 % | 100 % / 7.7 % |

**Table 5. A phone time code in the mix** (one feed quantized to the 60 fps grid, uniform model)

| Clock bounds | Feeds | p99 timing tag only | p99 with time code | Frame-exact pass timing tag only | with time code | G with time code |
| --- | --- | --- | --- | --- | --- | --- |
| 6.5 ms (single-board) | 2 | 11.7 | 23.7 | 100 % | 85.9 % | 30.7 |
| 6.5 ms (single-board) | 4 | 12.6 | 25.0 | 100 % | 75.7 % | 30.7 |
| 18.8 ms (relay) | 2 | 34.1 | 42.2 | 67.1 % | 61.3 % | 54.7 |
| 18.8 ms (relay) | 4 | 36.1 | 45.8 | 21.3 % | 18.9 % | 54.7 |

**Table 6. `cu` as a search window for content refinement** (uniform model; error in ms)

| Clock bounds | Feeds | Estimator | p50 | p99 | max | Frame-exact pass | Frame pick exact |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 6.5 ms (single-board) | 2 | timestamps only | 3.8 | 11.7 | 13.4 | 100 % | 73.6 % |
| 6.5 ms (single-board) | 2 | content cue, 1 shot, no window | 2.3 | 223.5 | 259.1 | 90.7 % | 77.2 % |
| 6.5 ms (single-board) | 2 | content cue, median of 5, no window | 1.2 | 5.4 | 211.4 | 99.8 % | 90.8 % |
| 6.5 ms (single-board) | 2 | timestamps + 1 shot inside cu window | 2.1 | 10.4 | 22.4 | 99.9 % | 83.8 % |
| 6.5 ms (single-board) | 2 | timestamps + median of 5 inside cu window | 1.1 | 4.4 | 10.8 | 100 % | 92.0 % |
| 6.5 ms (single-board) | 4 | timestamps only | 8.0 | 12.6 | 13.5 | 100 % | 41.9 % |
| 6.5 ms (single-board) | 4 | content cue, 1 shot, no window | 6.3 | 251.2 | 456.7 | 74.4 % | 46.3 % |
| 6.5 ms (single-board) | 4 | content cue, median of 5, no window | 3.0 | 9.3 | 216.0 | 99.4 % | 75.5 % |
| 6.5 ms (single-board) | 4 | timestamps + 1 shot inside cu window | 5.4 | 14.9 | 27.3 | 99.3 % | 59.4 % |
| 6.5 ms (single-board) | 4 | timestamps + median of 5 inside cu window | 2.7 | 6.9 | 10.8 | 100 % | 78.1 % |
| 18.8 ms (relay) | 2 | timestamps only | 11.1 | 34.1 | 37.8 | 67.1 % | 37.3 % |
| 18.8 ms (relay) | 2 | content cue, 1 shot, no window | 2.3 | 228.0 | 276.3 | 90.8 % | 77.4 % |
| 18.8 ms (relay) | 2 | content cue, median of 5, no window | 1.2 | 5.3 | 209.8 | 99.8 % | 91.2 % |
| 18.8 ms (relay) | 2 | timestamps + 1 shot inside cu window | 2.3 | 28.8 | 66.4 | 96.2 % | 80.5 % |
| 18.8 ms (relay) | 2 | timestamps + median of 5 inside cu window | 1.1 | 4.5 | 20.2 | 100.0 % | 91.9 % |
| 18.8 ms (relay) | 4 | timestamps only | 23.2 | 36.1 | 37.9 | 21.3 % | 5.9 % |
| 18.8 ms (relay) | 4 | content cue, 1 shot, no window | 6.3 | 259.1 | 467.1 | 73.9 % | 46.2 % |
| 18.8 ms (relay) | 4 | content cue, median of 5, no window | 3.0 | 9.2 | 193.7 | 99.5 % | 75.7 % |
| 18.8 ms (relay) | 4 | timestamps + 1 shot inside cu window | 5.9 | 39.3 | 72.4 | 86.8 % | 52.1 % |
| 18.8 ms (relay) | 4 | timestamps + median of 5 inside cu window | 2.8 | 7.1 | 42.5 | 100.0 % | 77.6 % |

## Open questions

* **Granularity.** Rounding up to whole milliseconds costs at most 1 ms per
  feed. At the 6.5 ms tier that is the difference between G = 14 ms (exact)
  and 15 ms, still within 16 ms. Finer units do not seem worth a wider field.
* **Capture uncertainty.** Senders may not know their capture path's
  timestamp jitter. A conservative per-device constant is a reasonable start;
  the simulation suggests that a few milliseconds matter at the 6.5 ms tier.
* **Field verification.** Real hardware encoder captures and phone (Moblin)
  captures are still needed to check both the capture-path jitter margin in
  `cu` and the HEVC type-136 time-code layout assumptions.
* **Phone time codes.** A legacy time code carries no bound. A hub could take
  a configured bound for such a feed, but should not claim frame-exact with it
  (evidence item 7).
* **Snapshots.** Whether the snapshot format should carry the same bound for
  side-channel consumers is out of scope here.

## Model and assumptions

All tables above come from a seeded Monte Carlo simulation (seed 20261205,
20,000 trials per configuration, 150 configurations).

* One trial is one output instant. Each feed's timestamp error is its clock
  error plus capture jitter minus quantization (1 ms floor for `t`, one
  60 fps frame for a time code).
* Clock error models for a reported bound B: *typical* N(0, (B/3)^2) clipped
  to ±B; *uniform* U(-B, B); *edge* ±B * U(0.8, 1); *asym* a fixed per-feed
  bias a * B with a ~ U(-0.9, 0.9) plus N(0, (B/6)^2); *violation* = typical
  with 2 % of feed samples stepped 2-4 * B outside the bound.
* Drift: up to 15 ppm frequency error for up to 64 / 256 / 1024 s since the
  last update, with the reported bound growing by the same allowance.
* Content cue: 3 ms Gaussian error, 10 % false peaks uniform over ±250 ms,
  independent per measurement.
* Frame pick: random, non-genlocked frame phases per feed; a pick is exact
  when every feed selects the frame that perfect clocks would select.
* Pass rates carry 95 % Wilson intervals (shown in Table 2).

Limitations: the error distributions are assumptions bracketed by the
bound, not fitted to real captures; arrival jitter on the network path is not
part of the model because alignment is on capture time (it decides how long
a hub must buffer, not how well it aligns); the content cue is a stand-in for
whatever correlation a hub actually has.
