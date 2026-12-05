#!/usr/bin/env python3
"""Verify vectors/golden_vectors.json and vectors/golden_vectors.bin against spec/in-band-v0.md.

Uses only the Python standard library and tools/stream_status.py.
"""
from __future__ import annotations

import hashlib
import json
import pathlib
import sys
from typing import Any

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
import stream_status as ss  # noqa: E402

VECTORS_DIR = ROOT / "vectors"
JSON_PATH = VECTORS_DIR / "golden_vectors.json"
BIN_PATH = VECTORS_DIR / "golden_vectors.bin"

START_CODE = b"\x00\x00\x00\x01"
H264_SEI_HEADER = b"\x06"
HEVC_PREFIX_SEI_HEADER = b"\x4e\x01"
SEI_USER_DATA_UNREGISTERED = 5
SEI_TIME_CODE = 136
MAX_UNREGISTERED_PAYLOAD = 256  # 16-byte UUID + 240-byte CBOR cap


def unescape(ebsp: bytes) -> bytes:
    out, zeros = bytearray(), 0
    for byte in ebsp:
        if zeros >= 2 and byte == 3:
            zeros = 0
            continue
        out.append(byte)
        zeros = zeros + 1 if byte == 0 else 0
    return bytes(out)


def ep_positions(rbsp: bytes) -> list[int]:
    positions, zeros, out_len = [], 0, 0
    for byte in rbsp:
        if zeros >= 2 and byte <= 3:
            positions.append(out_len)
            out_len += 1
            zeros = 0
        out_len += 1
        zeros = zeros + 1 if byte == 0 else 0
    return positions


def header_for(codec: str) -> bytes:
    if codec == "h264":
        return H264_SEI_HEADER
    if codec == "hevc":
        return HEVC_PREFIX_SEI_HEADER
    raise ValueError(f"unknown codec {codec!r}")


def parse_sei_rbsp(rbsp: bytes) -> tuple[list[tuple[int, bytes]], str | None]:
    messages: list[tuple[int, bytes]] = []
    pos, end = 0, len(rbsp)
    while pos < end:
        if rbsp[pos] == 0x80 and all(b == 0 for b in rbsp[pos + 1:]):
            return messages, None
        payload_type = 0
        while pos < end and rbsp[pos] == 0xFF:
            payload_type += 255
            pos += 1
        if pos >= end:
            return messages, "truncated payload type"
        payload_type += rbsp[pos]
        pos += 1
        size = 0
        while pos < end and rbsp[pos] == 0xFF:
            size += 255
            pos += 1
        if pos >= end:
            return messages, "truncated payload size"
        size += rbsp[pos]
        pos += 1
        if pos + size > end:
            return messages, f"payload size {size} runs past NAL ({end - pos} bytes left)"
        messages.append((payload_type, rbsp[pos:pos + size]))
        pos += size
    return messages, "missing rbsp_trailing_bits"


def split_annexb(data: bytes) -> list[bytes]:
    nals: list[bytes] = []
    i, n = 0, len(data)
    starts: list[int] = []
    while i + 3 <= n:
        if data[i] == 0 and data[i + 1] == 0 and data[i + 2] == 1:
            starts.append(i + 3)
            i += 3
            continue
        i += 1
    for idx, start in enumerate(starts):
        if idx + 1 < len(starts):
            end = starts[idx + 1] - 3
            while end > start and data[end - 1] == 0:
                end -= 1
        else:
            end = n
        nals.append(data[start:end])
    return nals


def decode_cbor_strict(data: bytes) -> Any:
    """Strict deterministic CBOR decoder that also rejects duplicate map keys."""
    value, end = _decode_strict(data, 0)
    if end != len(data):
        raise ss.CborError("trailing bytes")
    return value


def _decode_strict(data: bytes, pos: int) -> tuple[Any, int]:
    if pos >= len(data):
        raise ss.CborError("truncated")
    initial = data[pos]
    major, info = initial >> 5, initial & 0x1F
    pos += 1
    if major == 7:
        if info == 20:
            return False, pos
        if info == 21:
            return True, pos
        if info == 22:
            return None, pos
        raise ss.CborError("floats and other simple values are not allowed in-band")
    if info < 24:
        value = info
    elif info in (24, 25, 26, 27):
        size = 1 << (info - 24)
        if pos + size > len(data):
            raise ss.CborError("truncated")
        value = int.from_bytes(data[pos:pos + size], "big")
        pos += size
    else:
        raise ss.CborError("indefinite lengths are not allowed in-band")
    if major == 0:
        return value, pos
    if major == 1:
        return -1 - value, pos
    if major == 3:
        if pos + value > len(data):
            raise ss.CborError("truncated")
        return data[pos:pos + value].decode("utf-8"), pos + value
    if major == 4:
        items = []
        for _ in range(value):
            item, pos = _decode_strict(data, pos)
            items.append(item)
        return items, pos
    if major == 5:
        result: dict[str, Any] = {}
        for _ in range(value):
            key, pos = _decode_strict(data, pos)
            if not isinstance(key, str):
                raise ss.CborError("map keys must be text")
            if key in result:
                raise ss.CborError(f"duplicate map key {key!r}")
            result[key], pos = _decode_strict(data, pos)
        return result, pos
    raise ss.CborError("byte strings and tags are not allowed in-band")


