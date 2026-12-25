import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const receipt = JSON.parse(await readFile('candidate-receipt.json', 'utf8'));
const metadata = JSON.parse(await readFile('source-metadata.json', 'utf8'));
const inventoryBytes = await readFile('source/inventory.json');
const inventory = JSON.parse(inventoryBytes.toString('utf8'));
const manifest = JSON.parse(await readFile('release-assets/build-manifest.json', 'utf8'));
const same = (a, b, label) => {
  if (String(a) !== String(b)) throw new Error('Source inventory does not match approved source/manifest: ' + label);
};
const source = inventory.source;
same(source.repository, 'air-ltd/office-suite', 'repository');
same(source.repositoryId, 1484536517, 'repository ID');
same(source.ref, 'refs/heads/main', 'source ref');
same(source.event, 'push', 'event');
same(source.testJobConclusion, 'success', 'test job conclusion');
same(source.commit, receipt.source.commit, 'source commit');
same(source.runId, receipt.source.runId, 'source run ID');
same(source.runAttempt, receipt.source.runAttempt, 'source run attempt');
same(source.workflowRef, receipt.source.workflowRef, 'workflow ref');
same(source.workflowSha, receipt.source.workflowSha, 'workflow SHA');
same(source.workflowSha, source.commit, 'workflow SHA equals source main commit');
same(metadata.source.workflowId, receipt.source.workflowId, 'workflow ID');
same(metadata.artifacts.archive.id, receipt.source.artifacts.archive.id, 'archive artifact ID');
same(metadata.artifacts.archive.digest, receipt.source.artifacts.archive.digest, 'archive artifact digest');
same(metadata.artifacts.inventory.id, receipt.source.artifacts.inventory.id, 'inventory artifact ID');
same(metadata.artifacts.inventory.digest, receipt.source.artifacts.inventory.digest, 'inventory artifact digest');
const inventorySha = createHash('sha256').update(inventoryBytes).digest('hex');
same(inventorySha, manifest.sourceArtifacts.companionInventory.inventorySha256, 'companion inventory digest');
same(inventory.archive.sha256, manifest.sourceArtifacts.siteArchive.archiveSha256, 'site archive digest');
same(inventory.archive.size, manifest.sourceArtifacts.siteArchive.archiveSize, 'site archive size');
const normalize = list => list.map(item => ({path:item.path,size:item.size,sha256:item.sha256})).sort((a,b)=>a.path.localeCompare(b.path));
if (JSON.stringify(normalize(inventory.files)) !== JSON.stringify(normalize(manifest.files))) {
  throw new Error('Source companion inventory and canonical build manifest file lists differ.');
}
process.stdout.write('Verified source inventory, artifact identities, archive digest and manifest file inventory against the approved receipt.\n');
