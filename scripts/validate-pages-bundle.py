#!/usr/bin/env python3
"""Verify immutable Pages bundle and atomically extract its exact site inventory."""
from __future__ import annotations
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path, PurePosixPath
import shutil
import sys
import zipfile

validator_path = Path(__file__).with_name("validate-pages-archive.py")
spec = importlib.util.spec_from_file_location("pages_zip_policy", validator_path)
policy = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(policy)
ALLOWED_BUNDLE = set(policy.ALLOWED) | {"build-manifest.json"}

def fail(message: str) -> None:
    raise ValueError(message)

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--bundle", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--expected-bundle-sha256", required=True)
    parser.add_argument("--expected-manifest-sha256", required=True)
    parser.add_argument("--expected-source-commit", required=True)
    parser.add_argument("--destination", required=True)
    args = parser.parse_args()
    bundle = Path(args.bundle)
    manifest_path = Path(args.manifest)
    destination = Path(args.destination)
    bundle_bytes = bundle.read_bytes()
    manifest_bytes = manifest_path.read_bytes()
    if hashlib.sha256(bundle_bytes).hexdigest() != args.expected_bundle_sha256:
        fail("Immutable Pages bundle digest mismatch.")
    if hashlib.sha256(manifest_bytes).hexdigest() != args.expected_manifest_sha256:
        fail("Canonical build manifest digest mismatch.")
    manifest = json.loads(manifest_bytes)
    if (manifest.get("schema") != 1 or manifest.get("inspection", {}).get("result") != "passed" or
            manifest.get("inspection", {}).get("policy") != "office-pages-zip-v1" or
            manifest.get("inspection", {}).get("runtime") != "CPython 3.12.12"):
        fail("Unsupported or unverified canonical build manifest.")
    if (manifest.get("source", {}).get("repository") != "air-ltd/office-suite" or
            manifest.get("source", {}).get("ref") != "refs/heads/main" or
            manifest.get("source", {}).get("event") != "push" or
            manifest.get("source", {}).get("conclusion") != "success"):
        fail("Canonical manifest source is not the trusted successful source-main build.")
    if manifest.get("source", {}).get("commit") != args.expected_source_commit:
        fail("Canonical manifest source commit differs from the approved candidate receipt.")
    target_build = manifest.get("targetBuild", {})
    if (target_build.get("repository") != "air-office/office" or
            target_build.get("repositoryId") != 1511103258 or
            target_build.get("workflowPath") != ".github/workflows/production-pages.yml" or
            target_build.get("workflowRef") != "air-office/office/.github/workflows/production-pages.yml@refs/heads/main" or
            target_build.get("event") != "workflow_dispatch" or
            not isinstance(target_build.get("runId"), int) or target_build.get("runId") < 1 or
            not isinstance(target_build.get("runAttempt"), int) or target_build.get("runAttempt") < 1 or
            not isinstance(target_build.get("workflowSha"), str) or len(target_build.get("workflowSha")) != 40 or
            any(char not in "0123456789abcdef" for char in target_build.get("workflowSha"))):
        fail("Canonical manifest target workflow identity is invalid.")
    expected_files = manifest.get("files", [])
    if {item.get("path") for item in expected_files} != policy.ALLOWED or len(expected_files) != len(policy.ALLOWED):
        fail("Build manifest file inventory differs from the strict Pages allowlist.")
    expected = {item["path"]: item for item in expected_files}
    if len(expected) != len(expected_files):
        fail("Build manifest contains duplicate paths.")
    manifest_hash = hashlib.sha256(manifest_bytes).hexdigest()
    expected["build-manifest.json"] = {
        "path": "build-manifest.json", "size": len(manifest_bytes), "sha256": manifest_hash
    }
    if destination.exists() or destination.is_symlink():
        fail("Bundle extraction destination must be new and empty.")
    if len(bundle_bytes) > policy.MAX_ARCHIVE:
        fail("Pages bundle exceeds configured compressed-size limit.")

    with zipfile.ZipFile(bundle, "r", allowZip64=True) as zf:
        infos = zf.infolist()
        if zf.comment:
            fail("Pages bundle archive comment is not permitted.")
        policy.validate_name_set(infos, ALLOWED_BUNDLE)
        policy.validate_archive_layout(bundle_bytes, zf, infos)
        total = 0
        for info in infos:
            if info.file_size > policy.MAX_FILE:
                fail("Bundle entry exceeds per-file size limit: " + info.filename)
            total += info.file_size
            if total > policy.MAX_TOTAL:
                fail("Bundle exceeds total expanded-size limit.")
            if info.compress_size == 0 and info.file_size > 0:
                fail("Non-empty bundle entry has zero compressed size.")
            if info.compress_size and info.file_size / info.compress_size > policy.MAX_RATIO:
                fail("Bundle entry exceeds expansion-ratio policy: " + info.filename)
            item = expected[info.filename]
            if info.file_size != item["size"]:
                fail("Bundle entry size differs from canonical manifest: " + info.filename)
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
                        if written > info.file_size or written > policy.MAX_FILE:
                            fail("Streamed bundle entry exceeded declared or configured size.")
                        digest.update(chunk)
                        dst.write(chunk)
                    dst.flush()
                item = expected[info.filename]
                if written != item["size"] or digest.hexdigest() != item["sha256"]:
                    fail("Bundle entry hash differs from canonical manifest: " + info.filename)
                target.chmod(0o644)
            embedded = (destination / "build-manifest.json").read_bytes()
            if embedded != manifest_bytes:
                fail("Embedded manifest differs from the separately approved manifest asset.")
            actual = {p.relative_to(destination).as_posix() for p in destination.rglob("*") if p.is_file()}
            if actual != ALLOWED_BUNDLE or any(p.is_symlink() for p in destination.rglob("*")):
                fail("Post-extraction bundle inventory or file type is invalid.")
            (destination / "build-manifest.json").unlink()
        except Exception:
            shutil.rmtree(destination, ignore_errors=True)
            raise
    print(json.dumps({
        "status": "verified",
        "sourceCommit": manifest["source"]["commit"],
        "siteFiles": len(policy.ALLOWED),
        "bundleSha256": args.expected_bundle_sha256,
        "manifestSha256": args.expected_manifest_sha256
    }))

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"Pages bundle verification failed: {exc}", file=sys.stderr)
        raise SystemExit(1)
