// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import hre, { ethers } from 'hardhat';
import { loadBaseDeploymentConfig } from './lib/baseDeploymentConfig';
import { attestRecoveryModule } from './lib/recoveryModuleAttestation';
import { normalizeRuntimeBytecode, sha256Hex } from './lib/contractBytecode';
import { getDeploymentSourceIdentity } from './lib/deploymentSourceIdentity';
import {
  assertHardwareWalletDeploymentTransaction,
  getDeployerCustodyEvidence,
  loadDeploymentTransactionHash,
  loadHardwareWalletDeployerConfig,
  waitForDeploymentReceipt,
} from './lib/hardwareWalletContractDeployment';

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function assertDeployerHasNoRuntimeRole(deployerAddress: string, roles: readonly string[]): void {
  if (roles.some((role) => sameAddress(role, deployerAddress))) {
    throw new Error(
      'The deployment account must not also be an Oracle, treasury, relayer, or admin',
    );
  }
}

function getConfiguredCompilerVersion(): string | null {
  if (typeof hre.config.solidity === 'string') {
    return hre.config.solidity;
  }

  if ('version' in hre.config.solidity && typeof hre.config.solidity.version === 'string') {
    return hre.config.solidity.version;
  }

  if ('compilers' in hre.config.solidity && Array.isArray(hre.config.solidity.compilers)) {
    const primaryCompiler = hre.config.solidity.compilers[0];
    if (primaryCompiler && typeof primaryCompiler.version === 'string') {
      return primaryCompiler.version;
    }
  }

  return null;
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }

  return parsed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDeployedBytecode(contractAddress: string): Promise<string> {
  const attempts = parsePositiveIntEnv('DEPLOY_BYTECODE_WAIT_ATTEMPTS', 12);
  const delayMs = parsePositiveIntEnv('DEPLOY_BYTECODE_WAIT_DELAY_MS', 5000);

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const bytecode = await ethers.provider.getCode(contractAddress);
    if (bytecode !== '0x') {
      return bytecode;
    }

    if (attempt < attempts) {
      console.log(
        `Bytecode not visible yet at ${contractAddress}; retrying in ${delayMs}ms (${attempt}/${attempts})`,
      );
      await sleep(delayMs);
    }
  }

  throw new Error(
    `No deployed bytecode found at ${contractAddress} after ${attempts} attempts. Check the deployment transaction receipt before retrying verification.`,
  );
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAlreadyVerified(message: string): boolean {
  return /already verified/i.test(message);
}

function isTransientBytecodeVisibilityError(message: string): boolean {
  return /DeployedBytecodeNotFoundError|has no bytecode|bytecode.*not.*found/i.test(message);
}

async function verifyWithRetries(
  contractAddress: string,
  constructorArguments: readonly unknown[],
  contract?: string,
): Promise<'verified' | 'already-verified'> {
  const attempts = parsePositiveIntEnv('DEPLOY_VERIFY_ATTEMPTS', 6);
  const delayMs = parsePositiveIntEnv('DEPLOY_VERIFY_RETRY_DELAY_MS', 10000);

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await hre.run('verify:verify', {
        address: contractAddress,
        constructorArguments,
        ...(contract ? { contract } : {}),
      });

      return 'verified';
    } catch (error) {
      const message = getErrorMessage(error);
      if (isAlreadyVerified(message)) {
        return 'already-verified';
      }

      if (isTransientBytecodeVisibilityError(message) && attempt < attempts) {
        console.log(
          `Verification could not see deployed bytecode yet; retrying in ${delayMs}ms (${attempt}/${attempts})`,
        );
        await sleep(delayMs);
        continue;
      }

      throw error;
    }
  }

  throw new Error('Verification retries exhausted unexpectedly');
}

