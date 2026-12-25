import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const token = process.env.GITHUB_TOKEN;
const releaseId = Number(process.env.PAGES_RELEASE_ID);
const releaseTag = process.env.PAGES_RELEASE_TAG;
const sourceRunId = Number(process.env.SOURCE_RUN_ID);
const sourceAttempt = Number(process.env.SOURCE_RUN_ATTEMPT);
const expected = {
  bundle: { id: Number(process.env.BUNDLE_ASSET_ID), name: 'pages-bundle.zip', sha256: process.env.BUNDLE_SHA256 },
  manifest: { id: Number(process.env.MANIFEST_ASSET_ID), name: 'build-manifest.json', sha256: process.env.MANIFEST_SHA256 },
  bundleAttestation: { id: Number(process.env.BUNDLE_ATTESTATION_ASSET_ID), name: 'bundle-attestation.json', sha256: process.env.BUNDLE_ATTESTATION_SHA256 },
  manifestAttestation: { id: Number(process.env.MANIFEST_ATTESTATION_ASSET_ID), name: 'manifest-attestation.json', sha256: process.env.MANIFEST_ATTESTATION_SHA256 },
  sourceArchiveAttestation: { id: Number(process.env.SOURCE_ARCHIVE_ATTESTATION_ASSET_ID), name: 'source-archive-attestation-verification.json', sha256: process.env.SOURCE_ARCHIVE_ATTESTATION_SHA256 },
  sourceInventoryAttestation: { id: Number(process.env.SOURCE_INVENTORY_ATTESTATION_ASSET_ID), name: 'source-inventory-attestation-verification.json', sha256: process.env.SOURCE_INVENTORY_ATTESTATION_SHA256 }
};
if (!token || !Number.isSafeInteger(releaseId) || !releaseTag || !Number.isSafeInteger(sourceRunId) || !Number.isSafeInteger(sourceAttempt)) {
  throw new Error('Draft release verification inputs are incomplete.');
}
for (const [key, item] of Object.entries(expected)) {
  if (!Number.isSafeInteger(item.id) || !/^[a-f0-9]{64}$/.test(item.sha256 || '')) throw new Error('Missing or malformed expected release asset identity: ' + key);
}
const api = 'https://api.github.com';
async function request(url, options = {}) {
  const response = await fetch(url, { ...options, headers: {
    Accept: options.accept || 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2022-11-28',
    ...(options.headers || {})
  }, redirect: 'follow' });
  if (!response.ok) {
    const body = await response.text();
    throw new Error('Release API request failed (' + response.status + '): ' + body.slice(0, 1000));
  }
  return response;
}
const releaseResponse = await request(api + '/repos/air-office/office/releases/' + releaseId);
const release = await releaseResponse.json();
if (release.id !== releaseId || release.tag_name !== releaseTag || release.draft !== true ||
    release.immutable === true || release.target_commitish !== 'main') {
  throw new Error('Draft release identity/state changed or is not bound to target main.');
}
const assetsResponse = await request(api + '/repos/air-office/office/releases/' + releaseId + '/assets?per_page=100');
const assets = await assetsResponse.json();
if (!Array.isArray(assets) || assets.length !== 6) throw new Error('Draft release must contain exactly four expected assets.');
const outDir = process.env.RELEASE_ASSET_DIR || 'release-assets';
await mkdir(outDir, { recursive: true });
const verified = {};
for (const [key, item] of Object.entries(expected)) {
  const matches = assets.filter(asset => asset.id === item.id && asset.name === item.name && asset.state === 'uploaded');
  if (matches.length !== 1) throw new Error('Exact uploaded release asset not found: ' + key);
  const asset = matches[0];
  const response = await request(api + '/repos/air-office/office/releases/assets/' + asset.id, { accept: 'application/octet-stream' });
  const bytes = Buffer.from(await response.arrayBuffer());
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (sha !== item.sha256 || bytes.length !== asset.size) throw new Error('Release asset byte digest/size mismatch: ' + key);
  if (asset.digest && asset.digest !== 'sha256:' + sha) throw new Error('GitHub release asset digest differs: ' + key);
  const file = path.join(outDir, item.name);
  await writeFile(file, bytes, { flag: 'w', mode: '0o600' });
  verified[key] = { id: asset.id, name: asset.name, size: bytes.length, sha256: sha, path: file };
}
const result = {
  release: { id: release.id, tag: release.tag_name, draft: release.draft, targetCommitish: release.target_commitish },
  source: { runId: sourceRunId, runAttempt: sourceAttempt, commit: process.env.SOURCE_COMMIT_SHA },
  assets: verified
};
await writeFile(process.env.RELEASE_VERIFICATION_PATH || 'release-verification.json', JSON.stringify(result, null, 2) + '\n');
process.stdout.write(JSON.stringify(result) + '\n');
