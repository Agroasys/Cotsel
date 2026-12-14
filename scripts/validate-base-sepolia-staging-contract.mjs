#!/usr/bin/env node

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  ACCEPTANCE_ISSUE,
  COMMIT_PATTERN,
  HASH_PATTERN,
  LEGACY_ACCEPTANCE_EVIDENCE,
  SUCCESSOR_SCHEMA,
  fail,
  requireAddress,
  requireEqual,
  requirePositiveInteger,
  requireRecoveryRegistry,
  requireSha256,
  requireString,
  requireVerified,
  validateSuccessorSelection,
} from './lib/base-sepolia-deployment-selection.mjs';

export { requireRecoveryRegistry };

function normalizedAddresses(values, label) {
  if (!Array.isArray(values) || values.length === 0) fail(`${label} must be a non-empty array`);
  return values.map((value, index) => requireAddress(value, `${label}[${index}]`));
}

export function validateBaseSepoliaSelection({
  manifest,
  deployment,
  deploymentEvidenceSha256,
  preparation,
  requested,
  demoExplicit,
}) {
  const successor = manifest.schemaVersion === SUCCESSOR_SCHEMA;
  if (!successor && manifest.recoveryRegistry !== undefined && manifest.recoveryRegistry !== null) {
    fail('successor cohort selection requires support for reviewed recovery registry intents');
  }
  const demo = manifest.schemaVersion === 'cotsel.base-sepolia-staging-demo.v1';
  if (demo) {
    requireEqual(demoExplicit, true, 'explicit demo selection');
    requireEqual(manifest.status, 'owner-authorized-test-only', 'demo status');
    requireEqual(manifest.environment, 'aws-staging-demo', 'demo environment');
    requireEqual(manifest.chainId, 84532, 'demo chainId');
    requireEqual(
      requireAddress(manifest.address, 'demo address'),
      '0xe8787748547a6ce40287cde678a58e385b65d069',
      'demo address',
    );
    requireEqual(
      manifest.sourceCommit,
      '225cb6168caac3fb07b7182089d7dda49aac762e',
      'demo preparation source',
    );
    requireEqual(
      manifest.finalizerCommit,
      '393d97e7e6145929822d6061f1421d602ef0de6b',
      'demo verification source',
    );
    requireEqual(
      manifest.preparationEvidence,
      'contracts/reports/deploy/base-sepolia/demo-preparation.json',
      'demo preparation path',
    );
    requireEqual(
      manifest.deploymentEvidence,
      'contracts/reports/deploy/base-sepolia/demo-deployment.json',
      'demo deployment path',
    );
    requireEqual(
      requireAddress(manifest.usdcAddress, 'demo USDC'),
      '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
      'demo USDC',
    );
    requireEqual(
      manifest.runtimeCodehash,
      '0x5c6f72dcf74784a049417937f20cc633ee5c2bb804a460ecf0fc6483bb3b0ff7',
      'demo runtime codehash',
    );
    requireEqual(
      manifest.indexerAbiFingerprint,
      '2c4e1edd1d7c967dad6838f17b02cf854c087a88be7a0fa1dbb9b19f9e6f996a',
      'demo ABI fingerprint',
    );
    requireEqual(manifest.custodyAttestation, 'unattested', 'demo custody attestation');
    requireEqual(deployment.contract?.deployerCustody, 'unattested', 'deployment custody');
    requireEqual(
      deployment.artifact?.liveRuntimeBytecodeSha256,
      'b45c20d5f1d0664cc8e1d0862c3149ad6be20d89a9d90577d016f685a3b6ba32',
      'demo live bytecode hash',
    );
    if (!COMMIT_PATTERN.test(manifest.finalizerCommit ?? '')) {
      fail('finalizerCommit must be a full Git commit');
    }
    requireEqual(preparation?.commitSha, manifest.sourceCommit, 'preparation source commit');
    requireEqual(preparation?.worktreeClean, true, 'preparation worktreeClean');
    requireEqual(preparation?.network?.chainId, manifest.chainId, 'preparation chainId');
    requireEqual(preparation?.custodyAttestation, 'unattested', 'preparation custody');
    requireEqual(preparation?.transaction?.to, null, 'preparation transaction recipient');
    requireEqual(preparation?.transaction?.value, '0', 'preparation transaction value');
    requirePositiveInteger(preparation?.transaction?.nonce, 'preparation nonce');
    const data = requireString(preparation?.transaction?.data, 'preparation transaction data');
    if (!/^0x[0-9a-fA-F]+$/.test(data)) fail('preparation transaction data must be hex');
    requireEqual(
      createHash('sha256').update(data).digest('hex'),
      requireSha256(preparation?.transaction?.dataSha256, 'preparation data hash'),
      'preparation data hash',
    );
    requireEqual(
      requireAddress(preparation?.transaction?.from, 'preparation signer'),
      requireAddress(deployment.contract?.deployerAddress, 'deployment signer'),
      'preparation signer',
    );
    requireEqual(
      requireAddress(preparation?.transaction?.expectedContractAddress, 'expected demo address'),
      requireAddress(manifest.address, 'demo address'),
      'expected demo address',
    );
  } else {
    if (!successor) {
      requireEqual(
        manifest.schemaVersion,
        'cotsel.base-sepolia-staging-contract.v1',
        'schemaVersion',
      );
    } else if (demoExplicit) {
      fail('successor selection requires the independently accepted staging mode');
    }
    requireEqual(manifest.status, 'accepted-for-staging-promotion', 'status');
    requireEqual(manifest.environment, 'aws-staging', 'environment');
    requireEqual(manifest.chainId, 84532, 'chainId');
    requireEqual(manifest.acceptance?.decision, 'ACCEPTED', 'acceptance decision');
    requireEqual(manifest.acceptance?.issue, ACCEPTANCE_ISSUE, 'acceptance issue');
    requireEqual(manifest.acceptance?.acceptedBy, 'czpyioe', 'acceptance actor');
    if (!successor) {
      requireEqual(manifest.acceptance?.acceptedAt, '2026-08-26T14:26:59Z', 'acceptance timestamp');
      requireEqual(
        manifest.acceptance?.evidence,
        LEGACY_ACCEPTANCE_EVIDENCE,
        'acceptance evidence',
      );
    }
  }

  const address = requireAddress(manifest.address, 'address');
  const usdcAddress = requireAddress(manifest.usdcAddress, 'usdcAddress');
  const deploymentBlock = requirePositiveInteger(manifest.deploymentBlock, 'deploymentBlock');
  if (!HASH_PATTERN.test(manifest.deploymentTransactionHash ?? '')) {
    fail('deploymentTransactionHash must be a transaction hash');
  }
  if (!COMMIT_PATTERN.test(manifest.sourceCommit ?? '')) {
    fail('sourceCommit must be a full Git commit');
  }

  const artifact = manifest.artifact ?? {};
  requireEqual(
    deployment.artifact?.compilerLongVersion,
    artifact.compilerVersion,
    'compiler version',
  );
  requireEqual(
    deployment.artifact?.compilerSettings?.viaIR,
    artifact.compilerSettings?.viaIR,
    'viaIR',
  );
  requireEqual(
    deployment.artifact?.compilerSettings?.optimizer?.enabled,
    artifact.compilerSettings?.optimizerEnabled,
    'optimizer enabled',
  );
  requireEqual(
    deployment.artifact?.compilerSettings?.optimizer?.runs,
    artifact.compilerSettings?.optimizerRuns,
    'optimizer runs',
  );
  requireEqual(
    deployment.artifact?.compilerSettings?.evmVersion,
    artifact.compilerSettings?.evmVersion,
    'EVM version',
  );
  requireEqual(
    requireSha256(deployment.artifact?.compilerInputSha256, 'deployment compiler input'),
    requireSha256(artifact.compilerInputSha256, 'artifact.compilerInputSha256'),
    'compiler input',
  );
  requireEqual(
    requireSha256(deployment.artifact?.abiSha256, 'deployment ABI'),
    requireSha256(artifact.abiSha256, 'artifact.abiSha256'),
    'ABI',
  );
  requireEqual(
    requireSha256(deployment.artifact?.bytecodeSha256, 'deployment creation bytecode'),
    requireSha256(artifact.creationBytecodeSha256, 'artifact.creationBytecodeSha256'),
    'creation bytecode',
  );
  requireEqual(
    requireSha256(
      deployment.artifact?.normalizedRuntimeBytecodeSha256,
      'deployment runtime bytecode',
    ),
    requireSha256(
      artifact.normalizedRuntimeBytecodeSha256,
      'artifact.normalizedRuntimeBytecodeSha256',
    ),
    'normalized runtime bytecode',
  );
  requireEqual(deployment.artifact?.runtimeBytecodeMatches, true, 'runtime bytecode match');

  requireEqual(deployment.network?.chainId, manifest.chainId, 'deployment chainId');
  requireEqual(deployment.worktreeClean, true, 'deployment worktreeClean');
  if (successor) {
    requireVerified(deployment.verification, 'escrow explorer verification');
  } else {
    requireEqual(deployment.verification?.requested, true, 'explorer verification request');
    requireEqual(deployment.verification?.status, 'verified', 'explorer verification status');
  }
  requireEqual(
    deployment.commitSha,
    demo ? manifest.finalizerCommit : manifest.sourceCommit,
    'deployment verification commit',
  );
  requireEqual(
    requireAddress(deployment.contract?.address, 'deployment address'),
    address,
    'deployment address',
  );
  requireEqual(deployment.contract?.deploymentBlock, deploymentBlock, 'deployment block');
  requireEqual(deployment.contract?.deploymentReceiptStatus, 1, 'deployment receipt status');
  requireEqual(
    deployment.contract?.deploymentTxHash?.toLowerCase(),
    manifest.deploymentTransactionHash.toLowerCase(),
    'deployment transaction',
  );
  requireEqual(
    requireAddress(deployment.contract?.constructorArguments?.usdcAddress, 'deployment USDC'),
    usdcAddress,
    'deployment USDC',
  );

  const roles = manifest.roles ?? {};
  for (const [manifestName, reportName] of [
    ['oracle', 'oracleAddress'],
    ['treasury', 'treasuryAddress'],
    ['relayer', 'relayerAddress'],
  ]) {
    const expected = requireAddress(roles[manifestName], `roles.${manifestName}`);
    requireEqual(
      requireAddress(
        deployment.contract?.constructorArguments?.[reportName],
        `deployment ${manifestName}`,
      ),
      expected,
      `deployment ${manifestName}`,
    );
  }
  requireEqual(
    requireAddress(deployment.contract?.roleAttestation?.treasuryPayoutAddress, 'treasury payout'),
    requireAddress(roles.treasuryPayout, 'roles.treasuryPayout'),
    'treasury payout',
  );
  requireEqual(
    JSON.stringify(
      normalizedAddresses(deployment.contract?.constructorArguments?.admins, 'deployment admins'),
    ),
    JSON.stringify(normalizedAddresses(roles.admins, 'roles.admins')),
    'deployment admins',
  );
  requireEqual(
    deployment.contract?.constructorArguments?.requiredApprovals,
    roles.requiredApprovals,
    'required approvals',
  );
  requireEqual(
    deployment.contract?.roleAttestation?.governanceEpoch,
    roles.governanceEpoch,
    'governance epoch',
  );
  requireEqual(
    requireAddress(deployment.contract?.roleAttestation?.oracleAddress, 'attested oracle'),
    requireAddress(roles.oracle, 'roles.oracle'),
    'attested oracle',
  );
  requireEqual(
    requireAddress(deployment.contract?.roleAttestation?.treasuryAddress, 'attested treasury'),
    requireAddress(roles.treasury, 'roles.treasury'),
    'attested treasury',
  );
  requireEqual(
    JSON.stringify(
      normalizedAddresses(deployment.contract?.roleAttestation?.admins, 'attested admins'),
    ),
    JSON.stringify(normalizedAddresses(roles.admins, 'roles.admins')),
    'attested admins',
  );
  requireEqual(
    deployment.contract?.roleAttestation?.requiredApprovals,
    roles.requiredApprovals,
    'attested required approvals',
  );
  requireEqual(
    deployment.contract?.roleAttestation?.oracleActive,
    roles.oracleActive,
    'oracle active status',
  );
  requireEqual(
    deployment.contract?.roleAttestation?.relayerAllowed,
    roles.relayerAllowed,
    'relayer allowlist status',
  );

  requireEqual(
    requireAddress(requested.address, 'requested address'),
    address,
    'requested address',
  );
  requireEqual(
    requirePositiveInteger(Number(requested.deploymentBlock), 'requested deployment block'),
    deploymentBlock,
    'requested deployment block',
  );
  requireEqual(
    requireAddress(requested.usdcAddress, 'requested USDC'),
    usdcAddress,
    'requested USDC',
  );

  if (successor) {
    validateSuccessorSelection({
      manifest,
      deployment,
      deploymentEvidenceSha256,
      requested,
      address,
    });
  }
  return { address: manifest.address, deploymentBlock, chainId: manifest.chainId };
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name?.startsWith('--') || value === undefined)
      fail(`invalid argument ${name ?? ''}`.trim());
    options[name.slice(2)] = value;
  }
  return options;
}

