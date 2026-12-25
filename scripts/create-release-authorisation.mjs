import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';

const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error('GITHUB_TOKEN is missing.');
const receipt = JSON.parse(await readFile('candidate-receipt.json', 'utf8'));
const approval = JSON.parse(await readFile('approval-evidence.json', 'utf8'));
const environmentPolicy = JSON.parse(await readFile('environment-metadata.json', 'utf8'));
if (environmentPolicy.name !== 'production' || environmentPolicy.id !== approval.productionEnvironment.id || environmentPolicy.ownerReviewerId !== approval.productionEnvironment.reviewer.id || environmentPolicy.reviewerType !== 'User' || environmentPolicy.preventSelfReview !== false || environmentPolicy.deploymentBranchPolicy?.protectedBranches !== false || environmentPolicy.deploymentBranchPolicy?.customBranchPolicies !== true || environmentPolicy.deploymentBranchPolicy?.branches?.length !== 1 || environmentPolicy.deploymentBranchPolicy.branches[0].name !== 'main') {
  throw new Error('Production environment policy evidence differs from the verified owner approval.');
}
const releaseVerification = JSON.parse(await readFile('release-verification.json', 'utf8'));
const manifest = JSON.parse(await readFile('release-assets/build-manifest.json', 'utf8'));
const immutablePolicy = JSON.parse(await readFile('immutable-release-policy.json', 'utf8'));
const publishedPages = JSON.parse(await readFile('published-pages-release.json', 'utf8'));
if (publishedPages.id !== receipt.pagesRelease.id || publishedPages.tag !== receipt.pagesRelease.tag || publishedPages.immutable !== true ||
    releaseVerification.release.id !== publishedPages.id || releaseVerification.release.tag !== publishedPages.tag) {
  throw new Error('Approved Pages bundle release is not confirmed immutable or staged identity changed.');
}
const expectedPagesAssets = [
  receipt.pagesRelease.bundle, receipt.pagesRelease.manifest,
  receipt.pagesRelease.bundleAttestation, receipt.pagesRelease.manifestAttestation,
  receipt.pagesRelease.sourceArchiveAttestationEvidence, receipt.pagesRelease.sourceInventoryAttestationEvidence
];
if (!Array.isArray(publishedPages.assets) || publishedPages.assets.length !== expectedPagesAssets.length ||
    expectedPagesAssets.some(expected => publishedPages.assets.filter(actual =>
      actual.id === expected.assetId && actual.name === expected.name && actual.sha256 === expected.sha256
    ).length !== 1)) {
  throw new Error('Immutable Pages release asset inventory differs from the approved candidate receipt.');
}
const sourceArchiveAttestation = JSON.parse(await readFile('source-archive-attestation-verification.json', 'utf8'));
const sourceInventoryAttestation = JSON.parse(await readFile('source-inventory-attestation-verification.json', 'utf8'));
const targetBundleAttestation = JSON.parse(await readFile('target-bundle-attestation-verification.json', 'utf8'));
const targetManifestAttestation = JSON.parse(await readFile('target-manifest-attestation-verification.json', 'utf8'));
const api = 'https://api.github.com';
const tag = 'office-pages-authorisation-' + receipt.source.runId + '-' + receipt.source.runAttempt + '-' + receipt.target.runId + '-' + receipt.target.runAttempt;
async function request(url, options = {}) {
  const response = await fetch(url, { ...options, headers: {
    Accept: options.accept || 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2026-03-10',
    ...(options.headers || {})
  }, redirect: 'follow' });
  const body = await response.text();
  if (!response.ok) throw new Error('Authorisation record API failed (' + response.status + '): ' + body.slice(0, 1200));
  return body ? JSON.parse(body) : {};
}
const tagCheck = await fetch(api + '/repos/air-office/office/git/ref/tags/' + encodeURIComponent(tag), {
  headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2026-03-10' }
});
if (tagCheck.status !== 404) throw new Error('Authorisation record tag already exists or cannot be checked.');
const draft = await request(api + '/repos/air-office/office/releases', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    tag_name: tag, target_commitish: 'main',
    name: 'Office Suite release authorisation ' + receipt.candidateId,
    body: 'Immutable authorisation evidence for Pages bundle release ' + receipt.pagesRelease.id + '.',
    draft: true, prerelease: false
  })
});
if (!draft.id || draft.draft !== true || draft.tag_name !== tag) throw new Error('Could not create unique authorisation-record draft release.');

