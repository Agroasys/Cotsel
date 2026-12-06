import assert from 'node:assert/strict';
import { observeRecoveryModule } from './recovery-module-evidence.mjs';
import { Contract, getAddress } from 'ethers';
import { COHORT_TRADE_STATES as STATUS } from './contract-cohort-protocol.mjs';
import { sha256Bytes } from './cohort-archive-object.mjs';
import {
  readContractCohortDatabases,
  cohortObservationDigest,
} from './contract-cohort-observations.mjs';

const HASH = /^0x[0-9a-f]{64}$/;

async function assertFinalTransaction(provider, hash, block, expected) {
  if (typeof hash !== 'string' || !HASH.test(hash)) return false;
  const receipt = await provider.getTransactionReceipt(hash);
  if (!receipt || receipt.blockNumber > block.number || ![0, 1].includes(Number(receipt.status)))
    return false;
  const canonical = await provider.getBlock(receipt.blockNumber);
  if (canonical?.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()) return false;
  const transaction = await provider.getTransaction(hash);
  return (
    transaction &&
    Number(transaction.chainId) === expected.chainId &&
    transaction.from.toLowerCase() === expected.signer.toLowerCase() &&
    transaction.to?.toLowerCase() === expected.to.toLowerCase() &&
    (expected.nonce === undefined || String(transaction.nonce) === String(expected.nonce))
  );
}

async function unresolvedTransactions(provider, cohort, snapshot, block) {
  const pending = new Set();
  const final = new Map();
  const reconciled = new Set();
  async function observe(identity, hash, resolved = false, expected) {
    const key = JSON.stringify({ hash, expected });
    if (resolved && hash && !final.has(key))
      final.set(key, await assertFinalTransaction(provider, hash, block, expected));
    if (!resolved || !hash || !final.get(key)) pending.add(hash ? `transaction:${hash}` : identity);
    else reconciled.add(hash);
  }
  for (const row of snapshot.gateway.outcomes) {
    assert.equal(
      row.chain_id,
      String(cohort.configuration.chainId),
      'Gateway outcome chain differs',
    );
    assert.equal(
      row.signer_address.toLowerCase(),
      cohort.configuration.signers.relayer.toLowerCase(),
      'Gateway outcome signer differs',
    );
    assert.ok(
      [cohort.configuration.contractAddress, cohort.configuration.tokenAddress].some(
        (address) => address.toLowerCase() === row.destination_address.toLowerCase(),
      ),
      'Gateway outcome targets another cohort',
    );
    await observe(
      `gateway:${row.transaction_hash}`,
      row.transaction_hash,
      ['confirmed', 'reverted'].includes(row.outcome_status),
      {
        chainId: cohort.configuration.chainId,
        signer: row.signer_address,
        nonce: row.nonce,
        to: row.destination_address,
      },
    );
  }
  for (const row of snapshot.gateway.nonces) {
    assert.equal(row.chain_id, String(cohort.configuration.chainId), 'Gateway nonce chain differs');
    const outcome = snapshot.gateway.outcomes.find(
      (outcome) => outcome.transaction_hash === row.transaction_hash,
    );
    await observe(
      `nonce:${row.signer_address}:${row.nonce}`,
      row.transaction_hash,
      reconciled.has(row.transaction_hash),
      {
        chainId: cohort.configuration.chainId,
        signer: row.signer_address,
        nonce: row.nonce,
        to: outcome?.destination_address,
      },
    );
  }
  for (const row of snapshot.gateway.commands)
    await observe(`command:${row.handoff_id}`, row.tx_hash);
  for (const row of snapshot.oracle.dispatches) {
    assert.equal(
      row.dispatch_signer_scope,
      `${cohort.configuration.chainId}:${cohort.configuration.signers.oracle.toLowerCase()}`,
      'Oracle dispatch belongs to another cohort signer',
    );
    await observe(
      `oracle:${row.idempotency_key}`,
      row.tx_hash,
      Boolean(row.dispatch_finality_evidence),
      {
        chainId: cohort.configuration.chainId,
        signer: cohort.configuration.signers.oracle,
        to: cohort.configuration.contractAddress,
      },
    );
  }
  for (const row of snapshot.relayer.requests) {
    assert.equal(
      row.chain_id,
      String(cohort.configuration.chainId),
      'Relayer request chain differs',
    );
    assert.equal(
      row.signer_address,
      cohort.configuration.signers.relayer.toLowerCase(),
      'Relayer request belongs to another cohort signer',
    );
    await observe(
      `relayer:${row.request_id}`,
      row.transaction_hash,
      row.outcome === 'signed' && reconciled.has(row.transaction_hash),
      {
        chainId: cohort.configuration.chainId,
        signer: row.signer_address,
        nonce: row.transaction_nonce,
        to:
          row.operation === 'wallet_usdc_transfer'
            ? cohort.configuration.tokenAddress
            : cohort.configuration.contractAddress,
      },
    );
  }
  return pending.size;
}

