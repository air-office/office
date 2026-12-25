import { appendFile } from 'node:fs/promises';

const token = process.env.GITHUB_TOKEN;
const artifactId = Number(process.env.UPLOADED_ARTIFACT_ID);
const expectedDigest = process.env.UPLOADED_ARTIFACT_DIGEST;
const name = 'candidate-receipt-' + process.env.GITHUB_RUN_ID + '-' + process.env.GITHUB_RUN_ATTEMPT;
if (!token || !Number.isSafeInteger(artifactId) || !expectedDigest) throw new Error('Candidate artifact verification inputs are incomplete.');
const response = await fetch('https://api.github.com/repos/air-office/office/actions/runs/' + process.env.GITHUB_RUN_ID + '/artifacts?per_page=100', {
  headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2026-03-10' }
});
const body = await response.text();
if (!response.ok) throw new Error('Candidate artifact metadata lookup failed (' + response.status + '): ' + body.slice(0, 1000));
const data = JSON.parse(body);
const matches = (data.artifacts || []).filter(a => a.id === artifactId && a.name === name && !a.expired);
if (matches.length !== 1) throw new Error('Candidate receipt artifact ID/name is not unique and unexpired.');
const artifact = matches[0];
const digest = expectedDigest.startsWith('sha256:') ? expectedDigest : 'sha256:' + expectedDigest;
const createdAt = Date.parse(artifact.created_at || '');
const expiresAt = Date.parse(artifact.expires_at || '');
if (artifact.digest !== digest || !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes < 1 ||
    artifact.size_in_bytes > 1024 * 1024 || !Number.isFinite(createdAt) || !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now() || Number(artifact.workflow_run?.id) !== Number(process.env.GITHUB_RUN_ID) ||
    Number(artifact.workflow_run?.repository_id) !== 1511103258 ||
    artifact.workflow_run?.head_sha !== process.env.GITHUB_WORKFLOW_SHA || artifact.workflow_run?.head_branch !== 'main') {
  throw new Error('Candidate receipt artifact metadata does not match this exact workflow run and digest.');
}
await appendFile(process.env.GITHUB_OUTPUT,
  'receipt_artifact_id=' + artifact.id + '\n' +
  'receipt_artifact_digest=' + artifact.digest + '\n' +
  'receipt_artifact_name=' + artifact.name + '\n' +
  'receipt_artifact_created_at=' + artifact.created_at + '\n');
process.stdout.write('Verified unique candidate receipt artifact ' + artifact.id + ' and digest.\n');
