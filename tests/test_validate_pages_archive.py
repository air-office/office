from __future__ import annotations
import hashlib
import io
import json
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
import zipfile

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "validate-pages-archive.py"
FILES = {
    "index.html": b"<!doctype html><title>Office</title>",
    "about.html": b"<!doctype html><title>About</title>",
    "build-info.json": b'{"schema":1}',
    "styles.css": b"body{margin:0}",
    "assets/app.js": b"console.log('office');"
}

class NonSeekable(io.BytesIO):
    def seekable(self):
        return False
    def seek(self, *args):
        raise io.UnsupportedOperation("not seekable")

def make_zip(path: Path, files=None, *, comment=b"", zip64=False, data_descriptor=False, symlink=None):
    files = FILES if files is None else files
    if data_descriptor:
        stream = NonSeekable()
        with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for name, data in files.items():
                with zf.open(name, "w") as target:
                    target.write(data)
        path.write_bytes(stream.getvalue())
        return
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
        zf.comment = comment
        for name, data in files.items():
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = (0o100644 << 16)
            if symlink == name:
                info.external_attr = ((stat.S_IFLNK | 0o777) << 16)
            info.compress_type = zipfile.ZIP_DEFLATED
            if zip64:
                with zf.open(info, "w", force_zip64=True) as target:
                    target.write(data)
            else:
                zf.writestr(info, data)

def inventory_for(archive: Path, files=None, *, wrong_hash=None):
    files = FILES if files is None else files
    entries = []
    for name, data in sorted(files.items()):
        sha = hashlib.sha256(data).hexdigest()
        if wrong_hash == name:
            sha = "0" * 64
        entries.append({"path": name, "size": len(data), "sha256": sha})
    raw = archive.read_bytes()
    return {
        "schema": 1,
        "source": {
            "repository": "air-ltd/office-suite",
            "repositoryId": 1484536517,
            "ref": "refs/heads/main",
            "commit": "a" * 40,
            "workflowRef": "air-ltd/office-suite/.github/workflows/ci.yml@refs/heads/main",
            "workflowSha": "a" * 40,
            "runId": 123,
            "runAttempt": 1,
            "event": "push",
            "testJobConclusion": "success"
        },
        "archive": {"name": "site.zip", "sha256": hashlib.sha256(raw).hexdigest(), "size": len(raw)},
        "files": entries
    }

class ArchiveValidationTests(unittest.TestCase):
    def run_validator(self, root: Path, archive: Path, inventory: dict, *, success: bool):
        inv = root / "inventory.json"
        inv.write_text(json.dumps(inventory), encoding="utf-8")
        destination = root / "extract"
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--archive", str(archive), "--inventory", str(inv), "--destination", str(destination)],
            capture_output=True, text=True
        )
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        return destination

    def test_valid_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); archive = root / "site.zip"
            make_zip(archive)
            dest = self.run_validator(root, archive, inventory_for(archive), success=True)
            self.assertEqual({p.relative_to(dest).as_posix() for p in dest.rglob("*") if p.is_file()}, set(FILES))

    def test_zip64_local_headers_are_supported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); archive = root / "site.zip"
            make_zip(archive, zip64=True)
            dest = self.run_validator(root, archive, inventory_for(archive), success=True)
            self.assertTrue((dest / "index.html").is_file())

    def test_data_descriptors_are_supported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); archive = root / "site.zip"
            make_zip(archive, data_descriptor=True)
            dest = self.run_validator(root, archive, inventory_for(archive), success=True)
            self.assertTrue((dest / "assets/app.js").is_file())

    def test_path_traversal_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); archive = root / "site.zip"
            files = dict(FILES); files.pop("assets/app.js"); files["../app.js"] = b"bad"
            make_zip(archive, files)
            self.run_validator(root, archive, inventory_for(archive, files), success=False)

    def test_duplicate_entry_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); archive = root / "site.zip"
            make_zip(archive)
            with zipfile.ZipFile(archive, "a") as zf:
                zf.writestr("index.html", b"duplicate")
            inv = inventory_for(archive)
            self.run_validator(root, archive, inv, success=False)

    def test_symlink_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); archive = root / "site.zip"
            make_zip(archive, symlink="assets/app.js")
            self.run_validator(root, archive, inventory_for(archive), success=False)

    def test_archive_comment_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); archive = root / "site.zip"
            make_zip(archive, comment=b"unexpected")
            self.run_validator(root, archive, inventory_for(archive), success=False)

    def test_local_header_mismatch_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); archive = root / "site.zip"
            make_zip(archive)
            raw = bytearray(archive.read_bytes())
            raw[8:10] = (99).to_bytes(2, "little")
            archive.write_bytes(raw)
            self.run_validator(root, archive, inventory_for(archive), success=False)

    def test_expansion_ratio_limit_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); archive = root / "site.zip"
            files = dict(FILES); files["assets/app.js"] = b"A" * (2 * 1024 * 1024)
            make_zip(archive, files)
            self.run_validator(root, archive, inventory_for(archive, files), success=False)

    def test_hash_mismatch_removes_partial_extraction(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); archive = root / "site.zip"
            make_zip(archive)
            inv = inventory_for(archive, wrong_hash="styles.css")
            dest = self.run_validator(root, archive, inv, success=False)
            self.assertFalse(dest.exists())

if __name__ == "__main__":
    unittest.main()