async function observeCohort(provider, cohort, abiBytes, snapshot, block, maxTrades) {
  const { manifest, configuration } = cohort;
  assert.equal(
    configuration.schemaVersion,
    'cotsel.isolated-contract-cohort.v2',
    'Runtime observation requires a token-bound incident configuration',
  );
  assert.equal(
    sha256Bytes(abiBytes),
    manifest.contract.abiSha256,
    'Observed ABI bytes differ from the candidate',
  );
  const bytecode = await provider.getCode(configuration.contractAddress, block.number);
  assert.notEqual(bytecode, '0x', 'Cohort contract has no deployed bytecode');
  assert.equal(
    sha256Bytes(bytecode),
    manifest.contract.deployedBytecodeSha256,
    'Observed contract bytecode differs from the candidate',
  );
  assert.equal(snapshot.indexer.checkpoint.length, 1, 'Indexer has no unique checkpoint');
  const checkpoint = snapshot.indexer.checkpoint[0];
  assert.equal(
    Number(checkpoint.height),
    block.number,
    'Indexer projection is not at the common finalized observation block',
  );
  assert.equal(
    checkpoint.hash.toLowerCase(),
    block.hash.toLowerCase(),
    'Indexer checkpoint belongs to another chain or fork',
  );
  const escrow = new Contract(
    configuration.contractAddress,
    JSON.parse(abiBytes.toString('utf8')),
    provider,
  );
  const options = { blockTag: block.number };
  await observeRecoveryModule(provider, escrow, manifest, block.number);
  assert.equal(
    getAddress(await escrow.oracleAddress(options)),
    getAddress(configuration.signers.oracle),
    'Observed Oracle role differs',
  );
  assert.equal(
    await escrow.isRelayer(configuration.signers.relayer, options),
    true,
    'Observed relayer role differs',
  );
  const count = BigInt(await escrow.tradeCounter(options));
  assert.ok(
    count <= BigInt(maxTrades),
    'Trade inventory exceeds the explicit observation bound; use a reviewed larger bound',
  );
  assert.equal(
    BigInt(snapshot.indexer.trades.length),
    count,
    'Indexed trade inventory is incomplete or contains unexpected trades',
  );
  assert.equal(
    BigInt(snapshot.indexer.fundingEvents.length),
    count,
    'Original trade funding evidence is incomplete or duplicated',
  );
  let liabilities = BigInt(await escrow.totalClaimableUsdc(options));
  let activeTradeCount = 0;
  for (let id = 0n; id < count; id++) {
    const trade = await escrow.trades(id, options);
    const indexed = snapshot.indexer.trades[Number(id)];
    const creation = snapshot.indexer.fundingEvents[Number(id)];
    assert.equal(creation.trade_id, String(id), 'Original funding identity is missing');
    const receipt = await provider.getTransactionReceipt(creation.tx_hash);
    assert.ok(
      receipt &&
        Number(receipt.status) === 1 &&
        receipt.blockNumber === Number(creation.block_number) &&
        receipt.blockNumber <= block.number,
      'Original funding receipt is unavailable at the observation block',
    );
    assert.equal(
      (await provider.getBlock(receipt.blockNumber))?.hash?.toLowerCase(),
      receipt.blockHash.toLowerCase(),
      'Original funding receipt is noncanonical',
    );
    const log = receipt.logs.find((entry) => entry.index === Number(creation.log_index));
    assert.equal(
      log?.address.toLowerCase(),
      configuration.contractAddress.toLowerCase(),
      'Original funding event belongs to another contract cohort',
    );
    const event = escrow.interface.parseLog(log);
    assert.ok(
      event?.name === 'TradeLocked' && String(event.args[0]) === String(id),
      'Original funding event does not identify this trade',
    );
    assert.equal(
      indexed.trade_id,
      String(id),
      'Indexed trade IDs overlap or omit a contract-allocated trade',
    );
    for (const [key, expected] of Object.entries({
      status: STATUS[Number(trade.status)],
      buyer: trade.buyerAddress.toLowerCase(),
      supplier: trade.supplierAddress.toLowerCase(),
      total_amount_locked: String(trade.totalAmountLocked),
      logistics_amount: String(trade.logisticsAmount),
      platform_fees_amount: String(trade.platformFeesAmount),
      supplier_first_tranche: String(trade.supplierFirstTranche),
      supplier_second_tranche: String(trade.supplierSecondTranche),
      ricardian_hash: trade.ricardianHash.toLowerCase(),
    })) {
      assert.equal(
        typeof indexed[key] === 'string' ? indexed[key].toLowerCase() : indexed[key],
        typeof expected === 'string' ? expected.toLowerCase() : expected,
        `Indexed trade ${id} differs in ${key}`,
      );
    }
    if (Number(trade.status) !== 4) activeTradeCount++;
    liabilities += BigInt(await escrow.buyerRefundableAmount(id, options));
  }
  const tokenAddress = await escrow.usdcToken(options);
  assert.equal(
    getAddress(tokenAddress),
    getAddress(configuration.tokenAddress),
    'Observed USDC token differs from the original cohort',
  );
  const token = new Contract(
    tokenAddress,
    ['function balanceOf(address) view returns(uint256)'],
    provider,
  );
  const balance = BigInt(await token.balanceOf(configuration.contractAddress, options));
  const unexplained = balance >= liabilities ? balance - liabilities : liabilities - balance;
  const pendingUnknownTransactions = await unresolvedTransactions(
    provider,
    cohort,
    snapshot,
    block,
  );
  return {
    schemaVersion: 'cotsel.cohort-exposure.v1',
    candidateIdentitySha256: cohort.candidateIdentitySha256,
    chainId: configuration.chainId,
    contractAddress: configuration.contractAddress,
    asOfBlock: block.number,
    asOfBlockHash: block.hash.toLowerCase(),
    observedAt: new Date().toISOString(),
    activeTradeCount,
    pendingUnknownTransactions,
    usdcExposureBaseUnits: String(liabilities),
    balanceBaseUnits: String(balance),
    liabilitiesBaseUnits: String(liabilities),
    unexplainedExposureBaseUnits: String(unexplained),
  };
}

