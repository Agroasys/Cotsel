import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  assertDeploymentStage,
  assertRelayerSecretsPlan,
  assertFullRuntimeCounts,
} from './runtime-deployment-stage.mjs';

const services = [
  'gateway',
  'indexer',
  'oracle',
  'reconciliation',
  'relayer',
  'ricardian',
  'treasury',
];
const workflow = readFileSync(
  new URL('../../../.github/workflows/terraform.yml', import.meta.url),
  'utf8',
);
test('full runtime requires explicit counts before AWS and again against the saved plan', () => {
  const variables = {},
    env = {};
  for (const service of services) {
    const key = service + '_desired_count';
    assert.ok(
      workflow.includes('TF_VAR_' + key + ': ${{ vars.COTSEL_STAGING_' + key.toUpperCase() + ' }}'),
    );
    variables[key] = { value: 0 };
    env['TF_VAR_' + key] = '0';
  }
  assertFullRuntimeCounts(env, { variables });
  for (const key of Object.keys(env)) {
    for (const value of [undefined, '', '-1', '0.5', '3', '1']) {
      assert.throws(() => assertFullRuntimeCounts({ ...env, [key]: value }, { variables }));
    }
  }
  assert.throws(() => assertFullRuntimeCounts(env, {}));
  env.TF_VAR_oracle_desired_count = '1';
  assert.throws(() => assertFullRuntimeCounts(env), /policy/i);
  env.TF_VAR_oracle_signing_policy_json = '{"fixture":true}';
  assertFullRuntimeCounts(env);
  variables.oracle_desired_count.value = 1;
  variables.oracle_signing_policy_json = { value: env.TF_VAR_oracle_signing_policy_json };
  assertFullRuntimeCounts(env, { variables });
  variables.oracle_signing_policy_json.value = '{"fixture":false}';
  assert.throws(() => assertFullRuntimeCounts(env, { variables }), /policy/i);
});

const account = '655177116834';
const kms = 'arn:aws:kms:ap-south-1:' + account + ':key/11111111-1111-1111-1111-111111111111';
const provider = 'registry.terraform.io/hashicorp/aws';
const resource = 'aws_secretsmanager_secret.platform';
const keys = [
  'database/relayer/migration',
  'database/relayer/runtime',
  'relayer-server-ca',
  'relayer-server-tls',
];
function fixture() {
  return {
    format_version: '1.2',
    applyable: true,
    errored: false,
    variables: {
      account_id: { value: account },
      region: { value: 'ap-south-1' },
      environment: { value: 'staging' },
    },
    configuration: {
      provider_config: {
        aws: { full_name: provider, expressions: { region: { references: ['var.region'] } } },
      },
      root_module: {
        resources: [
          {
            address: resource,
            provider_config_key: 'aws',
            expressions: { name: {}, description: {}, kms_key_id: {}, recovery_window_in_days: {} },
          },
        ],
      },
    },
    prior_state: {
      values: {
        root_module: {
          resources: [{ address: 'aws_kms_key.platform', mode: 'managed', values: { arn: kms } }],
        },
      },
    },
    output_changes: { kms_key_arn: { actions: ['no-op'] } },
    resource_changes: keys.map((index) => ({
      address: resource + '["' + index + '"]',
      index,
      mode: 'managed',
      type: 'aws_secretsmanager_secret',
      name: 'platform',
      provider_name: provider,
      change: {
        actions: ['create'],
        before: null,
        after: {
          description: 'Cotsel staging ' + index.replaceAll('-', ' '),
          name: '/agroasys/staging/cotsel/' + index,
          kms_key_id: kms,
          force_overwrite_replica_secret: false,
          recovery_window_in_days: 30,
          tags: null,
          tags_all: {},
        },
        after_unknown: {
          arn: true,
          id: true,
          policy: true,
          replica: true,
          name_prefix: true,
          tags_all: {},
        },
        after_sensitive: { replica: [], tags_all: {} },
      },
    })),
  };
}

test('only empty staging relayer containers may be created', () => {
  assertDeploymentStage('staging-platform', 'relayer-secrets');
  assert.throws(() => assertDeploymentStage('staging-foundation', 'relayer-secrets'));
  assertRelayerSecretsPlan(fixture());
  for (const mutate of [
    (p) => (p.resource_drift = [{}]),
    (p) => (p.variables.region.value = 'us-east-1'),
    (p) =>
      p.resource_changes.push({
        mode: 'managed',
        address: 'aws_ecs_service.gateway',
        change: { actions: ['update'] },
      }),
    (p) => p.resource_changes.push(p.resource_changes[0]),
    (p) => (p.resource_changes = []),
    (p) => (p.output_changes.extra = { actions: ['create'] }),
    (p) => (p.configuration.root_module.resources[0].provider_config_key = 'aws.other'),
    (p) => (p.configuration.root_module.resources[0].provisioners = [{}]),
    (p) => (p.configuration.root_module.resources[0].expressions.policy = {}),
    (p) => (p.prior_state.values.root_module.resources = []),
    (p, e) => (e.address += 'x'),
    (p, e) => (e.type = 'aws_secretsmanager_secret_version'),
    (p, e) => (e.index = 'relayer-private-key'),
    (p, e) => (e.change.actions = ['delete', 'create']),
    (p, e) => (e.change.actions = ['update']),
    (p, e) => (e.change.after.name += '/other'),
    (p, e) => (e.change.after.kms_key_id = kms.replace('111', '222')),
    (p, e) => (e.change.after.recovery_window_in_days = 0),
    (p, e) => (e.change.after.policy = 'unreviewed'),
    (p, e) => (e.change.after_unknown.name = true),
  ]) {
    const plan = fixture();
    mutate(plan, plan.resource_changes[0]);
    assert.throws(() => assertRelayerSecretsPlan(plan), String(mutate));
  }
});
