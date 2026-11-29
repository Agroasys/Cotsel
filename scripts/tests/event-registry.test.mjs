// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  compatibilityProblems,
  emittedNotificationTypes,
  openApiSchemaText,
  registryProblems,
} from '../lib/event-registry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cotsel-event-registry-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** Copies the paths the registry check reads into a scratch root. */
function copyRoot() {
  const target = fs.mkdtempSync(path.join(scratch, 'root-'));
  for (const relative of [
    'docs/api/events',
    'docs/api/cotsel-settlement-provider.openapi.yml',
    'docs/api/fixtures/cotsel-settlement-callback.v1.json',
    'oracle/src',
    'reconciliation/src',
    'indexer/src',
    'notifications/src/envelope.ts',
    'gateway/src/core/settlementCallbackEnvelope.ts',
  ]) {
    fs.cpSync(path.join(ROOT, relative), path.join(target, relative), { recursive: true });
  }
  return target;
}

const base = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: { type: 'string' },
    status: { type: 'string', enum: ['open', 'closed'] },
  },
};

test('the checked-in registry is valid and matches the emitted notification types', () => {
  assert.deepEqual(registryProblems(ROOT), []);
});

test('narrower producer output remains compatible with existing consumers', () => {
  const next = structuredClone(base);
  next.required.push('status');
  next.properties.status.enum = ['open'];
  next.properties.id.minLength = 1;
  assert.deepEqual(compatibilityProblems(base, next), []);
  assert.deepEqual(compatibilityProblems({ type: 'object' }, base), []);
  assert.deepEqual(compatibilityProblems({ type: ['string', 'null'] }, { type: 'string' }), []);
  assert.deepEqual(compatibilityProblems({ type: 'number' }, { type: 'integer' }), []);
  assert.deepEqual(
    compatibilityProblems({ type: 'string', enum: ['a', 'b'] }, { type: 'string', const: 'a' }),
    [],
  );
});

test('breaking changes are reported', () => {
  const cases = [
    [(s) => (s.required = []), /id is no longer required/],
    [(s) => s.properties.status.enum.push('archived'), /enum value "archived" is newly emitted/],
    [(s) => (s.properties.id.type = ['string', 'null']), /type null is newly emitted/],
    [(s) => delete s.properties.id.type, /type constraint removed/],
    [(s) => delete s.properties.status.enum, /enum or const constraint removed/],
    [(s) => (s.properties.note = { type: 'string' }), /note: property added to a closed object/],
    [(s) => (s.additionalProperties = true), /additional properties are newly allowed/],
  ];
  for (const [mutate, problem] of cases) {
    const next = structuredClone(base);
    mutate(next);
    assert.match(compatibilityProblems(base, next).join('\n'), problem);
  }
  for (const [keyword, value] of [
    ['minLength', 3],
    ['pattern', '^[a-z]+$'],
    ['format', 'uuid'],
  ]) {
    const previous = { type: 'string', [keyword]: value };
    assert.match(
      compatibilityProblems(previous, { type: 'string' }).join('\n'),
      new RegExp(`${keyword} removed or changed`),
    );
  }
  assert.match(compatibilityProblems({ const: 'a' }, { const: 'b' }).join('\n'), /newly emitted/);
  assert.match(
    compatibilityProblems({ type: 'integer' }, { type: 'number' }).join('\n'),
    /newly emitted/,
  );
  assert.match(
    compatibilityProblems({ type: 'array', items: { type: 'string' } }, { type: 'array' }).join(
      '\n',
    ),
    /type constraint removed/,
  );
});

test('nested closed objects and typed additional properties protect old consumers', () => {
  const previous = {
    type: 'object',
    properties: { correlation: base },
    additionalProperties: false,
  };
  const next = structuredClone(previous);
  next.properties.correlation.properties.trace = { type: 'string' };
  assert.match(
    compatibilityProblems(previous, next).join('\n'),
    /correlation.trace: property added/,
  );
  const typed = { type: 'object', additionalProperties: { type: 'string' } };
  assert.match(
    compatibilityProblems(typed, { type: 'object' }).join('\n'),
    /type constraint removed/,
  );
  assert.match(
    compatibilityProblems(typed, {
      type: 'object',
      properties: { amount: { type: 'number' } },
      additionalProperties: false,
    }).join('\n'),
    /type number is newly emitted/,
  );
  assert.deepEqual(
    compatibilityProblems(typed, { type: 'object', additionalProperties: false }),
    [],
  );
  assert.deepEqual(compatibilityProblems(base, false), []);
  assert.match(compatibilityProblems(false, base).join('\n'), /rejecting schema widened/);
  assert.match(compatibilityProblems(base, true).join('\n'), /type constraint removed/);
});