/** Collect actual chain and isolated database state. Caller-provided exposure totals are never accepted. */
export async function collectContractCohortExposure(
  directory,
  { provider, connections, abiBytes, maxTrades = 10_000 },
) {
  assert.ok(
    Number.isSafeInteger(maxTrades) && maxTrades > 0 && maxTrades <= 1_000_000,
    'An explicit bounded trade inventory is required',
  );
  const network = await provider.getNetwork();
  const block = await provider.getBlock('finalized');
  assert.ok(block?.hash && Number.isSafeInteger(block.number), 'A finalized block is required');
  const reports = [];
  const snapshots = new Map();
  for (const cohort of directory.cohorts)
    snapshots.set(cohort.key, await readContractCohortDatabases(cohort, connections[cohort.key]));
  for (const cohort of directory.cohorts) {
    assert.equal(
      Number(network.chainId),
      cohort.configuration.chainId,
      'RPC chain differs from cohort',
    );
    assert.ok(
      block.number >= cohort.manifest.contract.deploymentBlock,
      'Cohort was not deployed at the finalized observation block',
    );
    const before = snapshots.get(cohort.key);
    const exposure = await observeCohort(
      provider,
      cohort,
      abiBytes[cohort.key],
      before,
      block,
      maxTrades,
    );
    reports.push({
      cohortKey: cohort.key,
      exposure,
      observationSha256: cohortObservationDigest(before),
    });
  }
  for (const cohort of directory.cohorts) {
    const after = await readContractCohortDatabases(cohort, connections[cohort.key]);
    assert.equal(
      cohortObservationDigest(snapshots.get(cohort.key)),
      cohortObservationDigest(after),
      'Cohort state changed during observation; hold intake and recollect',
    );
  }
  assert.equal(
    (await provider.getBlock(block.number))?.hash?.toLowerCase(),
    block.hash.toLowerCase(),
    'Observation block became noncanonical',
  );
  return {
    schemaVersion: 'cotsel.cohort-observation.v1',
    asOfBlock: block.number,
    asOfBlockHash: block.hash.toLowerCase(),
    reports,
    intakeMayResume: false,
    runtimeAcceptance: false,
  };
}
