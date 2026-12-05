# In-band v0 golden SEI byte vectors

Deterministic byte-level test vectors for [`spec/in-band-v0.md`](../spec/in-band-v0.md),
covering H.264 (NAL type 6) and HEVC (prefix SEI type 39) wire framing,
emulation prevention, draft extensions, HEVC type-136 time codes, multi-frame
sequences and reader rejection cases.

These sit beside the single-message fixtures in [`fixtures/in-band/`](../fixtures/in-band/)
without changing [`fixtures/manifest.json`](../fixtures/manifest.json).

## Files

- [`golden_vectors.json`](golden_vectors.json): 25 deterministic vectors with
  CBOR hex, H.264/HEVC SEI NAL hex, emulation-prevention byte counts and
  offsets, byte-budget checks, expanded v0 objects and binary slice metadata.
- [`golden_vectors.bin`](golden_vectors.bin): raw Annex B concatenation of
  every NAL unit in `golden_vectors.json`, each prefixed by the 4-byte start
  code `00 00 00 01`. Every slice in the JSON records its `offset`, `length`
  and `sha256` inside this file.

## What is covered

| Group | Vectors | Notes |
| --- | --- | --- |
| Per-frame timing tags | `timing-minimal`, `timing-max-fields`, `timing-draft-cu`, `ep-adversarial-timing` | Fits within 64 B CBOR and 132 B wire after escaping. `timing-draft-cu` includes the draft optional `cu` key ([`docs/draft-in-band-clock-bound-cu.md`](../docs/draft-in-band-clock-bound-cu.md)), which v0 readers ignore. |
| Sender-extension detail tags | `detail-untrimmed`, `detail-trimmed`, `detail-omitted`, `detail-stale-samples`, `ep-adversarial-detail` | Exercises an example unknown extension key (`x_ext_tx`) within the 240 B CBOR / 396 B wire cap, deterministic row trimming and full omission when an extension does not fit. |
| HEVC type-136 time codes | `legacy136-basic`, `legacy136-fine-vs-ms`, `legacy136-ntsc` | Moblin-style HEVC SEI payload type 136 (`time_code`), 24 B wire reserve per access unit. |
| Multi-frame sequences | `bframe-reorder-h264`, `bframe-reorder-hevc`, `midnight-rollover-hevc`, `generation-change-h264` | Decode vs presentation order with B-frames, UTC midnight rollover (`23:59:59.950` to `00:00:00.050`) and `source.boot` generation reset. |
| Emulation-prevention stress | `ep-worst-zeros-256`, `ep-pattern-00000x`, `ep-naive-overflow` | Shows why wire budgets must be checked after inserting `0x03` emulation-prevention bytes, not before. |
| Reader rejection and isolation | `reader-duplicate-key`, `reader-malformed-detail-keeps-timing`, `reader-oversize`, `reader-unknown-uuid`, `reader-conflicting-tags`, `reader-truncated-size` | Complete Annex B access units exercising duplicate CBOR keys, malformed extensions, >256 B payloads, foreign UUIDs, conflicting tags and truncated SEI lengths. |

## Verification

Run the standalone Python verifier (standard library only, checked against
[`tools/stream_status.py`](../tools/stream_status.py)):

```sh
python3 tools/verify_inband_vectors.py
```

## Draft status

Two parts still need verification against real hardware encoder and phone
(Moblin) captures before leaving draft:

- The HEVC type-136 `time_code` bit layout (`legacy136-*` and the HEVC
  sequences) matches HEVC Annex D.2.27 and FFmpeg's parser, but has not yet
  been checked byte-for-byte against a live phone capture.
- The draft `cu` field (`timing-draft-cu`) and its alignment bounds are backed
  by Monte Carlo simulation in
  [`docs/draft-in-band-clock-bound-cu.md`](../docs/draft-in-band-clock-bound-cu.md),
  not field captures.
