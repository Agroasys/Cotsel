#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { JsonRpcProvider, FallbackProvider } from 'ethers';
import { loadContractCohortRuntime } from '../lib/contract-cohort-runtime-loader.mjs';
import { materializeContractCohort } from '../lib/contract-cohort-materializer.mjs';
import { createContractCohortRoutingServer } from '../lib/contract-cohort-routing.mjs';
import { collectContractCohortExposure } from '../lib/contract-cohort-exposure.mjs';
import { assertContractCohortHistories } from '../lib/contract-cohort-history.mjs';

const json = (file) => JSON.parse(readFileSync(file, 'utf8'));

async function main() {
  const [operation, recordFile, cacheDirectory, ...args] = process.argv.slice(2);
  assert.ok(
    ['materialize', 'route', 'serve', 'observe'].includes(operation) &&
      recordFile &&
      cacheDirectory,
    'Usage: runtime.mjs <materialize|route|serve|observe> <rollback-record.json> <archive-cache> <operation arguments>',
  );
  const record = json(recordFile);
  const runtime = await loadContractCohortRuntime(record, path.resolve(cacheDirectory));
  if (operation === 'route') {
    assert.equal(args.length, 3, 'Route requires chain ID, original contract address and trade ID');
    process.stdout.write(
      JSON.stringify(
        runtime.directory.routeExistingTrade({
          chainId: Number(args[0]),
          contractAddress: args[1],
          tradeId: args[2],
        }),
      ) + '\n',
    );
    return;
  }
  if (operation === 'materialize') {
    assert.equal(
      record.resumptionRequested,
      false,
      'Runtime preparation cannot authorize intake resumption',
    );
    assert.equal(
      args.length,
      4,
      'Materialize requires candidate ID, pinned checkout, approved profile and new private output directory',
    );
    const cohort = runtime.directory.cohorts.find(
      (entry) => entry.manifest.candidateId === args[0],
    );
    assert.ok(cohort, 'Candidate does not belong to the resolved pair');
    const result = materializeContractCohort(cohort, {
      checkout: path.resolve(args[1]),
      envFile: path.resolve(args[2]),
      outputDirectory: path.resolve(args[3]),
      abiBytes: runtime.abiBytes[cohort.key],
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  if (operation === 'serve') {
    assert.equal(args.length, 1, 'Serve requires one loopback listener port');
    const port = Number(args[0]);
    assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Listener port is invalid');
    const server = createContractCohortRoutingServer(runtime.directory);
    server.listen(port, '127.0.0.1', () =>
      process.stdout.write(`Read-only cohort discovery listening on loopback port ${port}\n`),
    );
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
    return;
  }
  assert.equal(
    args.length,
    3,
    'Observe requires connection references JSON, RPC URL environment variable name and new private output directory',
  );
  const connectionReferences = json(args[0]);
  const urls = JSON.parse(process.env[args[1]] ?? 'null');
  assert.ok(
    Array.isArray(urls) && urls.length > 0 && urls.every((url) => typeof url === 'string'),
    'RPC environment variable must contain approved URL JSON',
  );
  const rpcProviders = urls.map((url) => new JsonRpcProvider(url));
  const provider = new FallbackProvider(rpcProviders);
  const connections = {};
  try {
    for (const cohort of runtime.directory.cohorts) {
      const reference = connectionReferences[cohort.key];
      assert.ok(
        reference?.checkout && reference.databases,
        'Each cohort requires pinned source and per-service connection references',
      );
      connections[cohort.key] = {};
      for (const component of Object.keys(cohort.configuration.databases)) {
        const key = reference.databases[component];
        assert.match(
          key ?? '',
          /^[A-Z][A-Z0-9_]*$/,
          'Connections must reference environment variable names',
        );
        const url = new URL(process.env[key] ?? '');
        assert.ok(
          ['postgres:', 'postgresql:'].includes(url.protocol),
          'Observation requires PostgreSQL',
        );
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
          assert.equal(
            url.searchParams.get('sslmode'),
            'verify-full',
            'Remote observation requires verified PostgreSQL TLS',
          );
        url.searchParams.set(
          'options',
          `-c app.service_name=${component} -c default_transaction_read_only=on`,
        );
        connections[cohort.key][component] = new Pool({
          connectionString: url.toString(),
          max: 1,
          connectionTimeoutMillis: 5000,
        });
      }
      await assertContractCohortHistories(
        cohort,
        path.resolve(reference.checkout),
        connections[cohort.key],
      );
    }
    const observations = await collectContractCohortExposure(runtime.directory, {
      provider,
      connections,
      abiBytes: runtime.abiBytes,
    });
    for (const cohort of runtime.directory.cohorts)
      await assertContractCohortHistories(
        cohort,
        path.resolve(connectionReferences[cohort.key].checkout),
        connections[cohort.key],
      );
    const output = path.resolve(args[2]);
    mkdirSync(output, { recursive: false, mode: 0o700 });
    writeFileSync(
      path.join(output, 'observations.json'),
      JSON.stringify(observations, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
    for (const report of observations.reports) {
      const cohort = runtime.directory.cohorts.find((entry) => entry.key === report.cohortKey);
      writeFileSync(
        path.join(output, `${cohort.configuration.namespace}.exposure.json`),
        JSON.stringify(report.exposure, null, 2) + '\n',
        { flag: 'wx', mode: 0o600 },
      );
    }
    process.stdout.write(
      JSON.stringify({
        outputDirectory: output,
        reports: observations.reports.length,
        runtimeAcceptance: false,
        intakeMayResume: false,
      }) + '\n',
    );
  } finally {
    await Promise.all(
      Object.values(connections).flatMap((pools) => Object.values(pools).map((pool) => pool.end())),
    );
    provider.destroy();
    rpcProviders.forEach((rpc) => rpc.destroy());
  }
}

main().catch(() => {
  // Connection and RPC exceptions can contain credentials. Keep the public diagnostic bounded.
  process.stderr.write(
    'Cohort preparation or observation failed. Keep intake stopped; inspect the approved inputs and source-specific checks.\n',
  );
  process.exitCode = 1;
});
