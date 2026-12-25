import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';

const token = process.env.GITHUB_TOKEN;
const baseUrl = 'https://air-office.github.io/office/';
const manifest = JSON.parse(await readFile('release-assets/build-manifest.json', 'utf8'));
const receipt = JSON.parse(await readFile('candidate-receipt.json', 'utf8'));
const authorisation = JSON.parse(await readFile('authorisation-release.json', 'utf8'));
const failures = [];
const checked = [];
let deployment = null;
let latestStatus = null;
let jobStartedAt = null;

async function apiGet(path) {
  const response = await fetch('https://api.github.com' + path, { headers: {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2026-03-10'
  }});
  const body = await response.text();
  if (!response.ok) throw new Error('GitHub deployment API failed (' + response.status + '): ' + body.slice(0, 900));
  return JSON.parse(body);
}
async function fetchFile(url, expected) {
  let last = 'not attempted';
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      const response = await fetch(url + (url.includes('?') ? '&' : '?') + '__verify=' + process.env.GITHUB_RUN_ID + '-' + process.env.GITHUB_RUN_ATTEMPT + '-' + attempt, {
        headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' },
        redirect: 'follow'
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const bytes = Buffer.from(await response.arrayBuffer());
      const sha = createHash('sha256').update(bytes).digest('hex');
      if (bytes.length !== expected.size || sha !== expected.sha256) {
        throw new Error('size/hash mismatch: expected ' + expected.size + '/' + expected.sha256 + ', observed ' + bytes.length + '/' + sha);
      }
      return { url, status: response.status, size: bytes.length, sha256: sha, attempts: attempt };
    } catch (error) {
      last = String(error);
      if (attempt < 8) await new Promise(resolve => setTimeout(resolve, Math.min(2000 * attempt, 10000)));
    }
  }
  throw new Error(last);
}

try {
  if (!token) throw new Error('GITHUB_TOKEN is unavailable.');
  if (receipt.pagesRelease?.id !== Number(process.env.PAGES_RELEASE_ID) || receipt.pagesRelease?.tag !== process.env.PAGES_RELEASE_TAG ||
      receipt.source?.commit !== manifest.source.commit || receipt.pagesRelease?.manifest?.sha256 !== process.env.MANIFEST_SHA256 ||
      receipt.pagesRelease?.bundle?.sha256 !== process.env.BUNDLE_SHA256 || authorisation.immutable !== true) {
    failures.push('Deployment receipt, authorisation or approved Pages bundle identity does not match the deployment inputs.');
  }
  if (process.env.DEPLOY_ACTION_OUTCOME !== 'success') failures.push('GitHub Pages deployment action outcome was ' + process.env.DEPLOY_ACTION_OUTCOME + '.');
  const jobs = await apiGet('/repos/air-office/office/actions/runs/' + process.env.GITHUB_RUN_ID + '/jobs?filter=latest&per_page=100');
  const publishJobs = (jobs.jobs || []).filter(job => job.name === (process.env.PUBLISH_JOB_NAME || 'Publish approved Pages bundle'));
  if (publishJobs.length !== 1 || !publishJobs[0].started_at) throw new Error('Cannot identify exact publication job start time.');
  jobStartedAt = publishJobs[0].started_at;
  const jobStartMs = Date.parse(jobStartedAt);

  const deployments = await apiGet('/repos/air-office/office/deployments?environment=github-pages&per_page=100');
  const matches = (deployments || []).filter(item =>
    item.environment === 'github-pages' &&
    item.sha === process.env.GITHUB_WORKFLOW_SHA &&
    (item.ref === 'main' || item.ref === 'refs/heads/main') &&
    Date.parse(item.created_at) >= jobStartMs
  );
  if (matches.length !== 1) {
    failures.push('Expected exactly one Pages deployment for this workflow run; found ' + matches.length + '.');
  } else {
    deployment = matches[0];
    const statuses = await apiGet('/repos/air-office/office/deployments/' + deployment.id + '/statuses?per_page=100');
    latestStatus = (statuses || []).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0] || null;
    if (!latestStatus || latestStatus.state !== 'success') failures.push('Latest GitHub Pages deployment status is not successful.');
  }

  const pageUrl = process.env.DEPLOY_PAGE_URL || '';
  if (pageUrl.replace(/\/$/, '') !== baseUrl.replace(/\/$/, '')) failures.push('Deploy action page URL does not match the reserved production origin.');

  for (const item of manifest.files) {
    const url = baseUrl + item.path;
    try {
      checked.push(await fetchFile(url, item));
    } catch (error) {
      failures.push(item.path + ': ' + String(error));
      checked.push({ url, status: 'failed', expectedSize: item.size, expectedSha256: item.sha256, error: String(error), attempts: 8 });
    }
  }
  const buildInfo = checked.find(item => item.url === baseUrl + 'build-info.json');
  if (buildInfo && buildInfo.sha256 !== manifest.files.find(item => item.path === 'build-info.json')?.sha256) {
    failures.push('Live build-info.json does not match the approved manifest.');
  }
} catch (error) {
  failures.push(String(error));
}