export function run(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);
  const manifestPath = path.resolve(requireString(options.manifest, '--manifest'));
  const deploymentPath = path.resolve(requireString(options.deployment, '--deployment'));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  requireEqual(
    deploymentPath,
    path.resolve(requireString(manifest.deploymentEvidence, 'deploymentEvidence')),
    'deployment evidence path',
  );
  const deploymentSource = readFileSync(deploymentPath);
  const deployment = JSON.parse(deploymentSource.toString('utf8'));
  const preparation =
    manifest.schemaVersion === 'cotsel.base-sepolia-staging-demo.v1'
      ? JSON.parse(
          readFileSync(
            path.resolve(requireString(manifest.preparationEvidence, 'preparationEvidence')),
            'utf8',
          ),
        )
      : undefined;
  const result = validateBaseSepoliaSelection({
    manifest,
    deployment,
    deploymentEvidenceSha256: createHash('sha256').update(deploymentSource).digest('hex'),
    preparation,
    demoExplicit: options['demo-mode'] === 'true',
    requested: {
      address: options.address,
      deploymentBlock: options['start-block'],
      usdcAddress: options.usdc,
      recoveryRegistry: options['recovery-registry'],
      gatewayImageTag: options['gateway-image-tag'],
      runtimeCodehash: options['runtime-codehash'],
      indexerAbiFingerprint: options['abi-fingerprint'],
    },
  });
  const recoveryRegistry = requireRecoveryRegistry(manifest, options['recovery-registry']);
  process.stdout.write(
    `${manifest.schemaVersion === 'cotsel.base-sepolia-staging-demo.v1' ? 'test-only demo' : 'accepted'} Base Sepolia selection verified: chain=${result.chainId} address=${result.address} block=${result.deploymentBlock} recoveryRegistry=${recoveryRegistry}\n`,
  );
}

const invokedAsScript =
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;

if (invokedAsScript) {
  try {
    run();
  } catch (error) {
    process.stderr.write(`Base Sepolia selection rejected: ${error.message}\n`);
    process.exitCode = 1;
  }
}