const record = {
  schema: 1,
  operation: receipt.operation || 'release',
  rollback: receipt.rollback || null,
  recordId: tag,
  recordReleaseId: draft.id,
  recordTag: tag,
  createdAt: new Date().toISOString(),
  pagesRelease: {
    repository: 'air-office/office',
    repositoryId: 1511103258,
    releaseId: receipt.pagesRelease.id,
    tag: receipt.pagesRelease.tag,
    immutable: true,
    immutableReleaseEvidence: publishedPages,
    manifest: receipt.pagesRelease.manifest,
    bundle: receipt.pagesRelease.bundle,
    manifestAttestation: receipt.pagesRelease.manifestAttestation,
    bundleAttestation: receipt.pagesRelease.bundleAttestation,
    attestationVerification: {
      manifest: { verified: true, evidenceFile: 'target-manifest-attestation-verification.json', evidenceSha256: createHash('sha256').update(await readFile('target-manifest-attestation-verification.json')).digest('hex') },
      bundle: { verified: true, evidenceFile: 'target-bundle-attestation-verification.json', evidenceSha256: createHash('sha256').update(await readFile('target-bundle-attestation-verification.json')).digest('hex') }
    }
  },
  targetBuild: manifest.targetBuild,
  source: {
    repository: receipt.source.repository,
    repositoryId: receipt.source.repositoryId,
    ref: receipt.source.ref,
    commit: receipt.source.commit,
    workflowId: receipt.source.workflowId,
    workflowPath: receipt.source.workflowPath,
    workflowRef: receipt.source.workflowRef,
    workflowSha: receipt.source.workflowSha,
    runId: receipt.source.runId,
    runAttempt: receipt.source.runAttempt,
    conclusion: receipt.source.conclusion,
    artifacts: receipt.source.artifacts,
    attestationVerification: {
      archive: { verified: true, verificationMode: receipt.operation === 'rollback' ? 'retained-prior-authorisation-evidence-rehashed' : 'reverified-during-publication', subjectSha256: manifest.sourceArtifacts.siteArchive.archiveSha256, stageBVerificationAsset: receipt.pagesRelease.sourceArchiveAttestationEvidence, evidenceFile: 'source-archive-attestation-verification.json', evidenceSha256: createHash('sha256').update(await readFile('source-archive-attestation-verification.json')).digest('hex') },
      inventory: { verified: true, verificationMode: receipt.operation === 'rollback' ? 'retained-prior-authorisation-evidence-rehashed' : 'reverified-during-publication', subjectSha256: manifest.sourceArtifacts.companionInventory.inventorySha256, stageBVerificationAsset: receipt.pagesRelease.sourceInventoryAttestationEvidence, evidenceFile: 'source-inventory-attestation-verification.json', evidenceSha256: createHash('sha256').update(await readFile('source-inventory-attestation-verification.json')).digest('hex') }
    }
  },
  environmentPolicy,
  approval: {
    decision: 'approved',
    ownerUserId: approval.productionEnvironment.reviewer.id,
    ownerLogin: approval.productionEnvironment.reviewer.login,
    environmentId: approval.productionEnvironment.id,
    environmentName: approval.productionEnvironment.name,
    candidateReceiptArtifactId: approval.candidateReceipt.artifactId,
    candidateReceiptArtifactDigest: approval.candidateReceipt.artifactDigest,
    candidateReceiptContentSha256: approval.candidateReceipt.contentSha256,
    candidateReceiptCreatedAt: approval.candidateReceipt.createdAt,
    targetWorkflow: approval.targetWorkflow,
    approvalsApi: { state: approval.productionEnvironment.approvalState, reviewerId: approval.productionEnvironment.reviewer.id },
    auditEvent: approval.approvalAuditEvent
  },
  immutableReleasePolicy: immutablePolicy
};
const evidenceFiles = [
  { name: 'candidate-receipt.json', bytes: await readFile('candidate-receipt.json'), type: 'application/json' },
  { name: 'approval-evidence.json', bytes: await readFile('approval-evidence.json'), type: 'application/json' },
  { name: 'source-archive-attestation-verification.json', bytes: await readFile('source-archive-attestation-verification.json'), type: 'application/json' },
  { name: 'source-inventory-attestation-verification.json', bytes: await readFile('source-inventory-attestation-verification.json'), type: 'application/json' },
  { name: 'target-bundle-attestation-verification.json', bytes: await readFile('target-bundle-attestation-verification.json'), type: 'application/json' },
  { name: 'target-manifest-attestation-verification.json', bytes: await readFile('target-manifest-attestation-verification.json'), type: 'application/json' },
  { name: 'immutable-release-policy.json', bytes: await readFile('immutable-release-policy.json'), type: 'application/json' }
];
const evidenceLimits = {
  'candidate-receipt.json': 1 * 1024 * 1024,
  'approval-evidence.json': 5 * 1024 * 1024,
  'source-archive-attestation-verification.json': 20 * 1024 * 1024,
  'source-inventory-attestation-verification.json': 20 * 1024 * 1024,
  'target-bundle-attestation-verification.json': 20 * 1024 * 1024,
  'target-manifest-attestation-verification.json': 20 * 1024 * 1024,
  'immutable-release-policy.json': 1 * 1024 * 1024
};
for (const asset of evidenceFiles) {
  if (!evidenceLimits[asset.name] || asset.bytes.length < 1 || asset.bytes.length > evidenceLimits[asset.name]) {
    throw new Error('Authorisation evidence asset exceeds its size policy: ' + asset.name);
  }
}
const candidateReceiptSha256 = createHash('sha256').update(evidenceFiles[0].bytes).digest('hex');
const approvalEvidenceSha256 = createHash('sha256').update(evidenceFiles[1].bytes).digest('hex');
const immutablePolicySha256 = createHash('sha256').update(evidenceFiles[6].bytes).digest('hex');
if (approval.candidateReceipt.contentSha256 !== candidateReceiptSha256) {
  throw new Error('Candidate receipt content digest differs from verified approval evidence.');
}
record.approval.candidateReceiptContentSha256 = candidateReceiptSha256;
record.approvalEvidenceSha256 = approvalEvidenceSha256;
record.immutableReleasePolicySha256 = immutablePolicySha256;