const record = {
  schema: 1,
  operation: receipt.operation || 'release',
  rollback: receipt.rollback || null,
  recordId: 'office-pages-deployment-verification-' + process.env.GITHUB_RUN_ID + '-' + process.env.GITHUB_RUN_ATTEMPT,
  createdAt: new Date().toISOString(),
  authorisationRecord: {
    releaseId: authorisation.releaseId,
    tag: authorisation.tag,
    assetId: authorisation.assetId,
    assetSha256: authorisation.assetSha256
  },
  pagesBundle: {
    releaseId: Number(process.env.PAGES_RELEASE_ID),
    tag: process.env.PAGES_RELEASE_TAG,
    manifestSha256: process.env.MANIFEST_SHA256,
    bundleSha256: process.env.BUNDLE_SHA256,
    sourceCommit: manifest.source.commit
  },
  targetWorkflow: {
    repository: 'air-office/office',
    workflowRef: process.env.GITHUB_WORKFLOW_REF,
    workflowSha: process.env.GITHUB_WORKFLOW_SHA,
    runId: Number(process.env.GITHUB_RUN_ID),
    runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    publicationJobStartedAt: jobStartedAt
  },
  publication: {
    actionOutcome: process.env.DEPLOY_ACTION_OUTCOME || 'unknown',
    pageUrl: process.env.DEPLOY_PAGE_URL || null,
    origin: baseUrl,
    deployment: deployment ? {
      id: deployment.id,
      environment: deployment.environment,
      ref: deployment.ref,
      sha: deployment.sha,
      createdAt: deployment.created_at,
      statusId: latestStatus?.id || null,
      status: latestStatus?.state || 'not-available',
      statusCreatedAt: latestStatus?.created_at || null,
      publicationTimestamp: latestStatus?.created_at || deployment?.created_at || null,
      environmentUrl: latestStatus?.environment_url || null
    } : null
  },
  verification: {
    verifiedAt: new Date().toISOString(),
    urls: checked,
    success: failures.length === 0,
    result: failures.length === 0 ? 'success' : 'failure',
    failures,
    incidentReference: null,
    remediationDisposition: failures.length === 0 ? 'not-required' : 'owner-review-required'
  }
};
await writeFile('deployment-verification.json', JSON.stringify(record, null, 2) + '\n', { flag: 'w', mode: 0o600 });
await appendFile(process.env.GITHUB_OUTPUT, 'deployment_result=' + (failures.length === 0 ? 'success' : 'failure') + '\n');
await appendFile(process.env.GITHUB_STEP_SUMMARY,
  '# Production deployment verification\n\n' +
  '- Result: **' + record.verification.result + '**\n' +
  '- Production origin: ' + baseUrl + '\n' +
  '- Pages deployment ID: ' + (deployment?.id || 'not identified') + '\n' +
  '- Authorisation record: ' + authorisation.releaseId + ' (' + authorisation.tag + ')\n' +
  (failures.length ? '\n## Failures\n\n' + failures.map(item => '- ' + item).join('\n') + '\n' : '\nAll manifest-listed files match the approved bytes.\n')
);
process.stdout.write('Deployment verification record prepared with result ' + record.verification.result + '.\n');
