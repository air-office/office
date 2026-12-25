#!/usr/bin/env python3
"""Extract one exact file from a digest-verified GitHub Actions artifact wrapper."""
from __future__ import annotations
import argparse
from pathlib import Path
import shutil
import stat
import zipfile

MAX_ARCHIVE = 300 * 1024 * 1024

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", required=True)
    parser.add_argument("--entry", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    archive = Path(args.archive)
    output = Path(args.output)
    if output.exists() or output.is_symlink():
        raise SystemExit("Output path must not already exist.")
    if archive.stat().st_size > MAX_ARCHIVE:
        raise SystemExit("GitHub artifact wrapper exceeds size limit.")
    with zipfile.ZipFile(archive, "r") as zf:
        if zf.comment:
            raise SystemExit("GitHub artifact wrapper has an unexpected archive comment.")
        infos = zf.infolist()
        if len(infos) != 1 or infos[0].filename != args.entry or infos[0].is_dir():
            raise SystemExit("Artifact wrapper must contain exactly the expected file.")
        info = infos[0]
        if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            raise SystemExit("Artifact wrapper uses unsupported compression.")
        if info.flag_bits & (0x0001 | 0x0040 | 0x2000):
            raise SystemExit("Encrypted artifact wrapper entry is not permitted.")
        mode = (info.external_attr >> 16) & 0xFFFF
        if stat.S_IFMT(mode) not in (0, stat.S_IFREG):
            raise SystemExit("Artifact wrapper contains a special filesystem entry.")
        if info.file_size > MAX_ARCHIVE:
            raise SystemExit("Wrapped artifact file exceeds size limit.")
        output.parent.mkdir(parents=True, exist_ok=True)
        total = 0
        try:
            with zf.open(info, "r") as source, output.open("xb") as target:
                while True:
                    chunk = source.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > info.file_size or total > MAX_ARCHIVE:
                        raise ValueError("Wrapped file exceeded declared or configured size.")
                    target.write(chunk)
                target.flush()
            if total != info.file_size:
                raise ValueError("Wrapped file size differs from ZIP metadata.")
        except Exception:
            output.unlink(missing_ok=True)
            raise
    output.chmod(0o600)
    print(f"Extracted verified wrapper entry {args.entry} ({total} bytes).")

if __name__ == "__main__":
    main()
