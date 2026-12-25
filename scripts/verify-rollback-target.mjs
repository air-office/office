import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const token = process.env.GITHUB_TOKEN;
const pagesReleaseId = Number(process.env.PAGES_RELEASE_ID);
const authorisationReleaseId = Number(process.env.AUTHORISATION_RELEASE_ID);
const verificationReleaseId = Number(process.env.VERIFICATION_RELEASE_ID);
const reason = (process.env.ROLLBACK_REASON || '').trim();
if (!token || !Number.isSafeInteger(pagesReleaseId) || !Number.isSafeInteger(authorisationReleaseId) ||
    !Number.isSafeInteger(verificationReleaseId) || reason.length < 10 || reason.length > 500 ||
    /[\x00-\x1f\x7f]/.test(reason)) {
  throw new Error('Rollback requires three exact release IDs and a 10–500 character reason.');
}
const api = 'https://api.github.com';
async function request(url, accept = 'application/vnd.github+json') {
  const response = await fetch(url, { headers: {
    Accept: accept,
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2026-03-10'
  }, redirect: 'follow' });
  if (!response.ok) {
    const body = await response.text();
    throw new Error('Rollback target API request failed (' + response.status + '): ' + body.slice(0, 1200));
  }
  return response;
}
async function getRelease(id) {
  const response = await request(api + '/repos/air-office/office/releases/' + id);
  const release = await response.json();
  if (release.id !== id || release.draft !== false || release.immutable !== true || release.target_commitish !== 'main') {
    throw new Error('Rollback target release is not the exact immutable main-targeted release: ' + id);
  }
  return release;
}
async function getAssets(id) {
  const response = await request(api + '/repos/air-office/office/releases/' + id + '/assets?per_page=100');
  return await response.json();
}
async function downloadAsset(asset, output) {
  const limits = {
    'pages-bundle.zip': 256 * 1024 * 1024,
    'build-manifest.json': 10 * 1024 * 1024,
    'bundle-attestation.json': 20 * 1024 * 1024,
    'manifest-attestation.json': 20 * 1024 * 1024,
    'source-archive-attestation-verification.json': 20 * 1024 * 1024,
    'source-inventory-attestation-verification.json': 20 * 1024 * 1024,
    'release-authorisation.json': 10 * 1024 * 1024,
    'deployment-verification.json': 10 * 1024 * 1024,
    'candidate-receipt.json': 1 * 1024 * 1024,
    'approval-evidence.json': 5 * 1024 * 1024,
    'target-bundle-attestation-verification.json': 20 * 1024 * 1024,
    'target-manifest-attestation-verification.json': 20 * 1024 * 1024,
    'immutable-release-policy.json': 1 * 1024 * 1024
  };
  const maximumBytes = limits[asset?.name];
  if (!asset || !Number.isSafeInteger(asset.id) || asset.state !== 'uploaded' ||
      !Number.isSafeInteger(asset.size) || asset.size < 1 || !maximumBytes || asset.size > maximumBytes) {
    throw new Error('Rollback release asset metadata or size is invalid: ' + (asset?.name || 'unknown'));
  }
  const response = await request(api + '/repos/air-office/office/releases/assets/' + asset.id, 'application/octet-stream');
  const bytes = Buffer.from(await response.arrayBuffer());
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== asset.size || (asset.digest && asset.digest !== 'sha256:' + sha)) throw new Error('Rollback evidence asset bytes do not match GitHub metadata: ' + asset.name);
  if (output) await writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
  return { id: asset.id, name: asset.name, size: bytes.length, sha256: sha, bytes };
}
const [pagesRelease, authorisationRelease, verificationRelease] = await Promise.all([
  getRelease(pagesReleaseId), getRelease(authorisationReleaseId), getRelease(verificationReleaseId)
]);
const [pagesAssets, authorisationAssets, verificationAssets] = await Promise.all([
  getAssets(pagesReleaseId), getAssets(authorisationReleaseId), getAssets(verificationReleaseId)
]);
const authAsset = (authorisationAssets || []).filter(asset => asset.name === 'release-authorisation.json');
const verificationAsset = (verificationAssets || []).filter(asset => asset.name === 'deployment-verification.json');
if (authAsset.length !== 1 || verificationAsset.length !== 1 ||
    (authorisationAssets || []).length !== 8 || (verificationAssets || []).length !== 1) {
  throw new Error('Prior audit releases do not contain the exact expected immutable evidence asset sets.');
}
const expectedAuthNames = [
  'release-authorisation.json', 'candidate-receipt.json', 'approval-evidence.json',
  'source-archive-attestation-verification.json', 'source-inventory-attestation-verification.json',
  'target-bundle-attestation-verification.json', 'target-manifest-attestation-verification.json',
  'immutable-release-policy.json'
];
if (expectedAuthNames.some(name => (authorisationAssets || []).filter(asset => asset.name === name).length !== 1)) {
  throw new Error('Prior authorisation release has missing or duplicate evidence assets.');
}
const authDownloaded = await downloadAsset(authAsset[0], 'prior-release-authorisation.json');
const verificationDownloaded = await downloadAsset(verificationAsset[0], 'prior-deployment-verification.json');
const authRecord = JSON.parse(authDownloaded.bytes.toString('utf8'));
const verificationRecord = JSON.parse(verificationDownloaded.bytes.toString('utf8'));
const expectedEvidenceNames = [
  'candidate-receipt.json', 'approval-evidence.json',
  'source-archive-attestation-verification.json', 'source-inventory-attestation-verification.json',
  'target-bundle-attestation-verification.json', 'target-manifest-attestation-verification.json',
  'immutable-release-policy.json'
];
if (!Array.isArray(authRecord.evidenceAssets) || authRecord.evidenceAssets.length !== expectedEvidenceNames.length ||
    expectedEvidenceNames.some(name => authRecord.evidenceAssets.filter(item => item.name === name).length !== 1)) {
  throw new Error('Prior authorisation record does not bind all seven immutable evidence assets.');
}
await mkdir('prior-authorisation-evidence', { recursive: false });
const priorEvidence = {};
for (const expected of authRecord.evidenceAssets) {
  const matches = authorisationAssets.filter(asset => asset.id === expected.id && asset.name === expected.name && asset.state === 'uploaded');
  if (matches.length !== 1 || matches[0].size !== expected.size) throw new Error('Prior authorisation evidence asset identity changed: ' + expected.name);
  const downloaded = await downloadAsset(matches[0], path.join('prior-authorisation-evidence', expected.name));
  if (downloaded.sha256 !== expected.sha256 || downloaded.size !== expected.size) throw new Error('Prior authorisation evidence digest mismatch: ' + expected.name);
  priorEvidence[expected.name] = downloaded;
}
const priorReceipt = JSON.parse(priorEvidence['candidate-receipt.json'].bytes.toString('utf8'));
const priorApproval = JSON.parse(priorEvidence['approval-evidence.json'].bytes.toString('utf8'));
const priorImmutablePolicy = JSON.parse(priorEvidence['immutable-release-policy.json'].bytes.toString('utf8'));
if (priorEvidence['candidate-receipt.json'].sha256 !== authRecord.approval?.candidateReceiptContentSha256 ||
    priorEvidence['approval-evidence.json'].sha256 !== authRecord.approvalEvidenceSha256 ||
    priorEvidence['source-archive-attestation-verification.json'].sha256 !== authRecord.source?.attestationVerification?.archive?.evidenceSha256 ||
    priorEvidence['source-inventory-attestation-verification.json'].sha256 !== authRecord.source?.attestationVerification?.inventory?.evidenceSha256 ||
    priorEvidence['target-bundle-attestation-verification.json'].sha256 !== authRecord.pagesRelease?.attestationVerification?.bundle?.evidenceSha256 ||
    priorEvidence['target-manifest-attestation-verification.json'].sha256 !== authRecord.pagesRelease?.attestationVerification?.manifest?.evidenceSha256 ||
    priorEvidence['immutable-release-policy.json'].sha256 !== authRecord.immutableReleasePolicySha256 ||
    JSON.stringify(priorImmutablePolicy) !== JSON.stringify(authRecord.immutableReleasePolicy) ||
    priorReceipt.pagesRelease?.id !== pagesReleaseId || priorReceipt.pagesRelease?.tag !== pagesRelease.tag_name ||
    priorReceipt.source?.commit !== authRecord.source?.commit ||
    priorReceipt.target?.runId !== authRecord.approval?.targetWorkflow?.runId ||
    priorReceipt.target?.runAttempt !== authRecord.approval?.targetWorkflow?.runAttempt ||
    priorReceipt.target?.workflowId !== authRecord.approval?.targetWorkflow?.workflowId ||
    priorReceipt.target?.workflowPath !== authRecord.approval?.targetWorkflow?.workflowPath ||
    priorReceipt.target?.workflowRef !== authRecord.approval?.targetWorkflow?.workflowRef ||
    priorReceipt.target?.workflowSha !== authRecord.approval?.targetWorkflow?.workflowSha ||
    priorReceipt.productionEnvironment?.id !== authRecord.environmentPolicy?.id ||
    priorReceipt.productionEnvironment?.name !== 'production' ||
    priorReceipt.productionEnvironment?.permittedOwnerUserId !== authRecord.approval?.ownerUserId ||
    priorReceipt.productionEnvironment?.reviewerConfigurationVerified !== true ||
    priorReceipt.productionEnvironment?.mainOnlyBranchPolicyVerified !== true ||
    priorApproval.productionEnvironment?.approvalState !== 'approved' ||
    priorApproval.productionEnvironment?.id !== authRecord.approval?.environmentId ||
    priorApproval.productionEnvironment?.name !== 'production' ||
    priorApproval.candidateReceipt?.artifactId !== authRecord.approval?.candidateReceiptArtifactId ||
    priorApproval.candidateReceipt?.contentSha256 !== authRecord.approval?.candidateReceiptContentSha256 ||
    priorApproval.candidateReceipt?.createdAt !== authRecord.approval?.candidateReceiptCreatedAt ||
    priorApproval.approvalAuditEvent?.documentId !== authRecord.approval?.auditEvent?.documentId ||
    priorApproval.approvalAuditEvent?.action !== authRecord.approval?.auditEvent?.action ||
    priorApproval.approvalAuditEvent?.repositoryId !== authRecord.approval?.auditEvent?.repositoryId ||
    priorApproval.approvalAuditEvent?.workflowRunId !== authRecord.approval?.auditEvent?.workflowRunId ||
    priorApproval.approvalAuditEvent?.actorId !== authRecord.approval?.auditEvent?.actorId ||
    priorApproval.approvalAuditEvent?.timestampEpochMs !== authRecord.approval?.auditEvent?.timestampEpochMs ||
    priorApproval.approvalAuditEvent?.timestampUtc !== authRecord.approval?.auditEvent?.timestampUtc ||
    priorApproval.verification?.result !== 'verified' ||
    Number(priorApproval.approvalAuditEvent?.timestampEpochMs) <= Date.parse(priorApproval.candidateReceipt?.createdAt || '') ||
    Number(priorApproval.approvalAuditEvent?.timestampEpochMs) >= Date.parse(priorApproval.verification?.auditMatchWindowEnd || '') ||
    priorApproval.productionEnvironment?.reviewer?.id !== authRecord.approval?.ownerUserId) {
  throw new Error('Prior candidate receipt, approval evidence or immutable policy differs from the authorisation record.');
}
const productionWorkflow = await get('/repos/air-office/office/actions/workflows/production-pages.yml');
const bundleBuildRun = await get('/repos/air-office/office/actions/runs/' + authRecord.targetBuild.runId);
const publicationRun = await get('/repos/air-office/office/actions/runs/' + authRecord.approval.targetWorkflow.runId);
if (bundleBuildRun.id !== authRecord.targetBuild.runId ||
    Number(bundleBuildRun.repository?.id || bundleBuildRun.repository_id) !== 1511103258 ||
    bundleBuildRun.workflow_id !== productionWorkflow.id ||
    bundleBuildRun.path !== '.github/workflows/production-pages.yml' ||
    bundleBuildRun.head_branch !== 'main' || bundleBuildRun.head_sha !== authRecord.targetBuild.workflowSha ||
    bundleBuildRun.run_attempt !== authRecord.targetBuild.runAttempt ||
    bundleBuildRun.event !== 'workflow_dispatch' || bundleBuildRun.status !== 'completed' ||
    bundleBuildRun.conclusion !== 'success') {
  throw new Error('Original bundle build run is not the exact successful trusted production workflow run.');
}
if (authRecord.approval.auditEvent?.action !== 'workflows.approve_workflow_job' ||
    authRecord.approval.auditEvent?.repositoryId !== 1511103258 ||
    authRecord.approval.auditEvent?.workflowRunId !== authRecord.approval.targetWorkflow.runId ||
    authRecord.approval.auditEvent?.actorId !== authRecord.approval.ownerUserId ||
    authRecord.approval.auditEvent?.timestampEpochMs <= Date.parse(authRecord.approval.candidateReceiptCreatedAt || '') ||
    publicationRun.id !== authRecord.approval.targetWorkflow.runId ||
    Number(publicationRun.repository?.id || publicationRun.repository_id) !== 1511103258 ||
    publicationRun.workflow_id !== authRecord.approval.targetWorkflow.workflowId ||
    publicationRun.path !== authRecord.approval.targetWorkflow.workflowPath ||
    authRecord.approval.targetWorkflow.workflowRef !== 'air-office/office/' + publicationRun.path + '@refs/heads/main' ||
    verificationRecord.targetWorkflow?.workflowRef !== authRecord.approval.targetWorkflow.workflowRef ||
    publicationRun.head_branch !== 'main' || publicationRun.head_sha !== authRecord.approval.targetWorkflow.workflowSha ||
    publicationRun.run_attempt !== authRecord.approval.targetWorkflow.runAttempt ||
    publicationRun.event !== 'workflow_dispatch' || publicationRun.status !== 'completed' ||
    publicationRun.conclusion !== 'success' ||
    verificationRecord.targetWorkflow?.runId !== publicationRun.id ||
    verificationRecord.targetWorkflow?.runAttempt !== publicationRun.run_attempt ||
    verificationRecord.targetWorkflow?.workflowId !== publicationRun.workflow_id ||
    verificationRecord.targetWorkflow?.workflowPath !== publicationRun.path ||
    verificationRecord.targetWorkflow?.workflowSha !== publicationRun.head_sha ||
    verificationRecord.targetWorkflow?.event !== 'workflow_dispatch' ||
    verificationRecord.targetWorkflow?.headBranch !== 'main' ||
    verificationRecord.targetWorkflow?.headSha !== publicationRun.head_sha) {
  throw new Error('Original publication and verification records do not match the exact successful target workflow run.');
}
if (authRecord.recordReleaseId !== authorisationReleaseId || authRecord.recordTag !== authorisationRelease.tag ||
    authRecord.pagesRelease?.releaseId !== pagesReleaseId || authRecord.pagesRelease?.tag !== pagesRelease.tag ||
    authRecord.pagesRelease?.immutableReleaseEvidence?.id !== pagesReleaseId ||
    authRecord.pagesRelease?.immutableReleaseEvidence?.tag !== pagesRelease.tag ||
    authRecord.pagesRelease?.immutableReleaseEvidence?.immutable !== true ||
    authRecord.pagesRelease?.immutable !== true || authRecord.approval?.decision !== 'approved' ||
    authRecord.approval?.approvalsApi?.state !== 'approved' || authRecord.approval?.approvalsApi?.reviewerId !== authRecord.approval?.ownerUserId ||
    !authRecord.approval?.ownerUserId || !authRecord.approval?.auditEvent?.documentId ||
    !authRecord.approval?.auditEvent?.timestampUtc || !authRecord.approval?.candidateReceiptArtifactId ||
    authRecord.environmentPolicy?.name !== 'production' ||
    authRecord.environmentPolicy?.id !== authRecord.approval?.environmentId ||
    authRecord.environmentPolicy?.ownerReviewerId !== authRecord.approval?.ownerUserId ||
    authRecord.environmentPolicy?.reviewerType !== 'User' ||
    authRecord.environmentPolicy?.preventSelfReview !== false ||
    authRecord.environmentPolicy?.deploymentBranchPolicy?.protectedBranches !== false ||
    authRecord.environmentPolicy?.deploymentBranchPolicy?.customBranchPolicies !== true ||
    authRecord.environmentPolicy?.deploymentBranchPolicy?.branches?.length !== 1 ||
    authRecord.environmentPolicy.deploymentBranchPolicy.branches[0].name !== 'main') {
  throw new Error('Prior release-authorisation record does not authorise this exact immutable Pages bundle.');
}
if (verificationRecord.recordReleaseId !== verificationReleaseId || verificationRecord.recordTag !== verificationRelease.tag ||
    verificationRecord.verification?.result !== 'success' || verificationRecord.verification?.success !== true ||
    verificationRecord.pagesBundle?.releaseId !== pagesReleaseId ||
    verificationRecord.pagesBundle?.tag !== pagesRelease.tag_name ||
    verificationRecord.pagesBundle?.sourceCommit !== authRecord.source?.commit ||
    verificationRecord.authorisationRecord?.releaseId !== authorisationReleaseId ||
    verificationRecord.authorisationRecord?.tag !== authorisationRelease.tag_name ||
    verificationRecord.authorisationRecord?.assetId !== authAsset[0].id ||
    verificationRecord.authorisationRecord?.assetSha256 !== authDownloaded.sha256 ||
    !verificationRecord.publication?.deployment?.id ||
    verificationRecord.publication?.deployment?.status !== 'success') {
  throw new Error('Prior deployment verification record is not a successful verification of this exact authorisation and Pages bundle.');
}
const evidenceAssets = authRecord.pagesRelease.immutableReleaseEvidence?.assets;
if (!Array.isArray(evidenceAssets) || evidenceAssets.length !== 6) throw new Error('Authorisation record does not bind the complete six-asset Pages bundle.');
function assertBoundAsset(item, name) {
  const matches = evidenceAssets.filter(asset => asset.name === name);
  if (matches.length !== 1 || item?.assetId !== matches[0].id || item?.name !== name || item?.sha256 !== matches[0].sha256) {
    throw new Error('Authorisation record asset binding is inconsistent: ' + name);
  }
}
assertBoundAsset(authRecord.pagesRelease.bundle, 'pages-bundle.zip');
assertBoundAsset(authRecord.pagesRelease.manifest, 'build-manifest.json');
assertBoundAsset(authRecord.pagesRelease.bundleAttestation, 'bundle-attestation.json');
assertBoundAsset(authRecord.pagesRelease.manifestAttestation, 'manifest-attestation.json');
assertBoundAsset(authRecord.source.attestationVerification.archive.stageBVerificationAsset, 'source-archive-attestation-verification.json');
assertBoundAsset(authRecord.source.attestationVerification.inventory.stageBVerificationAsset, 'source-inventory-attestation-verification.json');
if (pagesRelease.id !== authRecord.pagesRelease.releaseId || pagesRelease.tag_name !== authRecord.pagesRelease.tag) {
  throw new Error('Pages release identity differs from prior authorisation evidence.');
}
if ((pagesAssets || []).length !== 6) throw new Error('Immutable Pages release does not contain exactly six expected assets.');
const releaseDir = 'release-assets';
await mkdir(releaseDir, { recursive: true });
const verifiedAssets = [];
for (const expected of evidenceAssets) {
  const matches = pagesAssets.filter(asset => asset.id === expected.id && asset.name === expected.name && asset.state === 'uploaded');
  if (matches.length !== 1) throw new Error('Pages release asset identity changed: ' + expected.name);
  const downloaded = await downloadAsset(matches[0], path.join(releaseDir, expected.name));
  if (downloaded.sha256 !== expected.sha256 || downloaded.size !== expected.size) throw new Error('Pages release asset differs from immutable authorisation evidence: ' + expected.name);
  verifiedAssets.push({id:downloaded.id,name:downloaded.name,size:downloaded.size,sha256:downloaded.sha256});
}
const manifest = JSON.parse(await readFile(path.join(releaseDir, 'build-manifest.json'), 'utf8'));
const manifestSha = createHash('sha256').update(await readFile(path.join(releaseDir, 'build-manifest.json'))).digest('hex');
const bundleSha = createHash('sha256').update(await readFile(path.join(releaseDir, 'pages-bundle.zip'))).digest('hex');
if (manifest.targetBuild?.repository !== 'air-office/office' || manifest.targetBuild?.repositoryId !== 1511103258 ||
    manifest.targetBuild?.workflowPath !== '.github/workflows/production-pages.yml' ||
    manifest.targetBuild?.workflowRef !== authRecord.targetBuild?.workflowRef ||
    manifest.targetBuild?.workflowSha !== authRecord.targetBuild?.workflowSha ||
    manifest.targetBuild?.runId !== authRecord.targetBuild?.runId ||
    manifest.targetBuild?.runAttempt !== authRecord.targetBuild?.runAttempt ||
    manifest.targetBuild?.event !== 'workflow_dispatch' ||
    !/^[a-f0-9]{40}$/.test(manifest.targetBuild?.workflowSha || '') ||
    manifest.source.repository !== 'air-ltd/office-suite' || manifest.source.repositoryId !== 1484536517 ||
    manifest.source.ref !== 'refs/heads/main' || manifest.source.event !== 'push' ||
    manifest.source.conclusion !== 'success' || manifest.source.workflowSha !== manifest.source.commit ||
    authRecord.source.repository !== manifest.source.repository ||
    authRecord.source.repositoryId !== manifest.source.repositoryId ||
    authRecord.source.ref !== manifest.source.ref ||
    authRecord.source.commit !== manifest.source.commit ||
    authRecord.source.workflowId !== manifest.source.workflowId ||
    authRecord.source.workflowPath !== manifest.source.workflowPath ||
    authRecord.source.workflowRef !== manifest.source.workflowRef ||
    authRecord.source.workflowSha !== manifest.source.workflowSha ||
    authRecord.source.runId !== manifest.source.runId ||
    authRecord.source.runAttempt !== manifest.source.runAttempt ||
    authRecord.source.conclusion !== manifest.source.conclusion ||
    authRecord.source.artifacts.archive.id !== manifest.sourceArtifacts.siteArchive.artifactId ||
    authRecord.source.artifacts.archive.name !== manifest.sourceArtifacts.siteArchive.artifactName ||
    authRecord.source.artifacts.archive.digest !== manifest.sourceArtifacts.siteArchive.artifactDigest ||
    authRecord.source.artifacts.inventory.id !== manifest.sourceArtifacts.companionInventory.artifactId ||
    authRecord.source.artifacts.inventory.name !== manifest.sourceArtifacts.companionInventory.artifactName ||
    authRecord.source.artifacts.inventory.digest !== manifest.sourceArtifacts.companionInventory.artifactDigest ||
    !String(manifest.source.workflowRef || '').endsWith('.github/workflows/ci.yml@refs/heads/main') ||
    manifest.inspection?.result !== 'passed' || manifest.inspection?.policy !== 'office-pages-zip-v1' ||
    manifest.inspection?.runtime !== 'CPython 3.12.12' ||
    manifestSha !== authRecord.pagesRelease.manifest.sha256 || bundleSha !== authRecord.pagesRelease.bundle.sha256 ||
    manifest.source.commit !== authRecord.source.commit ||
    verificationRecord.pagesBundle.manifestSha256 !== manifestSha ||
    verificationRecord.pagesBundle.bundleSha256 !== bundleSha) {
  throw new Error('Pages bundle, manifest or source commit differs from prior immutable audit records.');
}
const archiveEvidence = verifiedAssets.find(asset => asset.name === 'source-archive-attestation-verification.json');
const inventoryEvidence = verifiedAssets.find(asset => asset.name === 'source-inventory-attestation-verification.json');
if (authRecord.source.attestationVerification?.archive?.verified !== true ||
    authRecord.source.attestationVerification?.inventory?.verified !== true ||
    authRecord.source.attestationVerification.archive.evidenceSha256 !== archiveEvidence?.sha256 ||
    authRecord.source.attestationVerification.inventory.evidenceSha256 !== inventoryEvidence?.sha256 ||
    authRecord.source.attestationVerification.archive.subjectSha256 !== manifest.sourceArtifacts.siteArchive.archiveSha256 ||
    authRecord.source.attestationVerification.inventory.subjectSha256 !== manifest.sourceArtifacts.companionInventory.inventorySha256) {
  throw new Error('Retained source attestation evidence does not match the original immutable authorisation record.');
}
const expectedOrigin = 'https://air-office.github.io/office/';
const verificationUrls = verificationRecord.verification?.urls;
if (verificationRecord.publication?.origin !== expectedOrigin ||
    String(verificationRecord.publication?.pageUrl || '').replace(/\/$/, '') !== expectedOrigin.replace(/\/$/, '') ||
    !Array.isArray(verificationUrls) || verificationUrls.length !== manifest.files.length ||
    !Array.isArray(verificationRecord.verification?.failures) || verificationRecord.verification.failures.length !== 0 ||
    verificationRecord.targetWorkflow?.repository !== 'air-office/office' ||
    !/^\d+$/.test(String(verificationRecord.targetWorkflow?.runId || '')) ||
    !/^\d+$/.test(String(verificationRecord.targetWorkflow?.runAttempt || '')) ||
    !/^[a-f0-9]{40}$/.test(verificationRecord.targetWorkflow?.workflowSha || '') ||
    !String(verificationRecord.targetWorkflow?.workflowRef || '').match(/\.github\/workflows\/(production-pages|rollback-production)\.yml@refs\/heads\/main$/) ||
    verificationRecord.publication?.deployment?.environment !== 'github-pages' ||
    verificationRecord.publication?.deployment?.sha !== verificationRecord.targetWorkflow.workflowSha ||
    !['main', 'refs/heads/main'].includes(verificationRecord.publication?.deployment?.ref)) {
  throw new Error('Prior deployment verification does not prove a successful publication to the reserved production origin.');
}
for (const expected of manifest.files) {
  const url = expectedOrigin + expected.path;
  const matches = verificationUrls.filter(item => item.url === url);
  if (matches.length !== 1 || matches[0].status !== 200 || matches[0].size !== expected.size || matches[0].sha256 !== expected.sha256) {
    throw new Error('Prior deployment verification did not prove exact live bytes for ' + expected.path);
  }
}
const byName = name => {
  const item = verifiedAssets.find(asset => asset.name === name);
  if (!item) throw new Error('Required immutable Pages asset missing: ' + name);
  return { assetId: item.id, name: item.name, sha256: item.sha256 };
};
const releaseVerification = {
  release: { id: pagesRelease.id, tag: pagesRelease.tag_name, draft: false, targetCommitish: pagesRelease.target_commitish },
  source: { runId: manifest.source.runId, runAttempt: manifest.source.runAttempt, commit: manifest.source.commit },
  assets: {
    bundle: { ...byName('pages-bundle.zip'), path: path.join(releaseDir, 'pages-bundle.zip') },
    manifest: { ...byName('build-manifest.json'), path: path.join(releaseDir, 'build-manifest.json') },
    bundleAttestation: { ...byName('bundle-attestation.json'), path: path.join(releaseDir, 'bundle-attestation.json') },
    manifestAttestation: { ...byName('manifest-attestation.json'), path: path.join(releaseDir, 'manifest-attestation.json') },
    sourceArchiveAttestation: { ...byName('source-archive-attestation-verification.json'), path: path.join(releaseDir, 'source-archive-attestation-verification.json') },
    sourceInventoryAttestation: { ...byName('source-inventory-attestation-verification.json'), path: path.join(releaseDir, 'source-inventory-attestation-verification.json') }
  }
};
await writeFile('release-verification.json', JSON.stringify(releaseVerification, null, 2) + '\n');
const published = { id: pagesRelease.id, tag: pagesRelease.tag_name, immutable: true, targetCommitish: pagesRelease.target_commitish, verifiedAt: new Date().toISOString(), assets: verifiedAssets };
await writeFile('published-pages-release.json', JSON.stringify(published, null, 2) + '\n');
const target = {
  operation: 'rollback',
  reason,
  pagesRelease: { id: pagesRelease.id, tag: pagesRelease.tag_name, immutable: true, manifestSha256: manifestSha, bundleSha256: bundleSha, sourceCommit: manifest.source.commit },
  priorAuthorisation: { releaseId: authorisationRelease.id, tag: authorisationRelease.tag_name, assetId: authAsset[0].id, assetSha256: authDownloaded.sha256 },
  priorDeploymentVerification: { releaseId: verificationRelease.id, tag: verificationRelease.tag_name, assetId: verificationAsset[0].id, assetSha256: verificationDownloaded.sha256 },
  source: manifest.source,
  verifiedAt: new Date().toISOString()
};
await writeFile('rollback-target.json', JSON.stringify(target, null, 2) + '\n');
await appendFile(process.env.GITHUB_OUTPUT,
  'pages_release_id=' + pagesRelease.id + '\n' +
  'pages_release_tag=' + pagesRelease.tag_name + '\n' +
  'manifest_sha256=' + manifestSha + '\n' +
  'bundle_sha256=' + bundleSha + '\n' +
  'source_commit_sha=' + manifest.source.commit + '\n' +
  'target_workflow_sha=' + manifest.targetBuild.workflowSha + '\n');
process.stdout.write('Verified known-good immutable Pages bundle and both linked audit records for rollback.\n');
