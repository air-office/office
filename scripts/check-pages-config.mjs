const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error('GITHUB_TOKEN is missing.');
const response = await fetch('https://api.github.com/repos/air-office/office/pages', {
  headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2026-03-10' }
});
const body = await response.text();
if (!response.ok) throw new Error('GitHub Pages configuration is unavailable (' + response.status + '): ' + body.slice(0, 1000));
const pages = JSON.parse(body);
if (pages.build_type !== 'workflow' || pages.html_url !== 'https://air-office.github.io/office/' || (pages.cname && pages.cname !== '')) {
  throw new Error('GitHub Pages must use Actions workflow deployment at the reserved https://air-office.github.io/office/ origin.');
}
await (await import('node:fs/promises')).writeFile('pages-configuration.json', JSON.stringify({
  repository: 'air-office/office',
  repositoryId: 1511103258,
  buildType: pages.build_type,
  htmlUrl: pages.html_url,
  cname: pages.cname || null,
  verifiedAt: new Date().toISOString()
}, null, 2) + '\n');
process.stdout.write('Verified GitHub Pages Actions deployment and reserved production origin.\n');
