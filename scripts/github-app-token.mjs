import { createSign } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';

const api = process.env.GITHUB_API_URL || 'https://api.github.com';
const appId = process.env.GITHUB_APP_ID;
const privateKeyB64 = process.env.GITHUB_APP_PRIVATE_KEY_B64;
const owner = process.env.APP_TOKEN_OWNER;
const repository = process.env.APP_TOKEN_REPOSITORY || '';
const permissions = JSON.parse(process.env.APP_TOKEN_PERMISSIONS || '{}');
const outputName = process.env.APP_TOKEN_OUTPUT || 'installation_token';

if (!appId || !privateKeyB64 || !owner) throw new Error('GitHub App token inputs are incomplete.');
const privateKey = Buffer.from(privateKeyB64, 'base64').toString('utf8');
if (!privateKey.includes('BEGIN PRIVATE KEY') && !privateKey.includes('BEGIN RSA PRIVATE KEY')) {
  throw new Error('BWS GitHub App key is not a base64-encoded PEM private key.');
}
const now = Math.floor(Date.now() / 1000);
const b64url = value => Buffer.from(value).toString('base64url');
const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
const unsigned = header + '.' + payload;
const signer = createSign('RSA-SHA256');
signer.update(unsigned);
signer.end();
const jwt = unsigned + '.' + signer.sign(privateKey, 'base64url');

async function apiRequest(path, options = {}) {
  const response = await fetch(api + path, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + jwt,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const body = await response.text();
  if (!response.ok) throw new Error('GitHub App API request failed (' + response.status + '): ' + body.slice(0, 1200));
  return body ? JSON.parse(body) : {};
}

let installation;
if (repository) {
  installation = await apiRequest('/repos/' + owner + '/' + repository + '/installation');
} else {
  installation = await apiRequest('/orgs/' + owner + '/installation');
}
if (!installation.id) throw new Error('GitHub App installation was not found for ' + owner + '.');

const request = { permissions };
if (repository) request.repository_ids = [Number(process.env.APP_TOKEN_REPOSITORY_ID)];
const tokenData = await apiRequest('/app/installations/' + installation.id + '/access_tokens', {
  method: 'POST',
  body: JSON.stringify(request)
});
if (!tokenData.token || !tokenData.expires_at) throw new Error('GitHub did not issue a usable installation token.');
const output = process.env.GITHUB_OUTPUT;
const token = tokenData.token;
process.stdout.write('::add-mask::' + token + '\n');
await appendFile(output, outputName + '=' + token + '\n');
await appendFile(output, outputName + '_expires_at=' + tokenData.expires_at + '\n');
process.stdout.write('Created short-lived GitHub App token for ' + owner + (repository ? '/' + repository : ' organisation scope') + '.\n');
