/** SPDX-License-Identifier: Apache-2.0 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { ethers, artifacts } = require('hardhat');
const { createCohortDatabases } = require('./helpers/cohortPostgres.cjs');
const root = path.resolve(__dirname, '../..');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const suite = process.env.COHORT_TEST_POSTGRES_URL ? describe : describe.skip;
if (
  [
    'COHORT_ORACLE_CURRENT_IMAGE',
    'COHORT_ORACLE_COMPATIBLE_IMAGE',
    'COHORT_GATEWAY_IMAGE',
    'COHORT_RELAYER_IMAGE',
  ].some((name) => process.env[name])
) {
  assert.ok(
    process.env.COHORT_TEST_POSTGRES_URL,
    'Image recovery requires disposable local PostgreSQL; it must not skip',
  );
  for (const name of [
    'COHORT_ORACLE_CURRENT_IMAGE',
    'COHORT_ORACLE_COMPATIBLE_IMAGE',
    'COHORT_GATEWAY_IMAGE',
    'COHORT_RELAYER_IMAGE',
  ])
    assert.ok(process.env[name], `${name} is required for image recovery`);
}

suite('isolated contract-cohort recovery (real contracts and PostgreSQL)', function () {
  this.timeout(120_000);
  it('keeps overlapping trade IDs separate across servicing, observation and routing application rollback', async () => {
    const { createContractCohortDirectory } =
      await import('../../scripts/lib/contract-cohort-directory.mjs');
    const { collectContractCohortExposure } =
      await import('../../scripts/lib/contract-cohort-exposure.mjs');
    const accounts = await ethers.getSigners();
    const [
      deployer,
      buyer,
      supplier,
      treasury,
      admin1,
      admin2,
      admin3,
      oracleA,
      relayerA,
      oracleB,
      relayerB,
    ] = accounts;
    const token = await (await ethers.getContractFactory('MockUSDC', deployer)).deploy();
    const deployments = [];
    const databases = [];
    const abiBytes = Buffer.from(
      JSON.stringify((await artifacts.readArtifact('AgroasysEscrow')).abi),
    );
    const originalContract = require('./helpers/originalCohortArtifact.cjs')(root);
    const signatureFields = [
      ['buyer', 'address'],
      ['supplier', 'address'],
      ['totalAmount', 'uint256'],
      ['logisticsAmount', 'uint256'],
      ['platformFeesAmount', 'uint256'],
      ['supplierFirstTranche', 'uint256'],
      ['supplierSecondTranche', 'uint256'],
      ['ricardianHash', 'bytes32'],
      ['nonce', 'uint256'],
      ['deadline', 'uint256'],
    ].map(([name, type]) => ({ name, type }));
    async function fund(escrow, relayer, label, id) {
      const totalAmount = ethers.parseUnits('105504', 6);
      await token.mint(buyer.address, totalAmount);
      const latest = await ethers.provider.getBlock('latest');
      const deadline = BigInt(latest.timestamp + 3600);
      const nonce = await escrow.authorizationNonces(buyer.address);
      const params = {
        buyer: buyer.address,
        supplier: supplier.address,
        totalAmount,
        logisticsAmount: ethers.parseUnits('5000', 6),
        platformFeesAmount: ethers.parseUnits('1004', 6),
        supplierFirstTranche: ethers.parseUnits('59500', 6),
        supplierSecondTranche: ethers.parseUnits('40000', 6),
        ricardianHash: ethers.id(`shared-business-terms-${id}`),
        nonce,
        deadline,
      };
      const signature = await buyer.signTypedData(
        {
          name: 'AgroasysEscrow',
          version: '1',
          chainId: 31337,
          verifyingContract: await escrow.getAddress(),
        },
        { CreateTradeAuthorization: signatureFields },
        params,
      );
      const receive = {
        from: buyer.address,
        to: await escrow.getAddress(),
        value: totalAmount,
        validAfter: 0n,
        validBefore: deadline,
        nonce: ethers.id(`${label}-${id}-funding`),
      };
      const signedReceive = ethers.Signature.from(
        await buyer.signTypedData(
          {
            name: 'Mock USDC',
            version: '2',
            chainId: 31337,
            verifyingContract: await token.getAddress(),
          },
          {
            ReceiveWithAuthorization: [
              ['from', 'address'],
              ['to', 'address'],
              ['value', 'uint256'],
              ['validAfter', 'uint256'],
              ['validBefore', 'uint256'],
              ['nonce', 'bytes32'],
            ].map(([name, type]) => ({ name, type })),
          },
          receive,
        ),
      );
      const submitted = await escrow
        .connect(relayer)
        .createTradeWithAuthorization(
          buyer.address,
          supplier.address,
          params.totalAmount,
          params.logisticsAmount,
          params.platformFeesAmount,
          params.supplierFirstTranche,
          params.supplierSecondTranche,
          params.ricardianHash,
          nonce,
          deadline,
          signature,
          {
            validAfter: 0n,
            validBefore: deadline,
            nonce: receive.nonce,
            v: signedReceive.v,
            r: signedReceive.r,
            s: signedReceive.s,
          },
        );
      return { params, receipt: await submitted.wait() };
    }
    async function project(cohort, database, escrow, block) {
      const previous = (
        await database.pools.indexer.query('SELECT height FROM squid_processor.status WHERE id=0')
      ).rows[0];
      const from = previous
        ? Number(previous.height) + 1
        : cohort.manifest.contract.deploymentBlock;
      const blocks = [];
      for (let height = from; height <= block.number; height++) {
        const header = await ethers.provider.getBlock(height);
        const logs = await ethers.provider.getLogs({
          address: await escrow.getAddress(),
          fromBlock: height,
          toBlock: height,
        });
        blocks.push({
          header: { height, hash: header.hash, timestamp: header.timestamp * 1000 },
          logs: logs.map((log) => ({
            address: log.address,
            topics: log.topics,
            data: log.data,
            logIndex: log.index,
            transactionIndex: log.transactionIndex,
            transactionHash: log.transactionHash,
          })),
        });
      }
      if (!blocks.length) return;
      const role = (await database.pools.indexer.query('SELECT current_user')).rows[0].current_user;
      const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts/tests/helpers/projectCohortIndexer.cjs')],
        {
          input: JSON.stringify({ blocks }),
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            COTSEL_ENVIRONMENT: 'local',
            NODE_ENV: 'test',
            DB_HOST: '127.0.0.1',
            DB_PORT: database.url.port,
            DB_NAME: database.databases.indexer,
            DB_USER: role,
            DB_PASSWORD: 'local-fixture',
            DB_SSL_MODE: 'disable',
            RPC_ENDPOINT: 'http://127.0.0.1:18545',
            CHAIN_ID: '31337',
            START_BLOCK: String(cohort.manifest.contract.deploymentBlock),
            RATE_LIMIT: '10',
            FINALITY_CONFIRMATION_BLOCKS: '1',
            CONTRACT_ADDRESS: await escrow.getAddress(),
            NOTIFICATIONS_ENABLED: 'false',
          },
        },
      );
      assert.equal(result.status, 0, `Real indexer projection failed: ${result.stderr}`);
    }
    try {
      for (const [position, [oracle, relayer]] of [
        [oracleA, relayerA],
        [oracleB, relayerB],
      ].entries()) {
        const legacy = position === 0 && originalContract;
        const factory = legacy
          ? new ethers.ContractFactory(legacy.artifact.abi, legacy.artifact.bytecode, deployer)
          : await ethers.getContractFactory('AgroasysEscrow', deployer);
        const escrow = await factory.deploy(
          ...[
            await token.getAddress(),
            oracle.address,
            treasury.address,
            relayer.address,
            [admin1.address, admin2.address, admin3.address],
            2,
            ...(!legacy ? [[3600, 600, ethers.id('fixture-only-clearance-policy')]] : []),
          ],
        );
        const cohortAbiBytes = legacy ? Buffer.from(JSON.stringify(legacy.artifact.abi)) : abiBytes;
        const deployment = await escrow.deploymentTransaction().wait();
        const database = await createCohortDatabases(String(position));
        databases.push(database);
        await fund(escrow, relayer, String(position), 0);
        const funding = await fund(escrow, relayer, String(position), 1);
        const manifest = JSON.parse(
          fs.readFileSync(
            path.join(root, 'scripts/tests/fixtures/release-evidence/candidate-manifest.json'),
            'utf8',
          ),
        );
        manifest.candidateId = `cotsel-2026-12-04-local${position}`;
        manifest.source.commit = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: root,
          encoding: 'utf8',
        }).trim();
        manifest.chain.chainId = 31337;
        manifest.contract = {
          ...manifest.contract,
          address: await escrow.getAddress(),
          deploymentBlock: deployment.blockNumber,
          abiSha256: hash(cohortAbiBytes),
          deployedBytecodeSha256: hash(await ethers.provider.getCode(await escrow.getAddress())),
          ...(!legacy
            ? {
                recoveryModule: {
                  name: 'EscrowRecoveryRegistry',
                  address: await escrow.recoveryRegistry(),
                  escrowAddress: await escrow.getAddress(),
                  abiSha256: hash(
                    JSON.stringify((await artifacts.readArtifact('EscrowRecoveryRegistry')).abi),
                  ),
                  deployedBytecodeSha256: hash(
                    await ethers.provider.getCode(await escrow.recoveryRegistry()),
                  ),
                  verificationStatus: 'verified',
                  policy: {
                    maxEvidenceAge: 3600,
                    maxCertificateLifetime: 600,
                    verificationPolicyDigest: ethers.id('fixture-only-clearance-policy'),
                  },
                },
              }
            : {}),
        };
        const configuration = {
          schemaVersion: 'cotsel.isolated-contract-cohort.v2',
          candidateId: manifest.candidateId,
          chainId: 31337,
          contractAddress: manifest.contract.address,
          tokenAddress: await token.getAddress(),
          namespace: `local-cohort-${position}`,
          intakeEnabled: false,
          retired: false,
          runtimeConfigurationSha256: 'a'.repeat(64),
          databases: database.databases,
          endpoints: Object.fromEntries(
            ['gateway', 'indexer', 'oracle', 'reconciliation', 'treasury', 'relayer'].map(
              (service) => [service, `https://local-${position}-${service}.example.test`],
            ),
          ),
          signers: { oracle: oracle.address, relayer: relayer.address },
        };
        deployments.push({
          manifest,
          configuration,
          escrow,
          oracle,
          database,
          funding,
          abiBytes: cohortAbiBytes,
        });
      }
      const directory = createContractCohortDirectory(
        deployments.map(({ manifest, configuration }) => ({ manifest, configuration })),
      );
      const connections = Object.fromEntries(
        directory.cohorts.map((c, i) => [c.key, databases[i].pools]),
      );
      const abis = Object.fromEntries(
        directory.cohorts.map((c, index) => [c.key, deployments[index].abiBytes]),
      );
      const observe = () =>
        collectContractCohortExposure(directory, {
          provider: ethers.provider,
          connections,
          abiBytes: abis,
        });
      let block = await ethers.provider.getBlock('finalized');
      for (const deployment of deployments)
        await project(deployment, deployment.database, deployment.escrow, block);
      const initial = await observe();
      assert.equal(initial.reports.length, 2);
      for (const report of initial.reports) {
        assert.equal(report.exposure.activeTradeCount, 2);
        assert.equal(report.exposure.unexplainedExposureBaseUnits, '0');
        assert.equal(report.exposure.pendingUnknownTransactions, 0);
        assert.equal(report.exposure.asOfBlockHash, initial.asOfBlockHash);
      }
      await require('./helpers/cohortProjectionIsolation.cjs')(databases, observe);
      const original = deployments[0];
      const oldRoute = directory.routeExistingTrade({
        chainId: 31337,
        contractAddress: original.configuration.contractAddress,
        tradeId: '1',
      });
      assert.throws(() => directory.routeNewTrade(), /stopped/);
      const binding = require('./helpers/cohortFundedBinding.cjs')(original);
      assert.equal(oldRoute.contractAddress, binding.escrowAddress);
      let serviced;
      const recoveryDriver = process.env.COHORT_ORACLE_CURRENT_IMAGE
        ? './helpers/cohortImageRecovery.cjs'
        : './helpers/cohortApplicationRecovery.cjs';
      const recovery = await require(recoveryDriver)({
        root,
        provider: ethers.provider,
        cohorts: deployments.map(({ manifest, configuration }) => ({ manifest, configuration })),
        database: databases[0],
        binding,
        onProgress: async ({ result, finality }, position) => {
          block = await ethers.provider.getBlock('finalized');
          for (const deployment of deployments)
            await project(deployment, deployment.database, deployment.escrow, block);
          serviced = await observe();
          assert.equal(serviced.reports[0].exposure.pendingUnknownTransactions, 1);
          await databases[0].pools.oracle.query(
            "UPDATE oracle_triggers SET status='CONFIRMED',dispatch_finality_evidence=$1 WHERE tx_hash=$2",
            [finality, result.txHash],
          );
          assert.equal((await observe()).reports[0].exposure.pendingUnknownTransactions, 0);
          assert.equal(
            (await databases[0].pools.indexer.query("SELECT status FROM trade WHERE trade_id='1'"))
              .rows[0].status,
            position === 0 ? 'IN_TRANSIT' : 'ARRIVAL_CONFIRMED',
          );
        },
      });
      assert.equal(
        (await databases[1].pools.indexer.query("SELECT status FROM trade WHERE trade_id='1'"))
          .rows[0].status,
        'LOCKED',
      );
      assert.ok(
        BigInt(serviced.reports[0].exposure.liabilitiesBaseUnits) <
          BigInt(serviced.reports[1].exposure.liabilitiesBaseUnits),
      );
      assert.equal(serviced.intakeMayResume, false);
      const postRecovery = await observe();
      await assert.rejects(
        collectContractCohortExposure(directory, {
          provider: ethers.provider,
          connections: { ...connections, [directory.cohorts[0].key]: databases[1].pools },
          abiBytes: abis,
        }),
        /another cohort database/,
      );
      await assert.rejects(
        collectContractCohortExposure(directory, {
          provider: ethers.provider,
          connections,
          abiBytes: { ...abis, [directory.cohorts[0].key]: Buffer.from('[]') },
        }),
        /ABI bytes differ/,
      );
      // An unsolicited token transfer is unexplained exposure, never a reconciled balance.
      await token.mint(await original.escrow.getAddress(), 1n);
      block = await ethers.provider.getBlock('finalized');
      for (const deployment of deployments)
        await project(deployment, deployment.database, deployment.escrow, block);
      const donation = await observe();
      assert.equal(donation.reports[0].exposure.unexplainedExposureBaseUnits, '1');
      assert.equal(donation.intakeMayResume, false);

      // Expiration of authentication cannot erase an unresolved signing attempt.
      await databases[1].pools.relayer.query(
        `INSERT INTO relayer_signing_requests(request_id,intent_hash,request_hash,caller_id,operation,
          chain_id,signer_address,transaction_nonce,transaction_type,signer_key_fingerprint,authorization_expires_at)
         VALUES('lost-response',$1,$2,'local-fixture','create_trade',31337,$3,123,2,$4,NOW()-interval '1 day')`,
        [
          `0x${'1'.repeat(64)}`,
          '2'.repeat(64),
          deployments[1].configuration.signers.relayer.toLowerCase(),
          '3'.repeat(64),
        ],
      );
      const uncertain = await observe();
      assert.equal(uncertain.reports[1].exposure.pendingUnknownTransactions, 1);
      assert.equal(uncertain.intakeMayResume, false);

      // A predecessor application's six-migration expectation cannot accept the seven-migration Oracle database.
      const { assertMigrationHistory } = require('../../shared-db/migrate');
      const temporary = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cohort-old-image-'));
      try {
        const source = path.join(root, 'oracle/src/database');
        const manifest = JSON.parse(fs.readFileSync(path.join(source, 'migrations.json'), 'utf8'));
        manifest.migrations = manifest.migrations.slice(0, -1);
        for (const migration of manifest.migrations) {
          const destination = path.join(temporary, migration.file);
          fs.mkdirSync(path.dirname(destination), { recursive: true });
          fs.copyFileSync(path.join(source, migration.file), destination);
        }
        const manifestPath = path.join(temporary, 'migrations.json');
        fs.writeFileSync(manifestPath, JSON.stringify(manifest));
        await assert.rejects(
          assertMigrationHistory({
            pool: databases[0].pools.oracle,
            serviceName: 'oracle',
            manifestPath,
          }),
          /missing from|immutable manifest|unknown/i,
        );
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }

      // Fault injection into a derived projection must prevent a financial reconciliation claim.
      await databases[0].pools.indexer.query(
        "UPDATE trade SET supplier_second_tranche=supplier_second_tranche+1 WHERE trade_id='1'",
      );
      await assert.rejects(observe(), /differs in supplier_second_tranche/);
      if (process.env.COHORT_IMAGE_EVIDENCE_PATH) {
        assert.ok(
          process.env.COHORT_ORACLE_CURRENT_IMAGE,
          'Image evidence requires the image driver',
        );
        fs.writeFileSync(
          process.env.COHORT_IMAGE_EVIDENCE_PATH,
          JSON.stringify(
            {
              schemaVersion: 'cotsel.local-cohort-image-recovery.v1',
              source: execFileSync('git', ['rev-parse', 'HEAD'], {
                cwd: root,
                encoding: 'utf8',
              }).trim(),
              recordedAt: new Date().toISOString(),
              originalContract: originalContract
                ? {
                    sourceCommit: originalContract.sourceCommit,
                    artifactSha256: originalContract.artifactSha256,
                    compilerVersion: originalContract.compilerVersion,
                  }
                : null,
              recovery,
              initial,
              postRecovery,
              negativeCases: [
                'wrong database',
                'wrong ABI',
                'unexplained token transfer',
                'expired authentication with unresolved signing',
                'unsupported migration history',
                'tampered projection',
              ],
              runtimeAcceptance: false,
              independentHumanAcceptance: false,
            },
            null,
            2,
          ) + '\n',
          { flag: 'wx' },
        );
      }
    } finally {
      for (const database of databases) await database.close();
    }
  });
});
