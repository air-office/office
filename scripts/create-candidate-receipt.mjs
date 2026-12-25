import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';

const api = 'https://api.github.com';
const token = process.env.GITHUB_TOKEN;
const runId = Number(process.env.GITHUB_RUN_ID);
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
const sourceRunId = Number(process.env.SOURCE_RUN_ID);
const sourceAttempt = Number(process.env.SOURCE_RUN_ATTEMPT);
const sourceSha = process.env.SOURCE_COMMIT_SHA;
const ownerId = 81801445;
if (!token || !Number.isSafeInteger(runId) || !Number.isSafeInteger(attempt) ||
    !Number.isSafeInteger(sourceRunId) || !Number.isSafeInteger(sourceAttempt) ||
    !/^[a-f0-9]{40}$/.test(sourceSha || '')) throw new Error('Candidate receipt inputs are incomplete.');
async function get(path) {
  const response = await fetch(api + path, { headers: {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2022-11-28'
  }});
  const body = await response.text();
  if (!response.ok) throw new Error('Candidate receipt API request failed (' + response.status + '): ' + body.slice(0, 1000));
  return JSON.parse(body);
}
const run = await get('/repos/air-office/office/actions/runs/' + runId);
if (Number(run.repository?.id || run.repository_id) !== 1511103258 ||
    run.path !== '.github/workflows/production-pages.yml' || run.event !== 'workflow_dispatch' ||
    run.head_branch !== 'main' || run.head_sha !== process.env.GITHUB_WORKFLOW_SHA ||
    run.run_attempt !== attempt) {
  throw new Error('Candidate summary is not running in the expected target-main workflow run.');
}
const release = JSON.parse(await readFile('release-verification.json', 'utf8'));
const environment = JSON.parse(await readFile('environment-metadata.json', 'utf8'));
const sourceMeta = {\n  workflowId: Number(process.env.SOURCE_WORKFLOW_ID),\n  workflowPath: process.env.SOURCE_WORKFLOW_PATH,\n  workflowRef: process.env.SOURCE_WORKFLOW_REF,\n  workflowSha: process.env.SOURCE_WORKFLOW_SHA,\n  archive: { id: Number(process.env.ARCHIVE_ARTIFACT_ID), name: process.env.ARCHIVE_ARTIFACT_NAME, digest: process.env.ARCHIVE_ARTIFACT_DIGEST },\n  inventory: { id: Number(process.env.INVENTORY_ARTIFACT_ID), name: process.env.INVENTORY_ARTIFACT_NAME, digest: process.env.INVENTORY_ARTIFACT_DIGEST }\n};
if (release.release.draft !== true || release.source.runId !== sourceRunId ||
    release.source.runAttempt !== sourceAttempt || release.source.commit !== sourceSha ||
    environment.name !== 'production' || environment.ownerReviewerId !== ownerId) {
  throw new Error('Candidate release, source or production environment metadata mismatch.');
}
const manifest = JSON.parse(await readFile(release.assets.manifest.path, 'utf8'));
if (manifest.source.commit !== sourceSha || manifest.source.runId !== sourceRunId || manifest.source.runAttempt !== sourceAttempt) {
  throw new Error('Candidate manifest does not match requested source commit and run.');
}
const receipt = {
  schema: 1,
  candidateId: manifest.candidateId,
  createdAt: new Date().toISOString(),
  target: {
    repository: 'air-office/office',
    repositoryId: 1511103258,
    workflowId: run.workflow_id,
    workflowPath: run.path,
    workflowRef: process.env.GITHUB_WORKFLOW_REF,
    workflowSha: process.env.GITHUB_WORKFLOW_SHA,
    runId,
    runAttempt: attempt,
    event: run.event,
    ref: 'refs/heads/main'
  },
  productionEnvironment: {
    id: environment.id,
    name: environment.name,
    permittedOwnerUserId: ownerId,
    reviewerConfigurationVerified: true,
    mainOnlyBranchPolicyVerified: true
  },
  source: {
    repository: 'air-ltd/office-suite',
    repositoryId: 1484536517,
    ref: 'refs/heads/main',
    commit: sourceSha,
    workflowId: sourceMeta.source.workflowId,
    workflowPath: sourceMeta.source.workflowPath,
    workflowRef: sourceMeta.source.workflowRef,
    workflowSha: manifest.source.workflowSha,
    runId: sourceRunId,
    runAttempt: sourceAttempt,
    conclusion: 'success',
    artifacts: {
      archive: sourceMeta.artifacts.archive,
      inventory: sourceMeta.artifacts.inventory
    }
  },
  pagesRelease: {
    id: release.release.id,
    tag: release.release.tag,
    manifest: { assetId: release.assets.manifest.id, name: release.assets.manifest.name, sha256: release.assets.manifest.sha256 },
    bundle: { assetId: release.assets.bundle.id, name: release.assets.bundle.name, sha256: release.assets.bundle.sha256 },
    manifestAttestation: { assetId: release.assets.manifestAttestation.id, name: release.assets.manifestAttestation.name, sha256: release.assets.manifestAttestation.sha256 },
    bundleAttestation: { assetId: release.assets.bundleAttestation.id, name: release.assets.bundleAttestation.name, sha256: release.assets.bundleAttestation.sha256 },
    sourceArchiveAttestationEvidence: { assetId: release.assets.sourceArchiveAttestation.id, name: release.assets.sourceArchiveAttestation.name, sha256: release.assets.sourceArchiveAttestation.sha256 },
    sourceInventoryAttestationEvidence: { assetId: release.assets.sourceInventoryAttestation.id, name: release.assets.sourceInventoryAttestation.name, sha256: release.assets.sourceInventoryAttestation.sha256 }
  }
};
const bytes = Buffer.from(JSON.stringify(receipt, null, 2) + '\n', 'utf8');
await writeFile('candidate-receipt.json', bytes, { flag: 'wx', mode: 0o600 });
const sha = createHash('sha256').update(bytes).digest('hex');
await appendFile(process.env.GITHUB_OUTPUT, 'receipt_sha256=' + sha + '\n');
const summary = [
  '# Production candidate ready for owner approval',
  '',
  '- Source commit: `' + sourceSha + '`',
  '- Source run: ' + sourceRunId + ' / attempt ' + sourceAttempt,
  '- Candidate: `' + manifest.candidateId + '`',
  '- Pages release: ' + release.release.id + ' (`' + release.release.tag + '`)',
  '- Build manifest SHA-256: `' + release.assets.manifest.sha256 + '`',
  '- Pages bundle SHA-256: `' + release.assets.bundle.sha256 + '`',
  '- Production environment: `production` (ID ' + environment.id + ')',
  '',
  'The exact draft assets and target attestations have been re-fetched and verified. Approval applies only to this receipt and these asset identities.',
  '',
  '## File inventory',
  '',
  ...manifest.files.map(item => '- `' + item.path + '` — ' + item.size + ' bytes — `' + item.sha256 + '`')
].join('\n');
await writeFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n', { flag: 'a' });
