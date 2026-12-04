import assert from 'node:assert/strict';
import { candidateIdentityDigest } from './release-candidate-manifest.mjs';
import { validateCohortConfiguration } from './contract-cohort-candidate.mjs';

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

export function cohortKey(chainId, contractAddress) {
  assert.ok(Number.isSafeInteger(chainId) && chainId > 0, 'A chain ID is required');
  assert.match(contractAddress, /^0x[0-9a-fA-F]{40}$/, 'A contract address is required');
  assert.doesNotMatch(contractAddress, /^0x0{40}$/);
  return `${chainId}:${contractAddress.toLowerCase()}`;
}

/** Original funded identity is mandatory. There is deliberately no trade-number-only fallback. */
export function createContractCohortDirectory(cohorts) {
  assert.ok(
    Array.isArray(cohorts) && cohorts.length >= 2,
    'At least two isolated cohorts are required',
  );
  const entries = new Map();
  const isolated = new Set();
  for (const input of cohorts) {
    const { manifest, configuration } = structuredClone(input);
    validateCohortConfiguration(configuration, manifest);
    const key = cohortKey(configuration.chainId, configuration.contractAddress);
    assert.ok(!entries.has(key), 'A contract cohort is duplicated');
    for (const identity of [
      configuration.namespace,
      manifest.candidateId,
      ...Object.values(configuration.databases),
      ...Object.values(configuration.endpoints).map((url) => new URL(url).origin),
      ...Object.values(configuration.signers).map((address) => address.toLowerCase()),
    ]) {
      assert.ok(
        !isolated.has(identity),
        'Cohort storage, origin, signer or candidate identity is shared',
      );
      isolated.add(identity);
    }
    entries.set(
      key,
      freeze({
        key,
        manifest,
        configuration,
        candidateIdentitySha256: candidateIdentityDigest(manifest),
      }),
    );
  }
  return Object.freeze({
    cohorts: Object.freeze([...entries.values()]),
    routeExistingTrade({ chainId, contractAddress, tradeId }) {
      assert.equal(typeof tradeId, 'string', 'Trade identity must be a canonical string');
      assert.match(tradeId, /^(0|[1-9][0-9]*)$/);
      assert.ok(BigInt(tradeId) < 2n ** 256n, 'Trade identity exceeds uint256');
      const cohort = entries.get(cohortKey(chainId, contractAddress));
      assert.ok(cohort && !cohort.configuration.retired, 'Original contract cohort is unavailable');
      return freeze({
        cohortKey: cohort.key,
        candidateId: cohort.manifest.candidateId,
        tradeId,
        chainId,
        contractAddress: cohort.configuration.contractAddress,
        abiSha256: cohort.manifest.contract.abiSha256,
        endpoints: { ...cohort.configuration.endpoints },
      });
    },
    routeNewTrade() {
      throw new Error('New intake remains stopped pending candidate-bound operational acceptance');
    },
  });
}
