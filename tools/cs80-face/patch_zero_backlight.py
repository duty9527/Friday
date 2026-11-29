#!/usr/bin/env python3
"""Patch QDisplay 0.3.0 APP2 firmware to support true hardware backlight-off at brightness=0."""

from __future__ import annotations

import hashlib
from pathlib import Path
import struct
import sys
from typing import Tuple
import zlib

CRC_OFF = 8

# Site 1: CTL_BRIGHTNESS range check at 0x60264764 (10 bytes)
#   Orig:    ldr r3,[r4,#0xc]; subs r2,r3,#5; cmp r2,#0x5f; bhi.w ...
#   Patched: ldr r3,[r4,#0xc]; mov r2,r3;     cmp r2,#0x64; bhi.w ...  (allows 0..100 step 5)
SITE1_ORIG = bytes.fromhex("e3685a1f5f2a3ff6ddab")
SITE1_PATCHED = bytes.fromhex("e3681a46642a3ff6ddab")

# Site 2: set_backlight(r0=on, r1=brightness) entry at 0x6026074c (38 bytes in-place)
#   Forces on=0 (GPIO8 cleared, PWM stopped) whenever brightness==0.
SITE2_ORIG = bytes.fromhex(
    "0446287883b0894640f2ac17002800f09280c8f2f00740f2b01b3b78c8f2f00bdbb2a3425ad0"
)
SITE2_PATCHED = bytes.fromhex(
    "002908bf00200446287883b0894640f2ac17c8f2f00740f2b01bc8f2f00b10b13b78a3425ad0"
)


def compute_crc32(data: bytes) -> int:
    buf = bytearray(data)
    buf[CRC_OFF : CRC_OFF + 4] = b"\x00\x00\x00\x00"
    return zlib.crc32(bytes(buf)) & 0xFFFFFFFF


def stored_crc32(data: bytes) -> int:
    return struct.unpack_from("<I", data, CRC_OFF)[0]


def check_app2(data: bytes) -> None:
    if len(data) < 128:
        raise ValueError(f"Firmware too small ({len(data)} B)")
    if data[:4] not in (b"2PPA", b"APP2"):
        raise ValueError(f"Invalid APP2 magic: {data[:4]!r}")
    declared = struct.unpack_from("<I", data, 4)[0]
    if declared != len(data):
        raise ValueError(f"Declared length {declared} != actual {len(data)}")
    if stored_crc32(data) != compute_crc32(data):
        raise ValueError(
            f"APP2 CRC32 mismatch: stored={stored_crc32(data):#010x} computed={compute_crc32(data):#010x}"
        )


def fix_crc32(data: bytearray) -> bytes:
    struct.pack_into("<I", data, CRC_OFF, compute_crc32(bytes(data)))
    return bytes(data)


def patch_firmware(data: bytes) -> Tuple[bytes, bool]:
    """Patch 0.3.0 APP2 binary in-memory. Returns (patched_bytes, changed)."""
    check_app2(data)

    s1_orig = data.count(SITE1_ORIG)
    s1_done = data.count(SITE1_PATCHED)
    s2_orig = data.count(SITE2_ORIG)
    s2_done = data.count(SITE2_PATCHED)

    if s1_orig == 0 and s1_done == 1 and s2_orig == 0 and s2_done == 1:
        return bytes(data), False

    if s1_orig != 1 or s1_done != 0:
        raise ValueError(f"Unexpected site1 fingerprint count (orig={s1_orig}, patched={s1_done})")
    if s2_orig != 1 or s2_done != 0:
        raise ValueError(f"Unexpected site2 fingerprint count (orig={s2_orig}, patched={s2_done})")

    out = bytearray(data)
    pos1 = out.index(SITE1_ORIG)
    pos2 = out.index(SITE2_ORIG)
    out[pos1 : pos1 + len(SITE1_ORIG)] = SITE1_PATCHED
    out[pos2 : pos2 + len(SITE2_ORIG)] = SITE2_PATCHED
    fixed = fix_crc32(out)
    check_app2(fixed)
    return fixed, True


def main() -> int:
    if len(sys.argv) != 3 or sys.argv[1] in ("-h", "--help"):
        print("Usage: python3 patch_zero_backlight.py <in.bin> <out.bin>", file=sys.stderr)
        return 2
    src = Path(sys.argv[1])
    dst = Path(sys.argv[2])
    raw = src.read_bytes()
    patched, changed = patch_firmware(raw)
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_bytes(patched)
    print(
        f"patched={changed} bytes={len(patched)} crc32={stored_crc32(patched):#010x} "
        f"sha256={hashlib.sha256(patched).hexdigest()[:16]}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
