import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const api = 'https://api.github.com';
const repo = 'air-office/office';
const ownerId = 81801445;
const repoId = 1511103258;
const token = process.env.GITHUB_TOKEN;
const auditToken = process.env.AUDIT_TOKEN;
const runId = Number(process.env.GITHUB_RUN_ID);
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
const receiptPath = process.env.RECEIPT_PATH || 'candidate-receipt.json';
const expectedWorkflowPath = process.env.EXPECTED_WORKFLOW_PATH || '.github/workflows/production-pages.yml';
const prepareJobName = process.env.PREPARE_JOB_NAME || 'Prepare and stage candidate';
const summaryJobName = process.env.SUMMARY_JOB_NAME || 'Create candidate approval summary';
const publishJobName = process.env.PUBLISH_JOB_NAME || 'Publish approved Pages bundle';
const receiptBytes = await readFile(receiptPath);
const receipt = JSON.parse(receiptBytes.toString('utf8'));
const receiptSha = createHash('sha256').update(receiptBytes).digest('hex');
const expectedReceiptSha = process.env.RECEIPT_SHA256;
const receiptArtifactId = Number(process.env.RECEIPT_ARTIFACT_ID);
const receiptArtifactDigest = process.env.RECEIPT_ARTIFACT_DIGEST;
if (!token || !auditToken || !Number.isSafeInteger(runId) || !Number.isSafeInteger(attempt) ||
    !/^[a-f0-9]{64}$/.test(expectedReceiptSha || '') || receiptSha !== expectedReceiptSha ||
    !Number.isSafeInteger(receiptArtifactId) || !/^sha256:[a-f0-9]{64}$/.test(receiptArtifactDigest || '')) {
  throw new Error('Approval verification inputs or candidate receipt digest are invalid.');
}
if (receipt.schema !== 1 || receipt.target.repositoryId !== repoId || receipt.target.runId !== runId ||
    receipt.target.runAttempt !== attempt || receipt.target.workflowPath !== expectedWorkflowPath ||
    receipt.target.workflowSha !== process.env.GITHUB_WORKFLOW_SHA || receipt.productionEnvironment.name !== 'production' ||
    receipt.productionEnvironment.permittedOwnerUserId !== ownerId) {
  throw new Error('Candidate receipt is not bound to this exact target workflow run and production environment.');
}
const receiptTime = Date.parse(receipt.createdAt);
if (!Number.isFinite(receiptTime)) throw new Error('Candidate receipt creation timestamp is invalid.');

async function get(path, auth = token) {
  const response = await fetch(api + path, { headers: {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + auth,
    'X-GitHub-Api-Version': '2026-03-10'
  }});
  const body = await response.text();
  if (!response.ok) throw new Error('GitHub approval verification API failed (' + response.status + '): ' + body.slice(0, 1200));
  return JSON.parse(body);
}

const receiptArtifact = await get('/repos/' + repo + '/actions/artifacts/' + receiptArtifactId);
const artifactCreatedAt = Date.parse(receiptArtifact.created_at);
if (receiptArtifact.name !== 'candidate-receipt-' + runId + '-' + attempt ||
    receiptArtifact.digest !== receiptArtifactDigest || receiptArtifact.expired ||
    !Number.isSafeInteger(receiptArtifact.size_in_bytes) || receiptArtifact.size_in_bytes < 1 || receiptArtifact.size_in_bytes > 1024 * 1024 ||
    Date.parse(receiptArtifact.expires_at || '') <= Date.now() ||
    Number(receiptArtifact.workflow_run?.id) !== runId ||
    Number(receiptArtifact.workflow_run?.repository_id) !== repoId ||
    receiptArtifact.workflow_run?.head_sha !== process.env.GITHUB_WORKFLOW_SHA || receiptArtifact.workflow_run?.head_branch !== 'main' ||
    !Number.isFinite(artifactCreatedAt) ||
    artifactCreatedAt !== Date.parse(process.env.RECEIPT_ARTIFACT_CREATED_AT || '')) {
  throw new Error('Candidate receipt artifact metadata or authoritative creation timestamp changed.');
}

const run = await get('/repos/' + repo + '/actions/runs/' + runId);
if (Number(run.repository?.id || run.repository_id) !== repoId || run.path !== receipt.target.workflowPath ||
    run.workflow_id !== receipt.target.workflowId || run.event !== 'workflow_dispatch' ||
    run.head_branch !== 'main' || run.head_sha !== receipt.target.workflowSha ||
    run.run_attempt !== attempt || run.status !== 'in_progress') {
  throw new Error('Target workflow run metadata differs from the candidate receipt or trusted-main policy.');
}

const env = await get('/repos/' + repo + '/environments/production');
if (Number(env.id) !== receipt.productionEnvironment.id || env.name !== 'production') {
  throw new Error('Production environment identity changed after candidate approval summary.');
}
const approvals = await get('/repos/' + repo + '/actions/runs/' + runId + '/approvals');
if (!Array.isArray(approvals)) throw new Error('Workflow approval-history API returned an unexpected schema.');
const matchingApprovals = approvals.filter(item =>
  item.state === 'approved' &&
  Number(item.user?.id) === ownerId &&
  Array.isArray(item.environments) &&
  item.environments.some(environment => Number(environment.id) === receipt.productionEnvironment.id && environment.name === 'production')
);
if (matchingApprovals.length !== 1) {
  throw new Error('Expected exactly one approved production-environment decision by the permitted owner; found ' + matchingApprovals.length + '.');
}
const approved = matchingApprovals[0];

