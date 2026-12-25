const token = process.env.AUDIT_TOKEN;
if (!token) throw new Error('Organisation audit/immutable-release token is missing.');
async function get(path) {
  const response = await fetch('https://api.github.com' + path, { headers: {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2026-03-10'
  }});
  const body = await response.text();
  if (!response.ok) throw new Error('Immutable-release policy API failed (' + response.status + '): ' + body.slice(0, 1000));
  return JSON.parse(body);
}
const policy = await get('/orgs/air-office/settings/immutable-releases');
let enforced = policy.enforced_repositories === 'all';
if (policy.enforced_repositories === 'selected') {
  const selected = await get('/orgs/air-office/settings/immutable-releases/repositories?per_page=100');
  enforced = (selected.repositories || []).some(repository => Number(repository.id) === 1511103258);
}
if (!enforced) throw new Error('GitHub immutable releases are not enforced for air-office/office; refusing production publication.');
await (await import('node:fs/promises')).writeFile(process.env.IMMUTABLE_POLICY_PATH || 'immutable-release-policy.json', JSON.stringify({
  organisation: 'air-office',
  organisationId: 373437562,
  targetRepository: 'air-office/office',
  targetRepositoryId: 1511103258,
  enforcedRepositories: policy.enforced_repositories,
  targetRepositoryEnforced: true,
  verifiedAt: new Date().toISOString()
}, null, 2) + '\n');
process.stdout.write('Verified GitHub immutable-release enforcement for air-office/office.\n');