async function main(): Promise<void> {
  const repositoryRoot = path.join(__dirname, '..', '..');
  const sourceIdentity = getDeploymentSourceIdentity(repositoryRoot);
  const chainId = hre.network.config.chainId ?? null;
  const config = loadBaseDeploymentConfig(hre.network.name, chainId);
  const artifact = await hre.artifacts.readArtifact(config.escrowName);
  const fullyQualifiedName = `${artifact.sourceName}:${artifact.contractName}`;
  const buildInfo = await hre.artifacts.getBuildInfo(fullyQualifiedName);
  const compiledContract =
    buildInfo?.output.contracts[artifact.sourceName]?.[artifact.contractName];
  if (!compiledContract) {
    throw new Error(`Build information is missing for ${fullyQualifiedName}`);
  }
  const immutableReferences = compiledContract.evm.deployedBytecode.immutableReferences ?? {};
  const localRuntimeBytecode = `0x${compiledContract.evm.deployedBytecode.object}`;
  const configuredCompilerVersion = getConfiguredCompilerVersion();
  const compilerInputSha256 = sha256Hex(JSON.stringify(buildInfo.input));
  const sourceSha256 = Object.fromEntries(
    Object.entries(buildInfo.input.sources).map(([sourceName, source]) => [
      sourceName,
      sha256Hex(source.content),
    ]),
  );
  const { expectedAddress: deployerAddress } = loadHardwareWalletDeployerConfig();
  assertDeployerHasNoRuntimeRole(deployerAddress, [
    config.oracleAddress,
    config.treasuryAddress,
    config.relayerAddress,
    ...config.admins,
  ]);

  const deployArgs = [
    config.usdcAddress,
    config.oracleAddress,
    config.treasuryAddress,
    config.relayerAddress,
    config.admins,
    config.requiredApprovals,
    config.recoveryPolicy,
  ] as const;

  console.log('=== AgroasysEscrow Base deploy ===');
  console.log(`Network           : ${config.target.networkName} (${config.target.chainId})`);
  console.log(`Deployer          : ${deployerAddress}`);
  console.log('Deployer custody  : unattested (hardware wallet required)');
  console.log(`USDC              : ${config.usdcAddress}`);
  console.log(`Oracle            : ${config.oracleAddress}`);
  console.log(`Treasury          : ${config.treasuryAddress}`);
  console.log(`Relayer           : ${config.relayerAddress}`);
  console.log(`Admins            : ${config.admins.join(', ')}`);
  console.log(`Required approvals: ${config.requiredApprovals}`);
  console.log(`Verify            : ${config.verify}`);

  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode);
  const expectedDeployment = await factory.getDeployTransaction(...deployArgs);
  if (typeof expectedDeployment.data !== 'string') {
    throw new Error('Expected deployment transaction data was not created');
  }

  const deploymentTransactionHash = loadDeploymentTransactionHash();
  const deploymentTx = await ethers.provider.getTransaction(deploymentTransactionHash);
  if (!deploymentTx) {
    throw new Error(`Deployment transaction ${deploymentTransactionHash} is not visible`);
  }
  assertHardwareWalletDeploymentTransaction({
    expectedDeployer: deployerAddress,
    expectedData: expectedDeployment.data,
    from: deploymentTx.from,
    to: deploymentTx.to,
    data: deploymentTx.data,
    value: deploymentTx.value,
  });

  console.log(`Deployment tx     : ${deploymentTransactionHash}`);
  console.log(`Confirmations     : ${config.confirmations}`);
  const deploymentReceipt = await waitForDeploymentReceipt(deploymentTx, config.confirmations);
  if (!deploymentReceipt) {
    throw new Error(
      `No receipt for deployment transaction ${deploymentTransactionHash}. The evidence bundle cannot record a deployment block without it.`,
    );
  }

  if (deploymentReceipt.status !== 1) {
    throw new Error(
      `Deployment transaction ${deploymentTransactionHash} has receipt status ${deploymentReceipt.status}. A failed deployment produces no evidence bundle.`,
    );
  }

  if (!deploymentReceipt.contractAddress) {
    throw new Error('Deployment receipt does not contain a contract address');
  }
  const expectedContractAddress = ethers.getCreateAddress({
    from: deployerAddress,
    nonce: deploymentTx.nonce,
  });
  const contractAddress = deploymentReceipt.contractAddress;
  if (!sameAddress(contractAddress, expectedContractAddress)) {
    throw new Error('Deployment receipt contract address does not match the reviewed signer nonce');
  }
  const deployedBytecode = await waitForDeployedBytecode(contractAddress);
  const normalizedLocalRuntimeBytecode = normalizeRuntimeBytecode(
    localRuntimeBytecode,
    immutableReferences,
  );
  const normalizedLiveRuntimeBytecode = normalizeRuntimeBytecode(
    deployedBytecode,
    immutableReferences,
  );
  if (normalizedLiveRuntimeBytecode !== normalizedLocalRuntimeBytecode) {
    throw new Error('Live runtime bytecode does not match the reviewed local artifact');
  }

  const deployedEscrow = new ethers.Contract(contractAddress, artifact.abi, ethers.provider);
  const recoveryArtifact = await hre.artifacts.readArtifact('EscrowRecoveryRegistry');
  const recoveryBuild = await hre.artifacts.getBuildInfo(
    'src/EscrowRecoveryRegistry.sol:EscrowRecoveryRegistry',
  );
  const recoveryCompiled =
    recoveryBuild?.output.contracts[recoveryArtifact.sourceName]?.[recoveryArtifact.contractName];
  if (!recoveryCompiled) throw new Error('Recovery module compiler identity is missing');
  const recoveryAddress = String(await deployedEscrow.recoveryRegistry());
  const recoveryModule = await attestRecoveryModule({
    provider: ethers.provider,
    address: recoveryAddress,
    escrowAddress: contractAddress,
    contract: new ethers.Contract(recoveryAddress, recoveryArtifact.abi, ethers.provider),
    policy: config.recoveryPolicy,
    artifact: recoveryArtifact,
    immutableReferences: recoveryCompiled.evm.deployedBytecode.immutableReferences ?? {},
  });
  const observedAdmins = await Promise.all(
    config.admins.map(async (_admin, index) => String(await deployedEscrow.admins(index))),
  );
  const roleAttestation = {
    usdcAddress: String(await deployedEscrow.usdcToken()),
    oracleAddress: String(await deployedEscrow.oracleAddress()),
    treasuryAddress: String(await deployedEscrow.treasuryAddress()),
    treasuryPayoutAddress: String(await deployedEscrow.treasuryPayoutAddress()),
    relayerAllowed: Boolean(await deployedEscrow.isRelayer(config.relayerAddress)),
    admins: observedAdmins,
    requiredApprovals: Number(await deployedEscrow.requiredApprovals()),
    governanceEpoch: Number(await deployedEscrow.governanceEpoch()),
    oracleActive: Boolean(await deployedEscrow.oracleActive()),
  };
  const expectedAddresses = [
    [roleAttestation.usdcAddress, config.usdcAddress],
    [roleAttestation.oracleAddress, config.oracleAddress],
    [roleAttestation.treasuryAddress, config.treasuryAddress],
    [roleAttestation.treasuryPayoutAddress, config.treasuryAddress],
    ...roleAttestation.admins.map((admin, index) => [admin, config.admins[index]]),
  ];
  if (
    expectedAddresses.some(([observed, expected]) => !sameAddress(observed, expected)) ||
    !roleAttestation.relayerAllowed ||
    roleAttestation.requiredApprovals !== config.requiredApprovals ||
    roleAttestation.governanceEpoch !== 1 ||
    !roleAttestation.oracleActive
  ) {
    throw new Error(
      'Post-deployment role attestation does not match the approved deployment matrix',
    );
  }
  const explorerAddressUrl = `${config.target.explorerBaseUrl}${contractAddress}`;
  const verificationUrl = `${explorerAddressUrl}#code`;

  let verificationStatus: 'skipped' | 'verified' | 'already-verified' = 'skipped';
  let recoveryVerificationStatus: 'skipped' | 'verified' | 'already-verified' = 'skipped';
  if (config.verify) {
    verificationStatus = await verifyWithRetries(contractAddress, deployArgs);
    recoveryVerificationStatus = await verifyWithRetries(
      recoveryAddress,
      [config.recoveryPolicy],
      'src/EscrowRecoveryRegistry.sol:EscrowRecoveryRegistry',
    );
  }

  const eventSignatures = new ethers.Interface(artifact.abi).fragments
    .filter((fragment) => fragment.type === 'event')
    .map((fragment) => fragment.format('sighash'))
    .sort();
  const bundle = {
    generatedAt: new Date().toISOString(),
    commitSha: sourceIdentity.commitSha,
    worktreeClean: sourceIdentity.worktreeClean,
    network: {
      hardhatName: hre.network.name,
      runtimeKey: config.target.runtimeKey,
      displayName: config.target.networkName,
      chainId: config.target.chainId,
    },
    contract: {
      name: config.escrowName,
      address: contractAddress,
      deploymentTxHash: deploymentTransactionHash,
      deploymentBlock: deploymentReceipt.blockNumber,
      deploymentReceiptStatus: deploymentReceipt.status,
      explorerAddressUrl,
      constructorArguments: {
        usdcAddress: config.usdcAddress,
        oracleAddress: config.oracleAddress,
        treasuryAddress: config.treasuryAddress,
        relayerAddress: config.relayerAddress,
        admins: config.admins,
        requiredApprovals: config.requiredApprovals,
        recoveryPolicy: config.recoveryPolicy,
      },
      deployerAddress,
      ...getDeployerCustodyEvidence(),
      roleAttestation,
      recoveryModule: {
        ...recoveryModule,
        verification: {
          requested: config.verify,
          status: recoveryVerificationStatus,
          verificationUrl: config.verify
            ? `${config.target.explorerBaseUrl}${recoveryAddress}#code`
            : null,
        },
      },
    },
    verification: {
      requested: config.verify,
      status: verificationStatus,
      verificationUrl: config.verify ? verificationUrl : null,
    },
    artifact: {
      compilerVersion: configuredCompilerVersion,
      compilerLongVersion: buildInfo.solcLongVersion,
      compilerSettings: buildInfo.input.settings,
      compilerInputSha256,
      sourceSha256,
      abiSha256: sha256Hex(JSON.stringify(artifact.abi)),
      bytecodeSha256: sha256Hex(artifact.bytecode),
      localRuntimeBytecodeSha256: sha256Hex(localRuntimeBytecode),
      liveRuntimeBytecodeSha256: sha256Hex(deployedBytecode),
      runtimeCodehash: ethers.keccak256(deployedBytecode),
      indexerAbiFingerprint: sha256Hex(eventSignatures.join('\n')),
      normalizedLocalRuntimeBytecodeSha256: sha256Hex(normalizedLocalRuntimeBytecode),
      normalizedRuntimeBytecodeSha256: sha256Hex(normalizedLiveRuntimeBytecode),
      runtimeBytecodeMatches: true,
    },
  };

  fs.mkdirSync(config.evidenceOutDir, { recursive: true });
  const outputPath = path.join(
    config.evidenceOutDir,
    `${config.escrowName.toLowerCase()}-deploy.json`,
  );
  fs.writeFileSync(outputPath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');

  console.log(`Contract address  : ${contractAddress}`);
  console.log(`Deployment block  : ${deploymentReceipt.blockNumber} (receipt status 1)`);
  console.log(`Explorer URL      : ${explorerAddressUrl}`);
  console.log(`Verification      : ${verificationStatus}`);
  console.log(`Evidence bundle   : ${outputPath}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
