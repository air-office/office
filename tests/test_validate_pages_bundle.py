import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "validate-pages-bundle.py"
ALLOWED = ["about.html", "assets/app.js", "build-info.json", "index.html", "styles.css"]
COMMIT = "a" * 40

def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()

class ValidatePagesBundleTests(unittest.TestCase):
    def make_bundle(self, root: Path, *, tamper_embedded=False, extra_file=None):
        site = root / "site"
        site.mkdir()
        files = []
        contents = {}
        for name in ALLOWED:
            data = ("fixture:" + name).encode()
            contents[name] = data
            target = site / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            files.append({"path": name, "size": len(data), "sha256": sha(data)})
        manifest = {
            "schema": 1,
            "source": {
                "repository": "air-ltd/office-suite",
                "ref": "refs/heads/main",
                "event": "push",
                "conclusion": "success",
                "commit": COMMIT
            },
            "inspection": {"result": "passed", "policy": "office-pages-zip-v1", "runtime": "CPython 3.12.12"},
            "targetBuild": {
                "repository": "air-office/office",
                "repositoryId": 1511103258,
                "workflowPath": ".github/workflows/production-pages.yml",
                "workflowRef": "air-office/office/.github/workflows/production-pages.yml@refs/heads/main",
                "workflowSha": COMMIT,
                "runId": 123,
                "runAttempt": 1,
                "event": "workflow_dispatch"
            },
            "files": files
        }
        manifest_bytes = (json.dumps(manifest, sort_keys=True, separators=(",", ":")) + "\n").encode()
        manifest_path = root / "build-manifest.json"
        manifest_path.write_bytes(manifest_bytes)
        embedded = manifest_bytes + (b" " if tamper_embedded else b"")
        bundle_path = root / "pages-bundle.zip"
        with zipfile.ZipFile(bundle_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for name in ALLOWED:
                archive.writestr(name, contents[name])
            archive.writestr("build-manifest.json", embedded)
            if extra_file:
                archive.writestr(extra_file, b"unexpected")
        return bundle_path, manifest_path, sha(bundle_path.read_bytes()), sha(manifest_bytes)

    def run_validator(self, root, bundle, manifest, bundle_sha, manifest_sha, destination):
        return subprocess.run(
            [
                sys.executable, str(SCRIPT),
                "--bundle", str(bundle),
                "--manifest", str(manifest),
                "--expected-bundle-sha256", bundle_sha,
                "--expected-manifest-sha256", manifest_sha,
                "--expected-source-commit", COMMIT,
                "--destination", str(destination)
            ],
            text=True, capture_output=True
        )

    def test_valid_bundle_extracts_exact_site_without_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundle, manifest, bundle_sha, manifest_sha = self.make_bundle(root)
            destination = root / "out"
            result = self.run_validator(root, bundle, manifest, bundle_sha, manifest_sha, destination)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual({p.relative_to(destination).as_posix() for p in destination.rglob("*") if p.is_file()}, set(ALLOWED))
            self.assertFalse((destination / "build-manifest.json").exists())

    def test_bundle_digest_mismatch_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundle, manifest, _, manifest_sha = self.make_bundle(root)
            result = self.run_validator(root, bundle, manifest, "0" * 64, manifest_sha, root / "out")
            self.assertNotEqual(result.returncode, 0)

    def test_unexpected_archive_entry_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundle, manifest, bundle_sha, manifest_sha = self.make_bundle(root, extra_file="unexpected.txt")
            result = self.run_validator(root, bundle, manifest, bundle_sha, manifest_sha, root / "out")
            self.assertNotEqual(result.returncode, 0)

    def test_embedded_manifest_must_match_approved_manifest_asset(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundle, manifest, bundle_sha, manifest_sha = self.make_bundle(root, tamper_embedded=True)
            result = self.run_validator(root, bundle, manifest, bundle_sha, manifest_sha, root / "out")
            self.assertNotEqual(result.returncode, 0)

if __name__ == "__main__":
    unittest.main()
