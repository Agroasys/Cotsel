import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Run through contracts' sync:consumers command so compilation precedes copying.
const contracts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.dirname(contracts);
const artifactPath = 'artifacts/src/AgroasysEscrow.sol/AgroasysEscrow.json';
const artifact = JSON.parse(await readFile(path.join(contracts, artifactPath), 'utf8'));
if (
  artifact.contractName !== 'AgroasysEscrow' ||
  artifact.sourceName !== 'src/AgroasysEscrow.sol'
) {
  throw new Error('Expected the canonical escrow compiler artifact');
}
const v2ArtifactPath = 'artifacts/src/OrderEscrowV2.sol/OrderEscrowV2.json';
const v2Artifact = JSON.parse(await readFile(path.join(contracts, v2ArtifactPath), 'utf8'));
if (
  v2Artifact.contractName !== 'OrderEscrowV2' ||
  v2Artifact.sourceName !== 'src/OrderEscrowV2.sol'
) {
  throw new Error('Expected the canonical order escrow compiler artifact');
}
const generated = [
  'src/AgroasysEscrow.sol/AgroasysEscrow.ts',
  'factories/src/AgroasysEscrow.sol/AgroasysEscrow__factory.ts',
  'src/OrderEscrowV2.sol/OrderEscrowV2.ts',
  'factories/src/OrderEscrowV2.sol/OrderEscrowV2__factory.ts',
  'src/EscrowRecoveryRegistry.sol/EscrowRecoveryRegistry.ts',
  'factories/src/EscrowRecoveryRegistry.sol/EscrowRecoveryRegistry__factory.ts',
];
const copies = [
  ['src/AgroasysEscrow.sol', 'contracts/foundry/src/AgroasysEscrow.sol'],
  ['src/EscrowRecoveryRegistry.sol', 'contracts/foundry/src/EscrowRecoveryRegistry.sol'],
  [artifactPath, 'indexer/src/abi/AgroasysEscrow.json'],
  [v2ArtifactPath, 'indexer/src/abi/OrderEscrowV2.json'],
  [
    'artifacts/src/EscrowRecoveryRegistry.sol/EscrowRecoveryRegistry.json',
    'indexer/src/abi/EscrowRecoveryRegistry.json',
  ],
  ...generated.map((name) => [`typechain-types/${name}`, `sdk/src/types/typechain-types/${name}`]),
];
// Resolve every source before changing a consumer.
const contents = await Promise.all(
  copies.map(([source]) => readFile(path.join(contracts, source))),
);
await Promise.all(
  copies.map(async ([, target], index) => {
    await mkdir(path.dirname(path.join(root, target)), { recursive: true });
    await writeFile(path.join(root, target), contents[index]);
  }),
);
process.stdout.write('Synchronized canonical escrow source, ABI and generated SDK bindings.\n');