test('a published schema cannot change in place', () => {
  const root = copyRoot();
  const file = path.join(root, 'docs/api/events/notification-event.v1.schema.json');
  const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
  schema.properties.note = { type: 'string' };
  fs.writeFileSync(file, JSON.stringify(schema));
  assert.match(registryProblems(root).join('\n'), /published schema changed/);
});

test('a new version must be compatible with the previous one', () => {
  const root = copyRoot();
  const directory = path.join(root, 'docs/api/events');
  const registry = JSON.parse(fs.readFileSync(path.join(directory, 'registry.json'), 'utf8'));
  const v2 = JSON.parse(
    fs.readFileSync(path.join(directory, 'notification-event.v1.schema.json'), 'utf8'),
  );
  delete v2.properties.dedupKey;
  v2.required = v2.required.filter((name) => name !== 'dedupKey');
  fs.writeFileSync(path.join(directory, 'notification-event.v2.schema.json'), JSON.stringify(v2));
  registry.events.push({
    ...registry.events[0],
    version: 'v2',
    schema: 'notification-event.v2.schema.json',
    status: 'draft',
  });
  fs.writeFileSync(path.join(directory, 'registry.json'), JSON.stringify(registry));
  assert.match(
    registryProblems(root).join('\n'),
    /v2 breaks v1: \$: dedupKey is no longer required/,
  );
});

test('the callback contract digest covers referenced schemas', () => {
  const root = copyRoot();
  const file = path.join(root, 'docs/api/cotsel-settlement-provider.openapi.yml');
  const yaml = fs.readFileSync(file, 'utf8');
  const blocks = [
    ...openApiSchemaText(yaml, 'CotselSettlementCallbackV1').matchAll(/^ {4}(\w+):/gmu),
  ];
  assert.ok(blocks.map((match) => match[1]).includes('SettlementObservedAmountsV1'));
  fs.writeFileSync(
    file,
    yaml.replace(
      /( {4}SettlementObservedAmountsV1:\n)/u,
      '$1      description: changed without a new version\n',
    ),
  );
  assert.match(
    registryProblems(root).join('\n'),
    /cotsel.settlement-callback.v1: published schema changed/,
  );
});

test('notification types are read from notify and raise call sites, including constants', () => {
  const source = `
    const eventType = failed ? 'ORACLE_A_FAILED' : 'ORACLE_A_EXHAUSTED';
    await this.notifier.notify({ source: 'oracle', type: eventType, severity: 'critical' });
    await this.raise({ type: gap ? 'RECONCILIATION_GAP' : 'RECONCILIATION_DRIFT' });
    // Any upper-case type literal in a notifying file counts, so the check errs towards flagging.
    const config = { type: 'NOT_AN_EVENT_ENV_NAME' };
  `;
  assert.deepEqual([...emittedNotificationTypes(source)].sort(), [
    'NOT_AN_EVENT_ENV_NAME',
    'ORACLE_A_EXHAUSTED',
    'ORACLE_A_FAILED',
    'RECONCILIATION_DRIFT',
    'RECONCILIATION_GAP',
  ]);
  assert.equal(emittedNotificationTypes("const x = { type: 'X_Y' };").size, 0);
});

test('an emitted but unregistered notification type fails the check', () => {
  const root = copyRoot();
  const file = path.join(root, 'indexer/src/alerts.ts');
  fs.appendFileSync(
    file,
    "\nexport async function extra(n) { await n.notify({ type: 'INDEXER_NEW_ALERT' }); }\n",
  );
  assert.match(
    registryProblems(root).join('\n'),
    /INDEXER_NEW_ALERT is emitted but not registered/,
  );
});

test('a notification type may stop being emitted while its published schema remains frozen', () => {
  const root = copyRoot();
  const file = path.join(root, 'indexer/src/alerts.ts');
  const schema = JSON.parse(
    fs.readFileSync(path.join(root, 'docs/api/events/notification-event.v1.schema.json'), 'utf8'),
  );
  const replacement = schema.properties.type.enum.find((value) => value.startsWith('ORACLE_'));
  const source = fs.readFileSync(file, 'utf8');
  assert.ok(source.includes('INDEXER_POISON_LOG'));
  fs.writeFileSync(file, source.replaceAll('INDEXER_POISON_LOG', replacement));
  assert.deepEqual(registryProblems(root), []);
});

test('the producer library lists exactly the registered notification types', () => {
  const root = copyRoot();
  const file = path.join(root, 'notifications/src/envelope.ts');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace("  'INDEXER_POISON_LOG',\n", ''));
  assert.match(
    registryProblems(root).join('\n'),
    /REGISTERED_NOTIFICATION_TYPES differs from the registry/,
  );
});