def decode_time_code(payload: bytes) -> dict[str, int | bool]:
    """Decode one HEVC D.2.27 time_code clock timestamp."""
    pos = 0

    def get(bits: int) -> int:
        nonlocal pos
        if pos + bits > len(payload) * 8:
            raise ValueError("time_code payload truncated")
        val = 0
        for _ in range(bits):
            byte = payload[pos >> 3]
            val = (val << 1) | ((byte >> (7 - (pos & 7))) & 1)
            pos += 1
        return val

    num_clock_ts = get(2)
    if num_clock_ts != 1:
        raise ValueError(f"expected num_clock_ts=1, got {num_clock_ts}")
    if not get(1):
        raise ValueError("clock_timestamp_flag is 0")
    get(1)  # units_field_based_flag
    counting_type = get(5)
    full = bool(get(1))
    get(1)  # discontinuity_flag
    get(1)  # cnt_dropped_flag
    n_frames = get(9)
    if not full:
        raise ValueError("expected full_timestamp_flag=1")
    seconds = get(6)
    minutes = get(6)
    hours = get(5)
    offset_len = get(5)
    offset = 0
    if offset_len:
        raw = get(offset_len)
        offset = raw - (1 << offset_len) if raw >> (offset_len - 1) else raw
    return {
        "hours": hours,
        "minutes": minutes,
        "seconds": seconds,
        "n_frames": n_frames,
        "full_timestamp": full,
        "counting_type": counting_type,
        "time_offset": offset,
    }


def check_nal_entry(
    label: str,
    codec: str,
    entry: dict[str, Any],
    bin_data: bytes,
    failures: list[str],
    slices_seen: list[int],
) -> list[tuple[int, bytes]]:
    raw = bytes.fromhex(entry["hex"])
    hdr = header_for(codec)
    if not raw.startswith(hdr):
        failures.append(f"{label}: NAL header does not match {codec}")
        return []
    ebsp = raw[len(hdr):]
    rbsp = unescape(ebsp)
    if ss._escape(rbsp) != ebsp:
        failures.append(f"{label}: emulation-prevention round-trip mismatch")
    ep_pos = [p + len(hdr) for p in ep_positions(rbsp)]
    if ep_pos != entry["ep_positions"]:
        failures.append(f"{label}: ep_positions {ep_pos} != {entry['ep_positions']}")
    if len(ebsp) - len(rbsp) != entry["ep_bytes"]:
        failures.append(f"{label}: ep_bytes mismatch")
    if len(rbsp) != entry["rbsp"]:
        failures.append(f"{label}: rbsp length mismatch")
    if len(raw) != entry["nal"]:
        failures.append(f"{label}: nal length mismatch")
    if len(START_CODE) + len(raw) != entry["wire"]:
        failures.append(f"{label}: wire length mismatch")
    if len(START_CODE) + len(hdr) + len(rbsp) != entry["pre_ep_wire"]:
        failures.append(f"{label}: pre_ep_wire mismatch")
    if "limit" in entry and (entry["wire"] <= entry["limit"]) != entry["within_limit"]:
        failures.append(f"{label}: within_limit flag disagrees with wire <= limit")

    # Binary slice check
    binfo = entry["bin"]
    chunk = bin_data[binfo["offset"]:binfo["offset"] + binfo["length"]]
    expected_chunk = START_CODE + raw
    if chunk != expected_chunk:
        failures.append(f"{label}: binary slice at {binfo['offset']}..+{binfo['length']} differs")
    if hashlib.sha256(chunk).hexdigest() != binfo["sha256"]:
        failures.append(f"{label}: binary slice sha256 differs")
    slices_seen.append(binfo["length"])

    messages, err = parse_sei_rbsp(rbsp)
    if err is not None:
        failures.append(f"{label}: SEI parse error: {err}")
        return []
    if sum(len(p) for _, p in messages) != entry["payload"]:
        failures.append(f"{label}: SEI payload length mismatch")
    return messages


