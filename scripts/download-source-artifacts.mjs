import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const token = process.env.SOURCE_TOKEN;
const metadata = JSON.parse(await readFile(process.env.SOURCE_METADATA_PATH || 'source-metadata.json', 'utf8'));
if (!token) throw new Error('Source installation token is unavailable.');
const root = process.env.SOURCE_DOWNLOAD_DIR || 'source-download';
await mkdir(root, { recursive: true });
async function download(kind, filename) {
  const artifact = metadata.artifacts[kind];
  const url = 'https://api.github.com/repos/air-ltd/office-suite/actions/artifacts/' + artifact.id + '/zip';
  const response = await fetch(url, { headers: {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2022-11-28'
  }, redirect: 'follow' });
  if (!response.ok) throw new Error('Artifact download failed for ' + kind + ' (' + response.status + ').');
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  if (actual !== artifact.digest) throw new Error('Downloaded GitHub artifact ZIP digest mismatch for ' + kind + '.');
  const output = path.join(root, filename);
  await writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
  process.stdout.write('Downloaded and digest-verified ' + kind + ' artifact (' + bytes.length + ' bytes).\n');
  return output;
}
await download('archive', 'archive-artifact.zip');
await download('inventory', 'inventory-artifact.zip');
