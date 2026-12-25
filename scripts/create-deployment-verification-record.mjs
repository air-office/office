import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';

const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error('GITHUB_TOKEN is missing.');
const verification = JSON.parse(await readFile('deployment-verification.json', 'utf8'));
const authorisation = JSON.parse(await readFile('authorisation-release.json', 'utf8'));
const runId = Number(process.env.GITHUB_RUN_ID);
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
if (authorisation.immutable !== true || !authorisation.releaseId || !authorisation.assetId || !/^[a-f0-9]{64}$/.test(authorisation.assetSha256 || '')) throw new Error('Immutable release authorisation reference is incomplete.');
const tag = 'office-pages-deployment-verification-' + runId + '-' + attempt;
const api = 'https://api.github.com';
async function request(url, options = {}) {
  const response = await fetch(url, { ...options, headers: {
    Accept: options.accept || 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2026-03-10',
    ...(options.headers || {})
  }, redirect: 'follow' });
  const body = await response.text();
  if (!response.ok) throw new Error('Deployment verification record API failed (' + response.status + '): ' + body.slice(0, 1200));
  return body ? JSON.parse(body) : {};
}
const tagCheck = await fetch(api + '/repos/air-office/office/git/ref/tags/' + encodeURIComponent(tag), {
  headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2026-03-10' }
});
if (tagCheck.status !== 404) throw new Error('Deployment verification tag already exists or cannot be checked.');
const draft = await request(api + '/repos/air-office/office/releases', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    tag_name: tag, target_commitish: 'main',
    name: 'Office Suite deployment verification ' + runId + '.' + attempt,
    body: 'Post-deployment verification evidence for Pages publication run ' + runId + '.',
    draft: true, prerelease: false
  })
});
if (!draft.id || draft.draft !== true || draft.tag_name !== tag) throw new Error('Could not create unique deployment verification draft release.');
const record = {
  ...verification,
  recordId: tag,
  recordReleaseId: draft.id,
  recordTag: tag,
  authorisationRecord: {
    releaseId: authorisation.releaseId,
    tag: authorisation.tag,
    assetId: authorisation.assetId,
    assetSha256: authorisation.assetSha256
  }
};
const bytes = Buffer.from(JSON.stringify(record, null, 2) + '\n');
const uploadBase = draft.upload_url.split('{')[0];
await request(uploadBase + '?name=deployment-verification.json', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Content-Length': String(bytes.length) },
  body: bytes
});
const published = await request(api + '/repos/air-office/office/releases/' + draft.id, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ draft: false })
});
if (published.draft !== false || published.immutable !== true || published.id !== draft.id || published.tag_name !== tag || published.target_commitish !== 'main') {
  throw new Error('Deployment verification record did not become immutable. The owner must be alerted.');
}
const assets = await request(api + '/repos/air-office/office/releases/' + draft.id + '/assets?per_page=100');
if (!Array.isArray(assets) || assets.length !== 1 || assets[0].name !== 'deployment-verification.json') {
  throw new Error('Published deployment verification record asset inventory is invalid.');
}
const asset = assets[0];
const response = await fetch(api + '/repos/air-office/office/releases/assets/' + asset.id, {
  headers: { Accept: 'application/octet-stream', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2026-03-10' },
  redirect: 'follow'
});
if (!response.ok) throw new Error('Cannot re-fetch immutable deployment verification record.');
const actual = Buffer.from(await response.arrayBuffer());
const digest = createHash('sha256').update(bytes).digest('hex');
if (asset.state !== 'uploaded' || asset.size !== bytes.length || (asset.digest && asset.digest !== 'sha256:' + digest) ||
    actual.length !== bytes.length || createHash('sha256').update(actual).digest('hex') !== digest) {
  throw new Error('Published deployment verification record failed digest verification.');
}
await writeFile('deployment-verification-release.json', JSON.stringify({
  releaseId: draft.id, tag, assetId: asset.id, assetSha256: digest, immutable: true,
  deploymentResult: verification.verification.result
}, null, 2) + '\n');
await appendFile(process.env.GITHUB_OUTPUT,
  'verification_release_id=' + draft.id + '\n' +
  'verification_release_tag=' + tag + '\n' +
  'verification_asset_id=' + asset.id + '\n' +
  'verification_asset_sha256=' + digest + '\n' +
  'deployment_result=' + verification.verification.result + '\n');
process.stdout.write('Published immutable deployment verification record ' + draft.id + ' (' + verification.verification.result + ').\n');