test('every registered notification type produces a schema-valid envelope', () => {
  // ajv is a gateway dependency; there is no root copy.
  const requireFromGateway = createRequire(path.join(ROOT, 'gateway/package.json'));
  const Ajv2020 = requireFromGateway('ajv/dist/2020').default;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addFormat(
    'date-time',
    (value) => !Number.isNaN(Date.parse(value)) && /T.*(Z|[+-]\d\d:\d\d)$/u.test(value),
  );
  const read = (file) =>
    JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/api/events', file), 'utf8'));
  const validateEnvelope = ajv.compile(read('envelope.v1.schema.json'));
  const validatePayload = ajv.compile(read('notification-event.v1.schema.json'));
  const { buildNotificationEnvelope, REGISTERED_NOTIFICATION_TYPES } = createRequire(
    import.meta.url,
  )(path.join(ROOT, 'notifications/dist/index.js'));

  const sources = { INDEXER: 'indexer', ORACLE: 'oracle', RECONCILIATION: 'reconciliation' };
  for (const type of REGISTERED_NOTIFICATION_TYPES) {
    const event = {
      source: sources[type.split('_')[0]],
      type,
      severity: 'critical',
      dedupKey: `${type.toLowerCase()}:1`,
      message: 'contract test',
      correlation: { tradeId: '42' },
      metadata: { count: 1 },
    };
    const envelope = buildNotificationEnvelope(event, { eventId: 'evt-1' });
    assert.ok(validateEnvelope(envelope), `${type}: ${ajv.errorsText(validateEnvelope.errors)}`);
    assert.ok(
      validatePayload(envelope.payload),
      `${type}: ${ajv.errorsText(validatePayload.errors)}`,
    );
    assert.equal(envelope.settlementId, '42');
    assert.equal(envelope.orderingKey, event.dedupKey);
  }
  const unlinked = buildNotificationEnvelope({
    source: 'indexer',
    type: 'INDEXER_POISON_LOG',
    severity: 'critical',
    dedupKey: 'indexer:poison:startup-blocked',
    message: 'startup blocked',
    correlation: {},
  });
  assert.equal(unlinked.settlementId, null);
  assert.ok(validateEnvelope(unlinked), ajv.errorsText(validateEnvelope.errors));
});

test('a file that only enqueues an unregistered type fails the check', () => {
  const root = copyRoot();
  fs.writeFileSync(
    path.join(root, 'oracle/src/rogue-enqueue.ts'),
    "export const raise = (o: { enqueue(e: unknown): void }) => o.enqueue({ type: 'ROGUE_UNREGISTERED' });\n",
  );
  assert.match(registryProblems(root).join('\n'), /ROGUE_UNREGISTERED/);
});

test('the callback builder wraps the frozen v1 payload in a schema-valid registered envelope', async () => {
  const requireFromGateway = createRequire(path.join(ROOT, 'gateway/package.json'));
  const ts = requireFromGateway('typescript');
  const source = fs.readFileSync(
    path.join(ROOT, 'gateway/src/core/settlementCallbackEnvelope.ts'),
    'utf8',
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022 },
  }).outputText;
  const { buildSettlementCallbackEnvelope, SETTLEMENT_CALLBACK_EVENT } = await import(
    `data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`
  );
  const fixture = JSON.parse(
    fs.readFileSync(
      path.join(ROOT, 'docs/api/fixtures/cotsel-settlement-callback.v1.json'),
      'utf8',
    ),
  );
  const registry = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'docs/api/events/registry.json'), 'utf8'),
  );
  const contract = registry.contracts.find((entry) => entry.id === fixture.contractVersion);
  assert.deepEqual(SETTLEMENT_CALLBACK_EVENT, contract.envelope);
  const Ajv2020 = requireFromGateway('ajv/dist/2020').default;
  const ajv = new Ajv2020({ strict: false });
  ajv.addFormat('date-time', (value) => !Number.isNaN(Date.parse(value)));
  const validate = ajv.compile(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/api/events/envelope.v1.schema.json'), 'utf8')),
  );
  const envelope = buildSettlementCallbackEnvelope(fixture, fixture.eventId);
  assert.ok(validate(envelope), ajv.errorsText(validate.errors));
  assert.deepEqual(envelope.payload, fixture);
  assert.equal(envelope.orderingKey, fixture.tradeId);
  assert.throws(
    () =>
      buildSettlementCallbackEnvelope(
        { ...fixture, contractVersion: 'unregistered.v1' },
        fixture.eventId,
      ),
    /unregistered/,
  );
  assert.throws(() => buildSettlementCallbackEnvelope(fixture, 'different-event'), /Invalid/);
});