const uploadBase = draft.upload_url.split('{')[0];
const evidenceAssetRecords = [];
for (const asset of evidenceFiles) {
  const expectedSha256 = createHash('sha256').update(asset.bytes).digest('hex');
  const uploaded = await request(uploadBase + '?name=' + encodeURIComponent(asset.name), {
    method: 'POST',
    headers: { 'Content-Type': asset.type, 'Content-Length': String(asset.bytes.length) },
    body: asset.bytes
  });
  if (!uploaded.id || uploaded.name !== asset.name || uploaded.state !== 'uploaded' || uploaded.size !== asset.bytes.length) {
    throw new Error('Evidence asset upload metadata is invalid: ' + asset.name);
  }
  const response = await fetch(api + '/repos/air-office/office/releases/assets/' + uploaded.id, {
    headers: { Accept: 'application/octet-stream', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2026-03-10' },
    redirect: 'follow'
  });
  if (!response.ok) throw new Error('Cannot re-fetch uploaded authorisation evidence asset: ' + asset.name);
  const bytes = Buffer.from(await response.arrayBuffer());
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== expectedSha256 || bytes.length !== asset.bytes.length) {
    throw new Error('Uploaded authorisation evidence bytes differ: ' + asset.name);
  }
  evidenceAssetRecords.push({ id: uploaded.id, name: asset.name, size: bytes.length, sha256 });
}
record.evidenceAssets = evidenceAssetRecords;

const recordBytes = Buffer.from(JSON.stringify(record, null, 2) + '\n');
if (recordBytes.length < 1 || recordBytes.length > 10 * 1024 * 1024) throw new Error('Release authorisation record exceeds its size policy.');
const recordDigest = createHash('sha256').update(recordBytes).digest('hex');
const recordUpload = await request(uploadBase + '?name=release-authorisation.json', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Content-Length': String(recordBytes.length) },
  body: recordBytes
});
if (!recordUpload.id || recordUpload.name !== 'release-authorisation.json' ||
    recordUpload.state !== 'uploaded' || recordUpload.size !== recordBytes.length) {
  throw new Error('Release authorisation record asset upload metadata is invalid.');
}
const published = await request(api + '/repos/air-office/office/releases/' + draft.id, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ draft: false })
});
if (published.draft !== false || published.immutable !== true || published.id !== draft.id || published.tag_name !== tag || published.target_commitish !== 'main') {
  throw new Error('Authorisation record release did not become immutable; deployment must not proceed.');
}
const publishedAssets = await request(api + '/repos/air-office/office/releases/' + draft.id + '/assets?per_page=100');
if (!Array.isArray(publishedAssets) || publishedAssets.length !== evidenceFiles.length + 1) {
  throw new Error('Authorisation release asset inventory is incomplete.');
}
const expectedAssets = [
  ...evidenceAssetRecords,
  { id: recordUpload.id, name: 'release-authorisation.json', size: recordBytes.length, sha256: recordDigest }
];
for (const expected of expectedAssets) {
  const matches = publishedAssets.filter(asset => asset.id === expected.id && asset.name === expected.name && asset.state === 'uploaded');
  if (matches.length !== 1 || matches[0].size !== expected.size ||
      (matches[0].digest && matches[0].digest !== 'sha256:' + expected.sha256)) {
    throw new Error('Published immutable authorisation asset metadata changed: ' + expected.name);
  }
  const response = await fetch(api + '/repos/air-office/office/releases/assets/' + expected.id, {
    headers: { Accept: 'application/octet-stream', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2026-03-10' },
    redirect: 'follow'
  });
  if (!response.ok) throw new Error('Cannot re-fetch immutable authorisation asset: ' + expected.name);
  const bytes = Buffer.from(await response.arrayBuffer());
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== expected.sha256 || bytes.length !== expected.size) {
    throw new Error('Published immutable authorisation asset bytes failed digest verification: ' + expected.name);
  }
}
await (await import('node:fs/promises')).writeFile('authorisation-release.json', JSON.stringify({
  releaseId: draft.id, tag, assetId: recordUpload.id, assetSha256: recordDigest,
  immutable: true, evidenceAssets: evidenceAssetRecords
}, null, 2) + '\n');
await appendFile(process.env.GITHUB_OUTPUT,
  'authorisation_release_id=' + draft.id + '\n' +
  'authorisation_release_tag=' + tag + '\n' +
  'authorisation_asset_id=' + recordAsset.id + '\n' +
  'authorisation_asset_sha256=' + recordDigest + '\n');
process.stdout.write('Published immutable release authorisation record ' + draft.id + '.\n');
