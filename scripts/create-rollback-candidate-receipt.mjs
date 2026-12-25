import { appendFile, readFile, writeFile } from 'node:fs/promises';

const token = process.env.GITHUB_TOKEN;
const runId = Number(process.env.GITHUB_RUN_ID);
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
const ownerId = 81801445;
if (!token || !Number.isSafeInteger(runId) || !Number.isSafeInteger(attempt)) throw new Error('Rollback receipt runtime identity is invalid.');
const target = JSON.parse(await readFile('rollback-target.json', 'utf8'));
const release = JSON.parse(await readFile('release-verification.json', 'utf8'));
const environment = JSON.parse(await readFile('environment-metadata.json', 'utf8'));
const manifest = JSON.parse(await readFile('release-assets/build-manifest.json', 'utf8'));
if (target.operation !== 'rollback' || release.release.id !== target.pagesRelease.id ||
    release.release.tag !== target.pagesRelease.tag || environment.name !== 'production' ||
    environment.ownerReviewerId !== ownerId) throw new Error('Rollback target or environment identity mismatch.');
const response = await fetch('https://api.github.com/repos/air-office/office/actions/runs/' + runId, {
  headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2026-03-10' }
});
const body = await response.text();
if (!response.ok) throw new Error('Cannot verify rollback workflow run (' + response.status + '): ' + body.slice(0, 1000));
const run = JSON.parse(body);
if (Number(run.repository?.id || run.repository_id) !== 1511103258 || run.status !== 'in_progress' ||
    run.path !== '.github/workflows/rollback-production.yml' || run.event !== 'workflow_dispatch' ||
    run.head_branch !== 'main' || run.head_sha !== process.env.GITHUB_WORKFLOW_SHA ||
    run.run_attempt !== attempt) throw new Error('Rollback workflow is not running from the trusted target main branch.');
const source = {
  repository: manifest.source.repository,
  repositoryId: manifest.source.repositoryId,
  ref: manifest.source.ref,
  commit: manifest.source.commit,
  workflowId: manifest.source.workflowId,
  workflowPath: manifest.source.workflowPath,
  workflowRef: manifest.source.workflowRef,
  workflowSha: manifest.source.workflowSha,
  runId: manifest.source.runId,
  runAttempt: manifest.source.runAttempt,
  conclusion: manifest.source.conclusion,
  artifacts: {
    archive: {
      id: manifest.sourceArtifacts.siteArchive.artifactId,
      name: manifest.sourceArtifacts.siteArchive.artifactName,
      digest: manifest.sourceArtifacts.siteArchive.artifactDigest
    },
    inventory: {
      id: manifest.sourceArtifacts.companionInventory.artifactId,
      name: manifest.sourceArtifacts.companionInventory.artifactName,
      digest: manifest.sourceArtifacts.companionInventory.artifactDigest
    }
  }
};
const pagesAssets = release.assets;
const receipt = {
  schema: 1,
  operation: 'rollback',
  candidateId: 'office-pages-rollback-' + target.pagesRelease.id + '-' + runId + '-' + attempt,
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
  source,
  pagesRelease: {
    id: release.release.id,
    tag: release.release.tag,
    manifest: { assetId: pagesAssets.manifest.assetId, name: pagesAssets.manifest.name, sha256: pagesAssets.manifest.sha256 },
    bundle: { assetId: pagesAssets.bundle.assetId, name: pagesAssets.bundle.name, sha256: pagesAssets.bundle.sha256 },
    manifestAttestation: { assetId: pagesAssets.manifestAttestation.assetId, name: pagesAssets.manifestAttestation.name, sha256: pagesAssets.manifestAttestation.sha256 },
    bundleAttestation: { assetId: pagesAssets.bundleAttestation.assetId, name: pagesAssets.bundleAttestation.name, sha256: pagesAssets.bundleAttestation.sha256 },
    sourceArchiveAttestationEvidence: { assetId: pagesAssets.sourceArchiveAttestation.assetId, name: pagesAssets.sourceArchiveAttestation.name, sha256: pagesAssets.sourceArchiveAttestation.sha256 },
    sourceInventoryAttestationEvidence: { assetId: pagesAssets.sourceInventoryAttestation.assetId, name: pagesAssets.sourceInventoryAttestation.name, sha256: pagesAssets.sourceInventoryAttestation.sha256 }
  },
  rollback: {
    reason: target.reason,
    restoredPagesReleaseId: target.pagesRelease.id,
    restoredPagesReleaseTag: target.pagesRelease.tag,
    priorAuthorisation: target.priorAuthorisation,
    priorDeploymentVerification: target.priorDeploymentVerification
  }
};
const bytes = Buffer.from(JSON.stringify(receipt, null, 2) + '\n');
await writeFile('candidate-receipt.json', bytes, { flag: 'wx', mode: 0o600 });
const sha = await import('node:crypto').then(({createHash}) => createHash('sha256').update(bytes).digest('hex'));
await appendFile(process.env.GITHUB_OUTPUT, 'receipt_sha256=' + sha + '\n');
await appendFile(process.env.GITHUB_STEP_SUMMARY,
  '# Rollback candidate ready for approval\n\n' +
  '- Reason: ' + target.reason + '\n' +
  '- Restored Pages release: ' + target.pagesRelease.id + ' (' + target.pagesRelease.tag + ')\n' +
  '- Source commit: `' + source.commit + '`\n' +
  '- Manifest SHA-256: `' + receipt.pagesRelease.manifest.sha256 + '`\n' +
  '- Bundle SHA-256: `' + receipt.pagesRelease.bundle.sha256 + '`\n' +
  '- Prior authorisation record: ' + target.priorAuthorisation.releaseId + '\n' +
  '- Prior successful deployment record: ' + target.priorDeploymentVerification.releaseId + '\n\n' +
  'This is a new rollback decision. The original publication approval is not reused.\n'
);
