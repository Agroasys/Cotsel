import assert from 'node:assert/strict';
import { cachedArchiveReader } from './cohort-archive-object.mjs';
import { resolveContractCohortRollbackRecord } from './contract-cohort-resolution.mjs';
import { createContractCohortDirectory } from './contract-cohort-directory.mjs';

/** Resolve all historical source and archive bytes before producing any runtime configuration. */
export async function loadContractCohortRuntime(record, cacheDirectory, now = new Date()) {
  const readObject = cachedArchiveReader(cacheDirectory);
  const evidence = await resolveContractCohortRollbackRecord(record, { readObject, now });
  assert.equal(
    record.resumptionRequested,
    false,
    'This preparation tool cannot authorize intake resumption',
  );
  const cohorts = [];
  const abiBytes = {};
  for (const input of Object.values(record.cohorts)) {
    const manifest = JSON.parse((await readObject(input.manifest.object)).toString('utf8'));
    const configuration = JSON.parse(
      (await readObject(input.configuration.object)).toString('utf8'),
    );
    cohorts.push({ manifest, configuration });
    abiBytes[`${configuration.chainId}:${configuration.contractAddress.toLowerCase()}`] =
      await readObject(input.contractEvidence.abi.object);
  }
  return { directory: createContractCohortDirectory(cohorts), abiBytes, evidence };
}
