import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';

const token = process.env.GITHUB_TOKEN;
const receipt = JSON.parse(await readFile('candidate-receipt.json', 'utf8'));
const releaseId = receipt.pagesRelease.id;
const tag = receipt.pagesRelease.tag;
if (!token || !Number.isSafeInteger(releaseId) || !tag) throw new Error('Approved Pages release identity is missing.');
const api = 'https://api.github.com';
async function request(url, options = {}) {
  const response = await fetch(url, { ...options, headers: {
    Accept: options.accept || 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2022-11-28',
    ...(options.headers || {})
  }, redirect: 'follow' });
  const body = await response.text();
  if (!response.ok) throw new Error('Pages release publication API failed (' + response.status + '): ' + body.slice(0, 1200));
  return body ? JSON.parse(body) : {};
}
const release = await request(api + '/repos/air-office/office/releases/' + releaseId, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ draft: false })
});
if (release.id !== releaseId || release.tag_name !== tag || release.draft !== false ||
    release.immutable !== true || release.target_commitish !== 'main') {
  throw new Error('Pages bundle release did not become immutable with its exact approved identity.');
}
const assets = await request(api + '/repos/air-office/office/releases/' + releaseId + '/assets?per_page=100');
if (!Array.isArray(assets) || assets.length !== 6) throw new Error('Immutable Pages release asset inventory changed.');
const expected = [
  receipt.pagesRelease.bundle,
  receipt.pagesRelease.manifest,
  receipt.pagesRelease.bundleAttestation,
  receipt.pagesRelease.manifestAttestation,
  receipt.pagesRelease.sourceArchiveAttestationEvidence,
  receipt.pagesRelease.sourceInventoryAttestationEvidence
];
const verified = [];
for (const item of expected) {
  const matches = assets.filter(asset => asset.id === item.assetId && asset.name === item.name && asset.state === 'uploaded');
  if (matches.length !== 1) throw new Error('Approved immutable Pages asset ID/name changed: ' + item.name);
  const asset = matches[0];
  const response = await fetch(api + '/repos/air-office/office/releases/assets/' + asset.id, {
    headers: { Accept: 'application/octet-stream', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'follow'
  });
  if (!response.ok) throw new Error('Cannot re-fetch immutable Pages asset ' + item.name);
  const bytes = Buffer.from(await response.arrayBuffer());
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (sha !== item.sha256 || bytes.length !== asset.size || (asset.digest && asset.digest !== 'sha256:' + sha)) {
    throw new Error('Immutable Pages asset byte digest changed: ' + item.name);
  }
  verified.push({ id: asset.id, name: asset.name, size: bytes.length, sha256: sha });
}
const result = { id: release.id, tag: release.tag_name, immutable: release.immutable, targetCommitish: release.target_commitish, verifiedAt: new Date().toISOString(), assets: verified };
await writeFile('published-pages-release.json', JSON.stringify(result, null, 2) + '\n');
await appendFile(process.env.GITHUB_OUTPUT, 'pages_release_immutable=true\n');
process.stdout.write('Published and byte-verified immutable Pages bundle release ' + release.id + '.\n');
