const api = 'https://api.github.com';
const token = process.env.GITHUB_TOKEN;
const name = process.env.ENVIRONMENT_NAME;
const expectedOwner = Number(process.env.PRODUCTION_OWNER_GITHUB_ID || '81801445');
if (!token || !name || !Number.isSafeInteger(expectedOwner)) throw new Error('Environment verification inputs are incomplete.');
async function get(path) {
  const response = await fetch(api + path, { headers: {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2026-03-10'
  }});
  const body = await response.text();
  if (!response.ok) throw new Error('Environment API request failed (' + response.status + '): ' + body.slice(0, 1000));
  return JSON.parse(body);
}
const root = '/repos/air-office/office/environments/' + encodeURIComponent(name);
const env = await get(root);
if (env.name !== name || !Number.isSafeInteger(env.id)) throw new Error('Expected environment does not exist or has an invalid identity.');
const rules = (env.protection_rules || []).filter(rule => rule.type === 'required_reviewers');
if (rules.length !== 1) throw new Error(name + ' must have exactly one required-reviewers protection rule.');
const rule = rules[0];
const reviewers = rule.reviewers || [];
if (reviewers.length !== 1 || reviewers[0].type !== 'User' || Number(reviewers[0].reviewer?.id) !== expectedOwner) {
  throw new Error(name + ' must list only the designated owner as its required reviewer.');
}
if (rule.prevent_self_review !== false) throw new Error(name + ' must allow the sole owner to approve their own initiated workflow.');
const policy = env.deployment_branch_policy;
if (!policy || policy.protected_branches !== false || policy.custom_branch_policies !== true) {
  throw new Error(name + ' must use an explicit custom deployment branch policy, not all protected branches.');
}
const policies = await get(root + '/deployment-branch-policies?per_page=100');
const branches = policies.branch_policies || [];
if (branches.length !== 1 || branches[0].type !== 'branch' || branches[0].name !== 'main') {
  throw new Error(name + ' must allow exactly the main branch and no other branch or tag.');
}
const result = {
  id: env.id,
  name: env.name,
  ownerReviewerId: expectedOwner,
  reviewerType: reviewers[0].type,
  preventSelfReview: rule.prevent_self_review,
  deploymentBranchPolicy: { protected_branches: policy.protected_branches, custom_branch_policies: policy.custom_branch_policies, branches }
};
await (await import('node:fs/promises')).writeFile(process.env.ENVIRONMENT_METADATA_PATH || 'environment-metadata.json', JSON.stringify(result, null, 2) + '\n');
await (await import('node:fs/promises')).appendFile(process.env.GITHUB_OUTPUT, 'environment_id=' + env.id + '\n');
process.stdout.write('Verified ' + name + ' environment: owner reviewer only, self-review permitted, main-only branch policy.\n');
