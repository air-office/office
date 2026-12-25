import { appendFile, writeFile } from 'node:fs/promises';

const token = process.env.SOURCE_TOKEN;
const runId = process.env.SOURCE_RUN_ID;
const attempt = Number(process.env.SOURCE_RUN_ATTEMPT);
const commit = process.env.SOURCE_COMMIT_SHA;
const api = 'https://api.github.com';
const sourceRepo = 'air-ltd/office-suite';
const expectedWorkflowId = 441884836;
if (!token || !/^\d+$/.test(runId || '') || !Number.isInteger(attempt) || attempt < 1 || !/^[a-f0-9]{40}$/.test(commit || '')) {
  throw new Error('Source run request is incomplete or malformed.');
}
async function get(path) {
  const response = await fetch(api + path, { headers: {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2026-03-10'
  }});
  const body = await response.text();
  if (!response.ok) throw new Error('Source GitHub API request failed (' + response.status + '): ' + body.slice(0, 1000));
  return JSON.parse(body);
}
const run = await get('/repos/' + sourceRepo + '/actions/runs/' + runId);
const repoId = Number(run.repository?.id || run.repository_id);
if (repoId !== 1484536517 || run.path !== '.github/workflows/ci.yml' || run.workflow_id !== expectedWorkflowId ||
    run.event !== 'push' || run.head_branch !== 'main' || run.head_sha !== commit ||
    run.run_attempt !== attempt || run.status !== 'completed' || run.conclusion !== 'success') {
  throw new Error('Source run is not the exact successful trusted main build. ' + JSON.stringify({
    repoId, path: run.path, workflowId: run.workflow_id, event: run.event,
    branch: run.head_branch, sha: run.head_sha, attempt: run.run_attempt,
    status: run.status, conclusion: run.conclusion
  }));
}
const list = await get('/repos/' + sourceRepo + '/actions/runs/' + runId + '/artifacts?per_page=100');
const names = {
  archive: 'production-site-archive-' + runId + '-' + attempt,
  inventory: 'production-site-inventory-' + runId + '-' + attempt
};
function exactArtifact(kind) {
  const matches = (list.artifacts || []).filter(a => a.name === names[kind] && !a.expired);
  if (matches.length !== 1) throw new Error('Expected exactly one unexpired ' + kind + ' artifact; found ' + matches.length + '.');
  const a = matches[0];
  const maximumBytes = kind === 'archive' ? 300 * 1024 * 1024 : 10 * 1024 * 1024;
  const createdAt = Date.parse(a.created_at || '');
  const expiresAt = Date.parse(a.expires_at || '');
  if (!a.id || !/^sha256:[a-f0-9]{64}$/.test(a.digest || '') ||
      !Number.isSafeInteger(a.size_in_bytes) || a.size_in_bytes < 1 || a.size_in_bytes > maximumBytes ||
      !Number.isFinite(createdAt) || createdAt < Date.parse(run.created_at) ||
      !Number.isFinite(expiresAt) || expiresAt <= Date.now() ||
      Number(a.workflow_run?.id) !== Number(runId) ||
      Number(a.workflow_run?.repository_id) !== repoId ||
      a.workflow_run?.head_branch !== 'main' ||
      a.workflow_run?.head_sha !== commit) {
    throw new Error('Source artifact metadata, size, expiry or run identity is invalid: ' + kind);
  }
  return { id: a.id, name: a.name, digest: a.digest, size: a.size_in_bytes, createdAt: a.created_at, expiresAt: a.expires_at };
}
const metadata = {
  source: {
    repository: sourceRepo, repositoryId: repoId, runId: Number(runId), runAttempt: attempt,
    workflowId: run.workflow_id, workflowPath: run.path, workflowRef: 'air-ltd/office-suite/' + run.path + '@refs/heads/main',
    workflowSha: run.head_sha, ref: 'refs/heads/main', commit: run.head_sha,
    event: run.event, conclusion: run.conclusion, createdAt: run.created_at, updatedAt: run.updated_at
  },
  artifacts: { archive: exactArtifact('archive'), inventory: exactArtifact('inventory') }
};
await writeFile(process.env.SOURCE_METADATA_PATH || 'source-metadata.json', JSON.stringify(metadata, null, 2) + '\n');
const out = process.env.GITHUB_OUTPUT;
await appendFile(out,
  'workflow_id=' + metadata.source.workflowId + '\\n' +
  'workflow_path=' + metadata.source.workflowPath + '\\n' +
  'workflow_ref=' + metadata.source.workflowRef + '\\n' +
  'workflow_sha=' + metadata.source.workflowSha + '\\n');
for (const [kind, artifact] of Object.entries(metadata.artifacts)) {
  await import('node:fs/promises').then(({ appendFile }) => appendFile(out, kind.toUpperCase() + '_ARTIFACT_ID=' + artifact.id + '\n' + kind.toUpperCase() + '_ARTIFACT_DIGEST=' + artifact.digest + '\n'));
}
process.stdout.write('Verified source run ' + runId + ' attempt ' + attempt + ' and its two unique artifacts.\n');
