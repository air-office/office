import { readFile } from 'node:fs/promises';

const receipt = JSON.parse(await readFile('candidate-receipt.json', 'utf8'));
const source = JSON.parse(await readFile('source-metadata.json', 'utf8'));
const expected = receipt.source;
const same = (a, b, label) => {
  if (String(a) !== String(b)) throw new Error('Source provenance changed after candidate approval: ' + label);
};
same(source.source.repositoryId, expected.repositoryId, 'repository ID');
same(source.source.runId, expected.runId, 'run ID');
same(source.source.runAttempt, expected.runAttempt, 'run attempt');
same(source.source.commit, expected.commit, 'source commit');
same(source.source.workflowId, expected.workflowId, 'workflow ID');
same(source.source.workflowPath, expected.workflowPath, 'workflow path');
same(source.source.workflowRef, expected.workflowRef, 'workflow ref');
same(source.source.workflowSha, expected.workflowSha, 'workflow SHA');
same(source.artifacts.archive.id, expected.artifacts.archive.id, 'archive artifact ID');
same(source.artifacts.archive.digest, expected.artifacts.archive.digest, 'archive artifact digest');
same(source.artifacts.inventory.id, expected.artifacts.inventory.id, 'inventory artifact ID');
same(source.artifacts.inventory.digest, expected.artifacts.inventory.digest, 'inventory artifact digest');
process.stdout.write('Re-verified source run and both artifact identities match the approved candidate receipt.\n');