def verify_all() -> int:
    doc = json.loads(JSON_PATH.read_text(encoding="utf-8"))
    bin_data = BIN_PATH.read_bytes()
    failures: list[str] = []
    slices_seen: list[int] = []

    if doc.get("v") != 0:
        failures.append(f"unexpected version {doc.get('v')!r}")
    if doc.get("uuid") != ss.INBAND_UUID.hex():
        failures.append(f"uuid {doc.get('uuid')!r} != {ss.INBAND_UUID.hex()!r}")
    if hashlib.sha256(bin_data).hexdigest() != doc.get("bin_sha256"):
        failures.append("golden_vectors.bin sha256 mismatch")

    vectors = doc["vectors"]
    for vec in vectors:
        vid = vec["id"]
        kind = vec["kind"]

        if kind in ("timing", "detail"):
            cbor_raw = bytes.fromhex(vec["cbor_hex"])
            if len(cbor_raw) != vec["cbor_bytes"]:
                failures.append(f"{vid}: cbor_bytes mismatch")
            if len(cbor_raw) > vec["cbor_limit"]:
                failures.append(f"{vid}: cbor_bytes {len(cbor_raw)} > limit {vec['cbor_limit']}")
            try:
                decoded = decode_cbor_strict(cbor_raw)
                if ss.cbor_encode(decoded) != cbor_raw:
                    failures.append(f"{vid}: non-deterministic CBOR encoding")
                expanded = ss.inband_expand(cbor_raw)
                if expanded != vec["expanded"]:
                    failures.append(f"{vid}: expanded mismatch with stream_status.inband_expand")
            except ss.CborError as err:
                failures.append(f"{vid}: CBOR / expand failed: {err}")

            for codec in ("h264", "hevc"):
                entry = vec["nal"][codec]
                if not entry["within_limit"]:
                    failures.append(f"{vid} ({codec}): exceeds wire budget")
                if ss.sei_nal(cbor_raw, codec).hex() != entry["hex"]:
                    failures.append(f"{vid} ({codec}): NAL hex differs from stream_status.sei_nal")
                msgs = check_nal_entry(f"{vid}:{codec}", codec, entry, bin_data, failures, slices_seen)
                if len(msgs) != 1 or msgs[0][0] != SEI_USER_DATA_UNREGISTERED:
                    failures.append(f"{vid} ({codec}): expected single type-5 SEI message")
                elif msgs[0][1] != ss.INBAND_UUID + cbor_raw:
                    failures.append(f"{vid} ({codec}): SEI payload != UUID + CBOR")

        elif kind == "legacy136":
            entry = vec["nal"]["hevc"]
            if not entry["within_limit"]:
                failures.append(f"{vid}: exceeds legacy136 reserve")
            msgs = check_nal_entry(f"{vid}:hevc", "hevc", entry, bin_data, failures, slices_seen)
            if len(msgs) != 1 or msgs[0][0] != SEI_TIME_CODE:
                failures.append(f"{vid}: expected single type-136 SEI message")
            else:
                payload = msgs[0][1]
                if payload.hex() != vec["payload_hex"]:
                    failures.append(f"{vid}: payload_hex mismatch")
                decoded_tc = decode_time_code(payload)
                if decoded_tc != vec["decoded"]:
                    failures.append(f"{vid}: decoded time_code {decoded_tc} != {vec['decoded']}")

        elif kind == "sequence":
            codec = vec["codec"]
            frames = vec["frames"]
            for frame in frames:
                idx = frame["decode_index"]
                msgs = check_nal_entry(
                    f"{vid}[{idx}]:tag", codec, frame["tag"], bin_data, failures, slices_seen
                )
                if len(msgs) != 1 or msgs[0][0] != SEI_USER_DATA_UNREGISTERED:
                    failures.append(f"{vid}[{idx}]: expected single type-5 SEI message")
                else:
                    payload = msgs[0][1]
                    if not payload.startswith(ss.INBAND_UUID):
                        failures.append(f"{vid}[{idx}]: wrong UUID")
                    else:
                        cbor_raw = payload[len(ss.INBAND_UUID):]
                        try:
                            expanded = ss.inband_expand(cbor_raw)
                            if expanded["source"]["boot"] != frame["b"]:
                                failures.append(f"{vid}[{idx}]: boot mismatch")
                            if expanded["frame"]["number"] != frame["f"]:
                                failures.append(f"{vid}[{idx}]: frame number mismatch")
                            if expanded["frame"]["wall_ms"] != frame["t"]:
                                failures.append(f"{vid}[{idx}]: wall_ms mismatch")
                            if expanded["frame"]["wall_ms"] != frame["read"]["wall_ms"]:
                                failures.append(f"{vid}[{idx}]: read.wall_ms mismatch")
                            if expanded["frame"]["number"] != frame["read"]["number"]:
                                failures.append(f"{vid}[{idx}]: read.number mismatch")
                        except ss.CborError as err:
                            failures.append(f"{vid}[{idx}]: expand failed: {err}")
                if "legacy136" in frame:
                    tc_msgs = check_nal_entry(
                        f"{vid}[{idx}]:legacy136", codec, frame["legacy136"], bin_data, failures, slices_seen
                    )
                    if len(tc_msgs) != 1 or tc_msgs[0][0] != SEI_TIME_CODE:
                        failures.append(f"{vid}[{idx}]: expected single type-136 message")
                    else:
                        tc = decode_time_code(tc_msgs[0][1])
                        expected_tc = frame["time_code"]
                        got_tc = [tc["hours"], tc["minutes"], tc["seconds"], tc["n_frames"]]
                        if got_tc != expected_tc:
                            failures.append(f"{vid}[{idx}]: time_code {got_tc} != {expected_tc}")
            expected_order = [
                {"pts": f["pts"], "f": f["f"], "t": f["t"]}
                for f in sorted(frames, key=lambda item: item["pts"])
            ]
            if expected_order != vec["presentation_order"]:
                failures.append(f"{vid}: presentation_order mismatch")

        elif kind == "adversarial":
            body = bytes.fromhex(vec["body_hex"])
            if len(body) != vec["body_bytes"]:
                failures.append(f"{vid}: body_bytes mismatch")
            expect_fits = vec["expect"] == "fits"
            for codec in ("h264", "hevc"):
                entry = vec["nal"][codec]
                if ss.sei_nal(body, codec).hex() != entry["hex"]:
                    failures.append(f"{vid} ({codec}): NAL hex differs from stream_status.sei_nal")
                check_nal_entry(f"{vid}:{codec}", codec, entry, bin_data, failures, slices_seen)
                if entry["within_limit"] != expect_fits:
                    failures.append(f"{vid} ({codec}): within_limit != expected ({vec['expect']})")
                naive = entry["pre_ep_wire"] <= entry["limit"]
                if naive != vec["naive_pre_ep_check"][codec]:
                    failures.append(f"{vid} ({codec}): naive_pre_ep_check mismatch")

        elif kind == "reader":
            codec = vec["codec"]
            hdr = header_for(codec)
            nals = split_annexb(bytes.fromhex(vec["au_hex"]))
            tags_decoded: list[tuple[dict[str, Any], dict[str, Any]]] = []
            errors: list[str] = []
            for raw_nal in nals:
                if not raw_nal.startswith(hdr):
                    continue
                rbsp = unescape(raw_nal[len(hdr):])
                msgs, err = parse_sei_rbsp(rbsp)
                if err is not None:
                    errors.append(err)
                for ptype, payload in msgs:
                    if ptype != SEI_USER_DATA_UNREGISTERED:
                        continue
                    if not payload.startswith(ss.INBAND_UUID):
                        continue
                    if len(payload) > MAX_UNREGISTERED_PAYLOAD:
                        errors.append("oversize payload")
                        continue
                    cbor_raw = payload[len(ss.INBAND_UUID):]
                    try:
                        raw_map = decode_cbor_strict(cbor_raw)
                        expanded = ss.inband_expand(cbor_raw)
                        tags_decoded.append((raw_map, expanded))
                    except ss.CborError as cerr:
                        errors.append(str(cerr))

            if len(tags_decoded) > 1:
                unique = {json.dumps(exp, sort_keys=True) for _, exp in tags_decoded}
                if len(unique) > 1:
                    tags_decoded = []
                    errors.append("conflicting tags on one AU")

            tagged = len(tags_decoded) == 1
            if tagged != vec["expect"]["tagged"]:
                failures.append(f"{vid}: tagged={tagged}, expected {vec['expect']['tagged']}")
            if "errors" in vec["expect"] and vec["expect"]["errors"] == [] and errors:
                failures.append(f"{vid}: expected no errors, got {errors}")
            if vid == "reader-malformed-detail-keeps-timing":
                if not tagged or "x_ext_tx" not in tags_decoded[0][0]:
                    failures.append(f"{vid}: expected valid timing tag carrying malformed x_ext_tx")
                else:
                    rows = tags_decoded[0][0]["x_ext_tx"].get("l", [])
                    if not rows or rows[0][1] in (0, 1, 2, 3):
                        failures.append(f"{vid}: expected invalid link state in x_ext_tx")

        else:
            failures.append(f"{vid}: unknown vector kind {kind!r}")

    if sum(slices_seen) != len(bin_data):
        failures.append(f"binary slice coverage {sum(slices_seen)} B != file size {len(bin_data)} B")

    for msg in failures:
        print(f"FAIL {msg}")
    print(
        f"{len(vectors)} golden vectors verified "
        f"({len(slices_seen)} binary slices, {len(bin_data)} B, {len(failures)} failures)"
    )
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(verify_all())