const jobsData = await get('/repos/' + repo + '/actions/runs/' + runId + '/jobs?filter=latest&per_page=100');
const jobs = jobsData.jobs || [];
function exactlyOneJob(name) {
  const matches = jobs.filter(job => job.name === name);
  if (matches.length !== 1) throw new Error('Expected exactly one current-attempt job named ' + name + '.');
  return matches[0];
}
const prepareJob = exactlyOneJob(prepareJobName);
const summaryJob = exactlyOneJob(summaryJobName);
const publishJob = exactlyOneJob(publishJobName);
if (prepareJob.conclusion !== 'success' || !prepareJob.completed_at ||
    summaryJob.conclusion !== 'success' || !summaryJob.completed_at || !publishJob.started_at) {
  throw new Error('Stage B, candidate-summary or gated publication job lifecycle is incomplete.');
}
const prepareComplete = Date.parse(prepareJob.completed_at);
const summaryComplete = Date.parse(summaryJob.completed_at);
const publishStarted = Date.parse(publishJob.started_at);
if (!(prepareComplete < artifactCreatedAt && artifactCreatedAt < summaryComplete && summaryComplete <= publishStarted)) {
  throw new Error('Candidate receipt artifact is not temporally bound after Stage B and before the gated publication job.');
}

const startDate = new Date(artifactCreatedAt).toISOString().slice(0, 10);
const endDate = new Date(publishStarted).toISOString().slice(0, 10);
const phrase = 'action:workflows.approve_workflow_job repo:air-office/office created:' + startDate + '..' + endDate;
let nextUrl = api + '/orgs/air-office/audit-log?' + new URLSearchParams({ phrase, include: 'web', per_page: '100' });
const events = [];
let pages = 0;
while (nextUrl) {
  if (++pages > 100) throw new Error('Audit log pagination exceeded the fail-closed page limit.');
  const response = await fetch(nextUrl, { headers: {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + auditToken,
    'X-GitHub-Api-Version': '2026-03-10'
  }});
  const body = await response.text();
  if (!response.ok) throw new Error('Organisation audit-log request failed (' + response.status + '): ' + body.slice(0, 1200));
  const page = JSON.parse(body);
  if (!Array.isArray(page)) throw new Error('Organisation audit-log returned an unexpected schema.');
  events.push(...page);
  const link = response.headers.get('link') || '';
  const match = link.match(/<([^>]+)>;\s*rel="next"/);
  nextUrl = match ? match[1] : null;
}
const matches = events.filter(event =>
  event.action === 'workflows.approve_workflow_job' &&
  Number(event.repo_id) === repoId &&
    Number(event.workflow_run_id) === runId &&
  Number(event.actor_id) === ownerId &&
  Number(event['@timestamp']) > artifactCreatedAt &&
  Number(event['@timestamp']) < publishStarted &&
  typeof event._document_id === 'string' && event._document_id.length > 0
);
if (matches.length !== 1) {
  throw new Error('Expected exactly one audit approval event matching this receipt/run/owner/time window; found ' + matches.length + '.');
}
const event = matches[0];
const approvalTime = Number(event['@timestamp']);
if (Number(approved.user.id) !== Number(event.actor_id)) throw new Error('Approval API reviewer and audit event actor differ.');

const evidence = {
  schema: 1,
  verifiedAt: new Date().toISOString(),
  candidateReceipt: {
    artifactId: receiptArtifactId,
    artifactDigest: receiptArtifactDigest,
    contentSha256: receiptSha,
    createdAt: receipt.createdAt,
    candidateId: receipt.candidateId
  },
  targetWorkflow: {
    repository: repo,
    repositoryId: repoId,
    workflowId: run.workflow_id,
    workflowPath: run.path,
    workflowRef: receipt.target.workflowRef,
    workflowSha: run.head_sha,
    runId,
    runAttempt: attempt,
    event: run.event,
    ref: 'refs/heads/main'
  },
  productionEnvironment: {
    id: receipt.productionEnvironment.id,
    name: 'production',
    approvalState: approved.state,
    reviewer: { id: approved.user.id, login: approved.user.login }
  },
  approvalAuditEvent: {
    documentId: event._document_id,
    action: event.action,
    actorId: Number(event.actor_id),
    repositoryId: Number(event.repo_id),
    organisationId: event.org_id ? Number(event.org_id) : null,
    workflowRunId: Number(event.workflow_run_id),
    timestampEpochMs: approvalTime,
    timestampUtc: new Date(approvalTime).toISOString()
  },
  verification: {
    approvalHistoryEndpoint: '/repos/air-office/office/actions/runs/' + runId + '/approvals',
    auditLogEndpoint: '/orgs/air-office/audit-log',
    auditLogPagesRead: pages,
    auditMatchWindowStart: new Date(artifactCreatedAt).toISOString(),
    auditMatchWindowEnd: publishJob.started_at,
    result: 'verified'
  }
};
await writeFile(process.env.APPROVAL_EVIDENCE_PATH || 'approval-evidence.json', JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
process.stdout.write('Verified exact production approval against the workflow-run approvals API and unique organisation audit event.\n');