test('an unregistered callback envelope fails the release check', () => {
  const root = copyRoot();
  const file = path.join(root, 'gateway/src/core/settlementCallbackEnvelope.ts');
  fs.writeFileSync(
    file,
    fs
      .readFileSync(file, 'utf8')
      .replace("type: 'cotsel.settlement-callback'", "type: 'unregistered.callback'"),
  );
  assert.match(registryProblems(root).join('\n'), /producer envelope differs from the registry/);
});

test('all four reconciliation intent kinds use the registered envelope and payload', async () => {
  const requireFromGateway = createRequire(path.join(ROOT, 'gateway/package.json'));
  const ts = requireFromGateway('typescript');
  const source = fs.readFileSync(
    path.join(ROOT, 'reconciliation/src/core/runAlertEnvelope.ts'),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022 },
  });
  const { buildRunAlertEnvelope, RUN_ALERT_INTENT_EVENT } = await import(
    `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
  );
  const read = (file) =>
    JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/api/events', file), 'utf8'));
  const entry = read('registry.json').events.find(
    ({ type }) => type === RUN_ALERT_INTENT_EVENT.type,
  );
  assert.ok(entry, 'the producer event must be registered');
  assert.equal(entry.version, RUN_ALERT_INTENT_EVENT.version);
  assert.deepEqual(entry.producers, [RUN_ALERT_INTENT_EVENT.producer]);
  assert.equal(entry.outbox, RUN_ALERT_INTENT_EVENT.outbox);
  const Ajv2020 = requireFromGateway('ajv/dist/2020').default;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addFormat('date-time', (value) => !Number.isNaN(Date.parse(value)));
  const validateEnvelope = ajv.compile(read('envelope.v1.schema.json'));
  const schema = read(entry.schema);
  const validatePayload = ajv.compile(schema);
  const runKey = 'reconciliation-run';
  const tradeId = '42';
  const occurredAt = new Date('2026-11-29T12:00:00.000Z');
  const eventId = '57dbfd58-b3bf-43b2-91c3-89ad8cee2e85';
  const cases = {
    CRITICAL_DRIFT: {
      runKey,
      finding: {
        tradeId,
        severity: 'CRITICAL',
        mismatchCode: 'STATUS_MISMATCH',
        comparedField: 'status',
        onchainValue: '1',
        indexedValue: '2',
        details: {},
      },
    },
    COVERAGE_BACKLOG: {
      runKey,
      reason: 'uncovered tail',
      uncoveredTail: '2',
      chainTradeCounter: '44',
      boundaryBlock: 8,
    },
    TRADE_CONTAINED: {
      runKey,
      tradeId,
      incidentReference: 'incident',
      state: 'CONTAINED',
      qualifyingCodes: ['STATUS_MISMATCH'],
      openedRunKey: runKey,
      openedAt: occurredAt.toISOString(),
      observationCount: 1,
      findingDigests: ['digest'],
      rulesVersion: 'v1',
      rulesDigest: 'rules-digest',
    },
    TRADE_PAUSE_UNCONFIRMED: {
      runKey,
      tradeId,
      incidentReference: 'incident',
      observedAtBlock: 8,
      readError: null,
    },
  };
  assert.deepEqual(schema.properties.kind.enum, Object.keys(cases));
  for (const [kind, payload] of Object.entries(cases)) {
    const envelope = buildRunAlertEnvelope(runKey, { kind, payload }, eventId, occurredAt);
    assert.ok(validateEnvelope(envelope), `${kind}: ${ajv.errorsText(validateEnvelope.errors)}`);
    assert.ok(
      validatePayload(envelope.payload),
      `${kind}: ${ajv.errorsText(validatePayload.errors)}`,
    );
    assert.deepEqual(envelope.payload, { runKey, kind, payload });
    assert.equal(envelope.eventId, eventId);
    assert.equal(envelope.occurredAt, '2026-11-29T12:00:00.000Z');
    const isBacklog = kind === 'COVERAGE_BACKLOG';
    assert.equal(envelope.settlementId, isBacklog ? null : '42');
    assert.equal(
      envelope.orderingKey,
      isBacklog ? 'reconciliation:run:reconciliation-run' : 'reconciliation:trade:42',
    );
  }
  assert.equal(
    validatePayload({ runKey, kind: 'TRADE_CONTAINED', payload: cases.COVERAGE_BACKLOG }),
    false,
  );
  assert.throws(
    () => buildRunAlertEnvelope(runKey, { kind: 'UNREGISTERED' }, eventId, occurredAt),
    /Unregistered reconciliation alert intent/,
  );
  const next = structuredClone(schema);
  delete next.oneOf[0].properties.payload.additionalProperties;
  assert.match(compatibilityProblems(schema, next).join('\n'), /oneOf removed or changed/);
});
