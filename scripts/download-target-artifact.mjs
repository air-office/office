import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const token = process.env.GITHUB_TOKEN;
const artifactId = Number(process.env.RECEIPT_ARTIFACT_ID);
const expectedDigest = process.env.RECEIPT_ARTIFACT_DIGEST;
const expectedName = 'candidate-receipt-' + process.env.GITHUB_RUN_ID + '-' + process.env.GITHUB_RUN_ATTEMPT;
if (!token || !Number.isSafeInteger(artifactId) || !expectedDigest) throw new Error('Receipt artifact download inputs are incomplete.');
const headers = { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2026-03-10' };
const api = 'https://api.github.com/repos/air-office/office/actions/artifacts/' + artifactId;
const metaResponse = await fetch(api, { headers });
const metaBody = await metaResponse.text();
if (!metaResponse.ok) throw new Error('Receipt artifact metadata request failed (' + metaResponse.status + '): ' + metaBody.slice(0, 1000));
const meta = JSON.parse(metaBody);
const digest = expectedDigest.startsWith('sha256:') ? expectedDigest : 'sha256:' + expectedDigest;
const createdAt = Date.parse(meta.created_at || '');
const expiresAt = Date.parse(meta.expires_at || '');
if (meta.id !== artifactId || meta.name !== expectedName || meta.digest !== digest || meta.expired ||
    !Number.isSafeInteger(meta.size_in_bytes) || meta.size_in_bytes < 1 || meta.size_in_bytes > 1024 * 1024 ||
    !Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt <= Date.now() ||
    Number(meta.workflow_run?.id) !== Number(process.env.GITHUB_RUN_ID) ||
    Number(meta.workflow_run?.repository_id) !== 1511103258 ||
    meta.workflow_run?.head_sha !== process.env.GITHUB_WORKFLOW_SHA) {
  throw new Error('Receipt artifact metadata is stale, ambiguous or not bound to this exact workflow run.');
}
const response = await fetch(api + '/zip', { headers, redirect: 'follow' });
if (!response.ok) throw new Error('Receipt artifact download failed (' + response.status + ').');
const bytes = Buffer.from(await response.arrayBuffer());
const actual = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
if (actual !== digest || bytes.length !== meta.size_in_bytes) throw new Error('Receipt artifact bytes do not match GitHub artifact digest or size.');
await writeFile(process.env.RECEIPT_ARTIFACT_ZIP || 'receipt-artifact.zip', bytes, { flag: 'wx', mode: 0o600 });
process.stdout.write('Downloaded and independently digest-verified the exact candidate receipt artifact.\n');
