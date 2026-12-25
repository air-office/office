import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';

const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error('GITHUB_TOKEN is unavailable.');
const sourceMeta = JSON.parse(await readFile('source-metadata.json', 'utf8'));
const bundleMeta = JSON.parse(await readFile('dist/production/bundle-metadata.json', 'utf8'));
const runId = Number(sourceMeta.source.runId);
const attempt = Number(sourceMeta.source.runAttempt);
const tag = 'office-pages-bundle-' + runId + '-' + attempt;
const api = 'https://api.github.com';
async function request(url, options = {}) {
  const response = await fetch(url, { ...options, headers: {
    Accept: options.accept || 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2022-11-28',
    ...(options.headers || {})
  }, redirect: 'follow' });
  const body = await response.text();
  if (!response.ok) throw new Error('Release creation API failed (' + response.status + '): ' + body.slice(0, 1200));
  return body ? JSON.parse(body) : {};
}
const tagCheck = await fetch(api + '/repos/air-office/office/git/ref/tags/' + encodeURIComponent(tag), {
  headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2022-11-28' }
});
if (tagCheck.status !== 404) throw new Error('Release tag already exists or tag availability cannot be verified; never reusing tags.');
const release = await request(api + '/repos/air-office/office/releases', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    tag_name: tag,
    target_commitish: 'main',
    name: 'Office Suite Pages bundle ' + runId + '.' + attempt,
    body: [
      'Immutable Pages bundle candidate.',
      '',
      'Source commit: ' + sourceMeta.source.commit,
      'Source run: ' + runId + ' / attempt ' + attempt,
      'Manifest SHA-256: ' + bundleMeta.manifestSha256,
      'Bundle SHA-256: ' + bundleMeta.bundleSha256,
      '',
      'Draft only. No publication is authorised by this release.'
    ].join('\n'),
    draft: true,
    prerelease: false
  })
});
if (!release.id || release.tag_name !== tag || release.draft !== true) throw new Error('GitHub did not create the expected draft release.');
const files = [
  { name: 'pages-bundle.zip', file: 'dist/production/pages-bundle.zip', contentType: 'application/zip' },
  { name: 'build-manifest.json', file: 'dist/production/build-manifest.json', contentType: 'application/json' },
  { name: 'bundle-attestation.json', file: process.env.BUNDLE_ATTESTATION_PATH, contentType: 'application/json' },
  { name: 'manifest-attestation.json', file: process.env.MANIFEST_ATTESTATION_PATH, contentType: 'application/json' },
  { name: 'source-archive-attestation-verification.json', file: 'source-archive-attestation-verification.json', contentType: 'application/json' },
  { name: 'source-inventory-attestation-verification.json', file: 'source-inventory-attestation-verification.json', contentType: 'application/json' }
];
const expected = {
  'pages-bundle.zip': bundleMeta.bundleSha256,
  'build-manifest.json': bundleMeta.manifestSha256
};
const uploadBase = release.upload_url.split('{')[0];
for (const item of files) {
  if (!item.file) throw new Error('Attestation bundle path is missing: ' + item.name);
  const bytes = await readFile(item.file);
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (expected[item.name] && expected[item.name] !== sha) throw new Error('Local release asset digest mismatch: ' + item.name);
  await request(uploadBase + '?name=' + encodeURIComponent(item.name), {
    method: 'POST',
    headers: { 'Content-Type': item.contentType, 'Content-Length': String(bytes.length) },
    body: bytes
  });
}
const assets = await request(api + '/repos/air-office/office/releases/' + release.id + '/assets?per_page=100');
if (!Array.isArray(assets) || assets.length !== 6) throw new Error('Draft release does not contain exactly four uploaded assets.');
const result = {};
for (const item of files) {
  const matches = assets.filter(asset => asset.name === item.name && asset.state === 'uploaded');
  if (matches.length !== 1) throw new Error('Release asset is missing or duplicated: ' + item.name);
  const asset = matches[0];
  const bytesResponse = await fetch(api + '/repos/air-office/office/releases/assets/' + asset.id, {
    headers: { Accept: 'application/octet-stream', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'follow'
  });
  if (!bytesResponse.ok) throw new Error('Cannot re-fetch uploaded release asset ' + item.name + '.');
  const bytes = Buffer.from(await bytesResponse.arrayBuffer());
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (sha !== createHash('sha256').update(await readFile(item.file)).digest('hex') || bytes.length !== asset.size) {
    throw new Error('Re-fetched release asset bytes differ: ' + item.name);
  }
  result[item.name] = { id: asset.id, name: item.name, size: bytes.length, sha256: sha };
}
const output = {
  release: { id: release.id, tag, targetCommitish: 'main' },
  source: sourceMeta.source,
  sourceArtifacts: sourceMeta.artifacts,
  assets: result,
  bundleMetadata: bundleMeta
};
await (await import('node:fs/promises')).writeFile('draft-release.json', JSON.stringify(output, null, 2) + '\n');
const values = {
  release_id: release.id,
  release_tag: tag,
  source_run_id: runId,
  source_run_attempt: attempt,
  source_commit_sha: sourceMeta.source.commit,
  source_workflow_id: sourceMeta.source.workflowId,
  source_workflow_path: sourceMeta.source.workflowPath,
  source_workflow_ref: sourceMeta.source.workflowRef,
  source_workflow_sha: sourceMeta.source.workflowSha,
  archive_artifact_id: sourceMeta.artifacts.archive.id,
  archive_artifact_name: sourceMeta.artifacts.archive.name,
  archive_artifact_digest: sourceMeta.artifacts.archive.digest,
  inventory_artifact_id: sourceMeta.artifacts.inventory.id,
  inventory_artifact_name: sourceMeta.artifacts.inventory.name,
  inventory_artifact_digest: sourceMeta.artifacts.inventory.digest,
  bundle_asset_id: result['pages-bundle.zip'].id,
  bundle_sha256: result['pages-bundle.zip'].sha256,
  manifest_asset_id: result['build-manifest.json'].id,
  manifest_sha256: result['build-manifest.json'].sha256,
  bundle_attestation_asset_id: result['bundle-attestation.json'].id,
  bundle_attestation_sha256: result['bundle-attestation.json'].sha256,
  manifest_attestation_asset_id: result['manifest-attestation.json'].id,
  manifest_attestation_sha256: result['manifest-attestation.json'].sha256,
  source_archive_attestation_asset_id: result['source-archive-attestation-verification.json'].id,
  source_archive_attestation_sha256: result['source-archive-attestation-verification.json'].sha256,
  source_inventory_attestation_asset_id: result['source-inventory-attestation-verification.json'].id,
  source_inventory_attestation_sha256: result['source-inventory-attestation-verification.json'].sha256
};
for (const [key, value] of Object.entries(values)) await appendFile(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');
process.stdout.write('Created and byte-verified draft Pages release ' + release.id + ' (' + tag + ').\n');
