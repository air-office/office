#!/usr/bin/env python3
"""Fail-closed validator and atomic extractor for the first Office Suite Pages ZIP policy.

Runtime: CPython 3.12.12 standard-library zipfile. Policy v1 deliberately accepts
only the exact initial Office Suite static-site file set. ZIP64 is parsed by
zipfile and independently checked in the central/local records; no unknown ZIP
extra fields, compression methods, archive comments, prefixes or special files
are accepted.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import struct
import sys
import unicodedata
import zipfile

ALLOWED = {"index.html", "about.html", "build-info.json", "styles.css", "assets/app.js"}
MAX_ARCHIVE = 256 * 1024 * 1024
MAX_TOTAL = 1024 * 1024 * 1024
MAX_FILE = 256 * 1024 * 1024
MAX_ENTRIES = 10_000
MAX_DEPTH = 20
MAX_RATIO = 200
ZIP64_EXTRA = 0x0001

def fail(message: str) -> None:
    raise ValueError(message)

def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()

def parse_extra(raw: bytes, allowed_ids: set[int] = {ZIP64_EXTRA}) -> dict[int, bytes]:
    result: dict[int, bytes] = {}
    offset = 0
    while offset < len(raw):
        if len(raw) - offset < 4:
            fail("Truncated ZIP extra-field header.")
        field_id, size = struct.unpack_from("<HH", raw, offset)
        offset += 4
        if size > len(raw) - offset:
            fail("ZIP extra field exceeds its containing record.")
        if field_id not in allowed_ids:
            fail(f"Unsupported ZIP extra field 0x{field_id:04x}.")
        if field_id in result:
            fail(f"Duplicate ZIP extra field 0x{field_id:04x}.")
        result[field_id] = raw[offset:offset + size]
        offset += size
    return result

def decode_name(raw: bytes, flags: int) -> str:
    try:
        name = raw.decode("utf-8" if flags & 0x800 else "ascii", errors="strict")
    except UnicodeDecodeError:
        fail("ZIP names must be UTF-8 or ASCII.")
    if not name or "\x00" in name or any(ord(c) < 32 or ord(c) == 127 for c in name):
        fail("ZIP entry has an empty name or control character.")
    if "\\" in name or name.startswith("/") or name.startswith("//") or ":" in name:
        fail(f"Unsafe absolute, drive, UNC or backslash path: {name!r}")
    if unicodedata.normalize("NFC", name) != name:
        fail(f"ZIP path is not Unicode NFC-normalised: {name!r}")
    parts = name.split("/")
    if any(part in ("", ".", "..") for part in parts):
        fail(f"ZIP path contains an empty, dot or traversal component: {name!r}")
    if any(part.endswith((".", " ")) for part in parts):
        fail(f"ZIP path has a trailing dot or space: {name!r}")
    reserved = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
    if any(part.split(".", 1)[0].upper() in reserved for part in parts):
        fail(f"ZIP path contains a platform-reserved name: {name!r}")
    if len(parts) > MAX_DEPTH:
        fail(f"ZIP path exceeds maximum directory depth: {name!r}")
    return name

def zip64_values(extra: bytes, need_uncompressed: bool, need_compressed: bool,
                 need_offset: bool = False, need_disk: bool = False) -> tuple[int | None, int | None, int | None, int | None]:
    fields = parse_extra(extra)
    raw = fields.get(ZIP64_EXTRA)
    if raw is None:
        if need_uncompressed or need_compressed or need_offset or need_disk:
            fail("ZIP64 sentinel value has no ZIP64 extra field.")
        return None, None, None, None
    pos = 0
    values: list[int | None] = [None, None, None, None]
    sizes = [8 if need_uncompressed else 0, 8 if need_compressed else 0,
             8 if need_offset else 0, 4 if need_disk else 0]
    for i, size in enumerate(sizes):
        if size:
            if len(raw) - pos < size:
                fail("Truncated ZIP64 extra field.")
            values[i] = int.from_bytes(raw[pos:pos + size], "little")
            pos += size
    if pos != len(raw):
        fail("Unexpected trailing data in ZIP64 extra field.")
    return tuple(values)  # type: ignore[return-value]

def parse_eocd(data: bytes) -> tuple[int, int, int]:
    pos = data.rfind(b"PK\x05\x06")
    if pos < 0 or len(data) - pos < 22:
        fail("Missing or truncated ZIP end-of-central-directory record.")
    sig, disk, cd_disk, disk_entries, total_entries, cd_size, cd_offset, comment_len = struct.unpack_from("<4s4H2LH", data, pos)
    if sig != b"PK\x05\x06" or comment_len != 0 or pos + 22 + comment_len != len(data):
        fail("ZIP archive comments or trailing data are not permitted.")
    if disk != 0 or cd_disk != 0 or disk_entries != total_entries:
        fail("Multi-disk ZIP archives are not supported.")
    if total_entries == 0xFFFF or cd_size == 0xFFFFFFFF or cd_offset == 0xFFFFFFFF:
        locator_pos = pos - 20
        if locator_pos < 0 or data[locator_pos:locator_pos + 4] != b"PK\x06\x07":
            fail("ZIP64 EOCD locator is missing.")
        _, locator_disk, zip64_offset, disk_count = struct.unpack_from("<4sLQL", data, locator_pos)
        if locator_disk != 0 or disk_count != 1 or zip64_offset + 56 > locator_pos:
            fail("Invalid or multi-disk ZIP64 locator.")
        if data[zip64_offset:zip64_offset + 4] != b"PK\x06\x06":
            fail("ZIP64 EOCD record is missing.")
        record_size = struct.unpack_from("<Q", data, zip64_offset + 4)[0]
        if record_size < 44 or zip64_offset + 12 + record_size != locator_pos:
            fail("Invalid ZIP64 EOCD record length.")
        _, _, disk64, cd_disk64, disk_entries64, total64, size64, offset64 = struct.unpack_from("<4sQ2L4Q", data, zip64_offset)
        if disk64 != 0 or cd_disk64 != 0 or disk_entries64 != total64:
            fail("Multi-disk ZIP64 archives are not supported.")
        if int(offset64) + int(size64) != zip64_offset:
            fail("Unexpected gap or trailing data between ZIP64 central directory and EOCD.")
        return int(offset64), int(size64), int(total64)
    if int(cd_offset) + int(cd_size) != pos:
        fail("Unexpected gap or trailing data between central directory and EOCD.")
    return int(cd_offset), int(cd_size), int(total_entries)

def validate_archive_layout(data: bytes, zf: zipfile.ZipFile, infos: list[zipfile.ZipInfo]) -> None:
    cd_start, cd_size, entry_count = parse_eocd(data)
    if entry_count != len(infos) or entry_count > MAX_ENTRIES:
        fail("ZIP central-directory entry count is invalid or exceeds policy.")
    if getattr(zf, "start_dir", None) != cd_start:
        fail("ZIP central-directory offset disagrees with the parser.")
    cd_end = cd_start + cd_size
    if cd_end > len(data):
        fail("ZIP central directory exceeds archive bounds.")

    central = []
    pos = cd_start
    for info in infos:
        if pos + 46 > cd_end or data[pos:pos + 4] != b"PK\x01\x02":
            fail("Malformed ZIP central-directory entry.")
        fields = struct.unpack_from("<4s6H3I5H2I", data, pos)
        (_, made_by, needed, flags, method, _mtime, _mdate, crc, comp32, uncomp32,
         name_len, extra_len, comment_len, disk_start, _internal, external, local32) = fields
        end = pos + 46 + name_len + extra_len + comment_len
        if end > cd_end or comment_len != 0:
            fail("Central-directory entry comment or length is invalid.")
        name_raw = data[pos + 46:pos + 46 + name_len]
        extra = data[pos + 46 + name_len:pos + 46 + name_len + extra_len]
        name = decode_name(name_raw, flags)
        if name != info.filename or name != info.orig_filename:
            fail("Central-directory name disagrees with ZIP parser.")
        extras = parse_extra(extra)
        need_u, need_c, need_o = uncomp32 == 0xFFFFFFFF, comp32 == 0xFFFFFFFF, local32 == 0xFFFFFFFF
        u64, c64, o64, d64 = zip64_values(extra, need_u, need_c, need_o, disk_start == 0xFFFF)
        uncomp = u64 if need_u else uncomp32
        comp = c64 if need_c else comp32
        local = o64 if need_o else local32
        disk = d64 if disk_start == 0xFFFF else disk_start
        if disk != 0 or int(uncomp) != info.file_size or int(comp) != info.compress_size or int(local) != info.header_offset:
            fail("Central-directory ZIP64 sizes or offsets disagree with parsed metadata.")
        if crc != info.CRC or method != info.compress_type or flags != info.flag_bits:
            fail("Central-directory metadata disagrees with parsed entry.")
        if flags & ~(0x0800 | 0x0008):
            fail("Unsupported ZIP general-purpose flags are not permitted.")
        if method not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            fail("Only stored and deflate ZIP compression are permitted.")
        if info.comment:
            fail("Per-entry ZIP comments are not permitted.")
        if info.is_dir():
            fail("Explicit directory entries are not permitted.")
        if (made_by >> 8) == 3:
            mode = (external >> 16) & 0xFFFF
            kind = stat.S_IFMT(mode)
            if kind not in (0, stat.S_IFREG):
                fail("ZIP contains a symbolic link or special filesystem entry.")
            if mode and (mode & 0o111):
                fail("Executable file permissions are not permitted in Pages artifacts.")
        else:
            if external & 0x10 or external & 0x400:
                fail("DOS directory or reparse-point attributes are not permitted.")
        central.append((name, flags, method, crc, int(comp), int(uncomp), int(local), extra))
        pos = end
    if pos != cd_end:
        fail("Unexpected bytes remain in the ZIP central directory.")

    ranges = []
    for name, flags, method, crc, comp, uncomp, local_offset, central_extra in central:
        if local_offset + 30 > cd_start or data[local_offset:local_offset + 4] != b"PK\x03\x04":
            fail("Invalid local file-header offset or signature.")
        (_, _needed, local_flags, local_method, _time, _date, local_crc,
         local_comp32, local_uncomp32, name_len, extra_len) = struct.unpack_from("<4s5H3I2H", data, local_offset)
        data_start = local_offset + 30 + name_len + extra_len
        if data_start > cd_start:
            fail("Local file header exceeds central-directory boundary.")
        local_name_raw = data[local_offset + 30:local_offset + 30 + name_len]
        local_extra = data[local_offset + 30 + name_len:data_start]
        if decode_name(local_name_raw, local_flags) != name:
            fail("Local and central ZIP entry names differ.")
        parse_extra(local_extra)
        if local_flags != flags or local_method != method:
            fail("Local and central ZIP flags or compression methods differ.")
        local_zip64_u = local_uncomp32 == 0xFFFFFFFF
        local_zip64_c = local_comp32 == 0xFFFFFFFF
        lu, lc, _, _ = zip64_values(local_extra, local_zip64_u, local_zip64_c)
        if not (flags & 0x0008):
            local_uncomp = lu if local_zip64_u else local_uncomp32
            local_comp = lc if local_zip64_c else local_comp32
            if local_crc != crc or int(local_comp) != comp or int(local_uncomp) != uncomp:
                fail("Local and central ZIP CRC or size fields differ.")
        else:
            if local_crc not in (0, crc) or local_comp32 not in (0, 0xFFFFFFFF, comp) or local_uncomp32 not in (0, 0xFFFFFFFF, uncomp):
                fail("Data-descriptor local header contains conflicting sizes or CRC.")
        data_end = data_start + comp
        if data_end > cd_start:
            fail("Compressed entry data exceeds the central-directory boundary.")
        record_end = data_end
        if flags & 0x0008:
            descriptor64 = comp > 0xFFFFFFFF or uncomp > 0xFFFFFFFF or local_zip64_u or local_zip64_c
            candidates = []
            for has_sig in (False, True):
                p = data_end + (4 if has_sig else 0)
                fmt = "<IQQ" if descriptor64 else "<III"
                size = struct.calcsize(fmt)
                if p + size <= cd_start:
                    values = struct.unpack_from(fmt, data, p)
                    if values == (crc, comp, uncomp):
                        candidates.append(p + size)
            if len(candidates) != 1:
                fail("Missing, ambiguous or inconsistent ZIP data descriptor.")
            record_end = candidates[0]
        ranges.append((local_offset, record_end, name))
    ranges.sort()
    if not ranges or ranges[0][0] != 0:
        fail("Self-extracting prefixes or prepended data are not permitted.")
    cursor = 0
    for start, end, name in ranges:
        if start != cursor or end < start:
            fail(f"Overlapping entries or unexplained data gap before {name!r}.")
        cursor = end
    if cursor != cd_start:
        fail("Unexpected data exists between local entries and central directory.")

def validate_name_set(infos: list[zipfile.ZipInfo], allowed: set[str] = ALLOWED) -> None:
    seen: set[str] = set()
    folded: set[str] = set()
    for info in infos:
        name = decode_name(info.filename.encode("utf-8"), 0x800)
        key = name.casefold()
        if name in seen or key in folded:
            fail(f"Duplicate or case-folding-colliding path: {name}")
        seen.add(name)
        folded.add(key)
    if seen != ALLOWED:
        fail(f"Archive file inventory differs from strict allowlist; got {sorted(seen)}")

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", required=True)
    parser.add_argument("--inventory", required=True)
    parser.add_argument("--destination", required=True)
    args = parser.parse_args()
    archive = Path(args.archive)
    inventory_path = Path(args.inventory)
    destination = Path(args.destination)
    if destination.exists() or destination.is_symlink():
        fail("Extraction destination must be new and must not already exist.")
    raw = archive.read_bytes()
    if len(raw) > MAX_ARCHIVE:
        fail("Compressed archive exceeds the configured limit.")
    inventory_bytes = inventory_path.read_bytes()
    inventory = json.loads(inventory_bytes)
    if inventory.get("schema") != 1:
        fail("Unsupported source inventory schema.")
    source = inventory.get("source", {})
    if (source.get("repository") != "air-ltd/office-suite" or source.get("ref") != "refs/heads/main"
            or source.get("event") != "push" or source.get("testJobConclusion") != "success"):
        fail("Source inventory is not from the trusted source-main build.")
    if not isinstance(source.get("commit"), str) or len(source["commit"]) != 40:
        fail("Source inventory commit SHA is invalid.")
    if inventory.get("archive", {}).get("name") != "site.zip":
        fail("Unexpected source archive name.")
    if inventory["archive"].get("sha256") != sha256(raw) or inventory["archive"].get("size") != len(raw):
        fail("Source archive bytes do not match the attested companion inventory.")
    expected = inventory.get("files")
    if not isinstance(expected, list) or {item.get("path") for item in expected} != ALLOWED or len(expected) != len(ALLOWED):
        fail("Companion inventory does not contain the complete expected file set.")
    expected_map = {item["path"]: item for item in expected}
    if len(expected_map) != len(expected):
        fail("Companion inventory contains duplicate paths.")

    with zipfile.ZipFile(archive, "r", allowZip64=True) as zf:
        infos = zf.infolist()
        if zf.comment:
            fail("ZIP archive comments are not permitted.")
        validate_name_set(infos)
        validate_archive_layout(raw, zf, infos)
        total = 0
        for info in infos:
            if info.file_size > MAX_FILE:
                fail(f"Expanded file exceeds per-file limit: {info.filename}")
            total += info.file_size
            if total > MAX_TOTAL:
                fail("Archive exceeds total expanded-size limit.")
            if info.compress_size == 0 and info.file_size > 0:
                fail("Non-empty file has zero compressed size.")
            if info.compress_size and info.file_size / info.compress_size > MAX_RATIO:
                fail(f"Entry expansion ratio exceeds policy: {info.filename}")
            expected_item = expected_map[info.filename]
            if info.file_size != expected_item.get("size"):
                fail(f"Archive file size differs from inventory: {info.filename}")
        destination.mkdir(mode=0o700, parents=False, exist_ok=False)
        try:
            for info in infos:
                target = destination.joinpath(*PurePosixPath(info.filename).parts)
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                digest = hashlib.sha256()
                written = 0
                with zf.open(info, "r") as src, target.open("xb") as dst:
                    while True:
                        chunk = src.read(1024 * 1024)
                        if not chunk:
                            break
                        written += len(chunk)
                        if written > MAX_FILE or written > info.file_size:
                            fail(f"Streamed file exceeds declared size: {info.filename}")
                        digest.update(chunk)
                        dst.write(chunk)
                    dst.flush()
                    os.fsync(dst.fileno())
                os.chmod(target, 0o644)
                item = expected_map[info.filename]
                if written != item.get("size") or digest.hexdigest() != item.get("sha256"):
                    fail(f"Extracted file does not match attested inventory: {info.filename}")
            actual = {p.relative_to(destination).as_posix() for p in destination.rglob("*") if p.is_file()}
            if actual != ALLOWED or any(p.is_symlink() for p in destination.rglob("*")):
                fail("Post-extraction file inventory or file type is invalid.")
        except Exception:
            shutil.rmtree(destination, ignore_errors=True)
            raise
    print(json.dumps({"status": "verified", "files": len(ALLOWED), "sourceCommit": source["commit"], "archiveSha256": inventory["archive"]["sha256"]}))

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"Archive validation failed: {exc}", file=sys.stderr)
        raise SystemExit(1)
