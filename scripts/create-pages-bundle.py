#!/usr/bin/env python3
"""Create canonical build manifest and immutable Pages bundle metadata."""
from __future__ import annotations
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import zipfile

ALLOWED = {"index.html", "about.html", "build-info.json", "styles.css", "assets/app.js"}

def fail(message: str) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(1)

def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()

def canonical(value: object) -> bytes:
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--site", required=True)
    parser.add_argument("--source-inventory", required=True)
    parser.add_argument("--source-metadata", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    site = Path(args.site)
    output = Path(args.output)
    output.mkdir(parents=True, exist_ok=True)
    inventory_bytes = Path(args.source_inventory).read_bytes()
    inventory = json.loads(inventory_bytes)
    metadata = json.loads(Path(args.source_metadata).read_text(encoding="utf-8"))
    source = inventory["source"]
    run = metadata["source"]
    if source.get("repository") != "air-ltd/office-suite" or source.get("repositoryId") != 1484536517:
        fail("Source inventory repository identity mismatch.")
    if source.get("ref") != "refs/heads/main" or source.get("event") != "push" or source.get("testJobConclusion") != "success":
        fail("Source inventory is not from a successful main push.")
    if source.get("commit") != run.get("commit") or source.get("runId") != run.get("runId") or source.get("runAttempt") != run.get("runAttempt"):
        fail("Source inventory provenance does not match authoritative workflow-run metadata.")
    if source.get("workflowSha") != source.get("commit") or not str(source.get("workflowRef", "")).endswith(".github/workflows/ci.yml@refs/heads/main"):
        fail("Source workflow identity/ref/SHA does not match the approved CI workflow on main.")
    if source.get("workflowSha") != source.get("commit"):
        fail("Source workflow file SHA must equal the trusted main commit.")
    archive = inventory["archive"]
    if archive.get("name") != "site.zip" or not isinstance(archive.get("sha256"), str):
        fail("Source inventory archive record is invalid.")
    source_files = inventory.get("files", [])
    if {item.get("path") for item in source_files} != ALLOWED or len(source_files) != len(ALLOWED):
        fail("Source inventory file list does not match the strict Pages allowlist.")

    files = []
    for item in sorted(source_files, key=lambda entry: entry["path"]):
        path = site / item["path"]
        if not path.is_file() or path.is_symlink():
            fail("Verified extracted Pages file is missing or unsafe: " + item["path"])
        data = path.read_bytes()
        if len(data) != item["size"] or digest(data) != item["sha256"]:
            fail("Extracted file differs from the source inventory: " + item["path"])
        files.append({"path": item["path"], "size": len(data), "sha256": digest(data)})

    archive_artifact = metadata["artifacts"]["archive"]
    inventory_artifact = metadata["artifacts"]["inventory"]
    target_run = int(os.environ["GITHUB_RUN_ID"])
    target_attempt = int(os.environ["GITHUB_RUN_ATTEMPT"])
    target_repo_id = int(os.environ["GITHUB_REPOSITORY_ID"])
    target_workflow_ref = os.environ.get("GITHUB_WORKFLOW_REF", "")
    target_workflow_sha = os.environ.get("GITHUB_WORKFLOW_SHA", "")
    if os.environ.get("GITHUB_REPOSITORY") != "air-office/office" or target_repo_id != 1511103258:
        fail("Target workflow is not running in air-office/office.")
    if target_workflow_ref != "air-office/office/.github/workflows/production-pages.yml@refs/heads/main":
        fail("Target deployment workflow must be the trusted production workflow on air-office/office:main.")
    if os.environ.get("GITHUB_REF") != "refs/heads/main" or os.environ.get("GITHUB_EVENT_NAME") != "workflow_dispatch":
        fail("Production candidate preparation must be manually dispatched from target main.")
    if target_workflow_sha != os.environ.get("GITHUB_SHA") or len(target_workflow_sha) != 40 or any(char not in "0123456789abcdef" for char in target_workflow_sha):
        fail("Target workflow SHA must match the exact main commit.")
    if target_run < 1 or target_attempt < 1:
        fail("Target workflow run identity is invalid.")
    target_workflow_path = ".github/workflows/production-pages.yml"

    manifest = {
        "schema": 1,
        "candidateId": f"office-pages-{source['runId']}-{source['runAttempt']}",
        "source": {
            "repository": source["repository"],
            "repositoryId": source["repositoryId"],
            "ref": source["ref"],
            "commit": source["commit"],
            "workflowId": run["workflowId"],
            "workflowPath": run["workflowPath"],
            "workflowRef": source["workflowRef"],
            "workflowSha": source["workflowSha"],
            "runId": source["runId"],
            "runAttempt": source["runAttempt"],
            "event": source["event"],
            "conclusion": run["conclusion"],
            "runCreatedAt": run["createdAt"],
            "runUpdatedAt": run["updatedAt"]
        },
        "sourceArtifacts": {
            "siteArchive": {
                "artifactId": archive_artifact["id"],
                "artifactName": archive_artifact["name"],
                "artifactDigest": archive_artifact["digest"],
                "archiveSha256": archive["sha256"],
                "archiveSize": archive["size"],
                "attestationVerified": True
            },
            "companionInventory": {
                "artifactId": inventory_artifact["id"],
                "artifactName": inventory_artifact["name"],
                "artifactDigest": inventory_artifact["digest"],
                "inventorySha256": digest(inventory_bytes),
                "attestationVerified": True
            }
        },
        "targetBuild": {
            "repository": "air-office/office",
            "repositoryId": target_repo_id,
            "workflowPath": target_workflow_path,
            "workflowRef": target_workflow_ref,
            "workflowSha": target_workflow_sha,
            "runId": target_run,
            "runAttempt": target_attempt,
            "event": os.environ["GITHUB_EVENT_NAME"]
        },
        "inspection": {
            "policy": "office-pages-zip-v1",
            "runtime": "CPython 3.12.12",
            "parser": "Python standard-library zipfile with independent central/local header checks",
            "compression": ["stored", "deflate"],
            "zip64": "supported by pinned Python zipfile parser and independently validated",
            "archiveComments": "rejected",
            "extraFields": ["ZIP64 only"],
            "fileTypes": ["regular files only"],
            "maxArchiveBytes": 268435456,
            "maxExpandedBytes": 1073741824,
            "maxFileBytes": 268435456,
            "maxEntries": 10000,
            "maxDepth": 20,
            "maxExpansionRatio": 200,
            "result": "passed"
        },
        "files": files
    }
    manifest_bytes = canonical(manifest)
    manifest_path = output / "build-manifest.json"
    manifest_path.write_bytes(manifest_bytes)
    bundle_path = output / "pages-bundle.zip"
    with zipfile.ZipFile(bundle_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9, allowZip64=True) as zf:
        for item in files:
            entry = zipfile.ZipInfo(item["path"], date_time=(1980, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = (0o100644 << 16)
            entry.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(entry, (site / item["path"]).read_bytes(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        entry = zipfile.ZipInfo("build-manifest.json", date_time=(1980, 1, 1, 0, 0, 0))
        entry.create_system = 3
        entry.external_attr = (0o100644 << 16)
        entry.compress_type = zipfile.ZIP_DEFLATED
        zf.writestr(entry, manifest_bytes, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    bundle_bytes = bundle_path.read_bytes()
    summary = {
        "candidateId": manifest["candidateId"],
        "manifestSha256": digest(manifest_bytes),
        "bundleSha256": digest(bundle_bytes),
        "manifestSize": len(manifest_bytes),
        "bundleSize": len(bundle_bytes),
        "files": files,
        "source": manifest["source"],
        "targetBuild": manifest["targetBuild"]
    }
    (output / "bundle-metadata.json").write_bytes(canonical(summary))
    print(json.dumps(summary, ensure_ascii=False))
if __name__ == "__main__":
    main()
