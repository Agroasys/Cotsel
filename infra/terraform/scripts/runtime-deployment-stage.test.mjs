import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertDeploymentStage, assertMetadataPreflightPlan } from './runtime-deployment-stage.mjs';

const root = 'staging-platform';
const stage = 'database-metadata-preflight';
const task = 'aws_ecs_task_definition.database_metadata_verification';
const output = 'database_metadata_verification_runtime';
const account = '655177116834';
const family = 'cotsel-staging-database-metadata-verification';
const role = `arn:aws:iam::${account}:role/cotsel-staging-db-parity-verifier`;
const logGroup = '/agroasys/cotsel/staging/database-parity-verification';
const host = 'agroasys-staging.fixture.ap-south-1.rds.amazonaws.com';
const script = 'fixture-only metadata command\n';

function fixture() {
  const services = [
    'auth',
    'gateway',
    'indexer',
    'oracle',
    'reconciliation',
    'relayer',
    'ricardian',
    'treasury',
  ];
  const credentials = services.map((service) => ({
    address: `aws_secretsmanager_secret.platform["database/${service}/runtime"]`,
    mode: 'managed',
    values: {
      arn: `arn:aws:secretsmanager:ap-south-1:${account}:secret:/agroasys/staging/cotsel/database/${service}/runtime-fixtur`,
    },
  }));
  const container = {
    name: 'database-metadata-verification',
    image:
      'public.ecr.aws/docker/library/postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685',
    essential: true,
    readonlyRootFilesystem: true,
    mountPoints: [{ containerPath: '/tmp', readOnly: false, sourceVolume: 'tmp' }],
    command: ['/bin/sh', '-ec', script],
    environment: [{ name: 'COTSEL_POSTGRES_HOST', value: host }],
    secrets: credentials.flatMap(({ values: { arn } }, index) => {
      const prefix = services[index].toUpperCase();
      return [
        { name: `${prefix}_RUNTIME_PASSWORD`, valueFrom: `${arn}:password::` },
        { name: `${prefix}_RUNTIME_USERNAME`, valueFrom: `${arn}:username::` },
      ];
    }),
    logConfiguration: {
      logDriver: 'awslogs',
      options: {
        'awslogs-group': logGroup,
        'awslogs-region': 'ap-south-1',
        'awslogs-stream-prefix': 'metadata',
      },
    },
  };
  const after = {
    family,
    execution_role_arn: role,
    task_role_arn: null,
    cpu: '256',
    memory: '512',
    network_mode: 'awsvpc',
    requires_compatibilities: ['FARGATE'],
    runtime_platform: [{ cpu_architecture: 'X86_64', operating_system_family: 'LINUX' }],
    skip_destroy: true,
    track_latest: false,
    enable_fault_injection: false,
    ephemeral_storage: [],
    inference_accelerator: [],
    ipc_mode: null,
    pid_mode: null,
    placement_constraints: [],
    proxy_configuration: [],
    tags: null,
    volume: [
      {
        name: 'tmp',
        host_path: '',
        docker_volume_configuration: [],
        efs_volume_configuration: [],
        fsx_windows_file_server_volume_configuration: [],
      },
    ],
    container_definitions: JSON.stringify([container]),
  };
  const metadata = {
    address: task,
    mode: 'managed',
    type: 'aws_ecs_task_definition',
    name: 'database_metadata_verification',
    provider_name: 'registry.terraform.io/hashicorp/aws',
    change: {
      actions: ['create'],
      before: null,
      after,
      after_sensitive: {},
      after_unknown: {
        arn: true,
        arn_without_revision: true,
        id: true,
        revision: true,
        requires_compatibilities: [false],
        runtime_platform: [{}],
        tags_all: {},
        volume: [{ configure_at_launch: true, docker_volume_configuration: [] }],
      },
    },
  };
  const plan = {
    format_version: '1.2',
    complete: false,
    applyable: true,
    errored: false,
    variables: {
      account_id: { value: account },
      region: { value: 'ap-south-1' },
      environment: { value: 'staging' },
    },
    resource_changes: [
      {
        address: 'aws_iam_role.database_parity_verification_execution',
        mode: 'managed',
        change: { actions: ['no-op'] },
      },
      {
        address: 'data.terraform_remote_state.data',
        mode: 'data',
        change: { actions: ['read'] },
      },
      metadata,
    ],
    configuration: {
      provider_config: {
        aws: {
          full_name: 'registry.terraform.io/hashicorp/aws',
          expressions: { region: { references: ['var.region'] } },
        },
      },
      root_module: { resources: [{ address: task, provider_config_key: 'aws' }] },
    },
    prior_state: {
      values: {
        root_module: {
          resources: [
            ...credentials,
            {
              address: 'aws_iam_role.database_parity_verification_execution',
              mode: 'managed',
              values: { arn: role },
            },
            {
              address: 'aws_cloudwatch_log_group.database_parity_verification',
              mode: 'managed',
              values: { name: logGroup },
            },
            {
              address: 'data.terraform_remote_state.data',
              mode: 'data',
              values: { outputs: { postgres_endpoint: `${host}:5432` } },
            },
          ],
        },
      },
    },
    output_changes: {
      [output]: {
        actions: ['create'],
        before: null,
        after: { task_family: family, execution_role_arn: role },
        after_unknown: { task_revision: true },
        after_sensitive: false,
      },
    },
  };
  return { plan, metadata, after, container };
}

test('full accepts all existing Terraform roots while metadata accepts only staging-platform', () => {
  for (const candidate of [root, 'staging-foundation', 'base-sepolia-evidence-archive']) {
    assert.doesNotThrow(() => assertDeploymentStage(candidate, 'full'));
  }
  assert.doesNotThrow(() => assertDeploymentStage(root, stage));
  for (const [wrongRoot, wrongStage] of [
    ['staging-foundation', stage],
    ['base-sepolia-evidence-archive', stage],
    ['bootstrap', 'full'],
    [root, ''],
    [root, 'metadata'],
    [root, undefined],
  ]) {
    assert.throws(() => assertDeploymentStage(wrongRoot, wrongStage));
  }
});

test('permits only initial registration or a retained metadata task replacement', () => {
  const { plan, metadata } = fixture();
  assert.doesNotThrow(() => assertMetadataPreflightPlan(plan, script));
  metadata.change.actions = ['delete', 'create'];
  metadata.change.before = { family, skip_destroy: true };
  assert.doesNotThrow(() => assertMetadataPreflightPlan(plan, script));
  metadata.change.actions.reverse();
  assert.doesNotThrow(() => assertMetadataPreflightPlan(plan, script));
});

for (const managed of [
  'aws_ecs_service.gateway',
  'aws_iam_role.other',
  'aws_vpc_security_group_ingress_rule.extra',
  'aws_cloudwatch_metric_alarm.extra',
  'aws_ecs_task_definition.database_parity_verification',
  'aws_ecs_task_definition.service_migration["gateway"]',
  'aws_secretsmanager_secret.platform["database/auth/migration"]',
]) {
  test(`refuses any managed change to ${managed}`, () => {
    const { plan } = fixture();
    plan.resource_changes.push({
      mode: 'managed',
      address: managed,
      change: { actions: ['update'] },
    });
    assert.throws(() => assertMetadataPreflightPlan(plan, script), /scope/i);
  });
}

for (const [name, mutate] of [
  ['no managed registration', ({ plan }) => plan.resource_changes.pop()],
  [
    'provider action invocation',
    ({ plan }) => (plan.action_invocations = [{ address: 'action.aws_lambda_invoke.unreviewed' }]),
  ],
  [
    'deferred provider action',
    ({ plan }) => (plan.deferred_action_invocations = [{ reason: 'unknown' }]),
  ],
  [
    'state import with no infrastructure action',
    ({ plan }) => {
      plan.resource_changes[0].change.importing = { id: 'unreviewed-resource' };
    },
  ],
  ['task deletion', ({ metadata }) => (metadata.change.actions = ['delete'])],
  [
    'unretained prior revision',
    ({ metadata }) => {
      metadata.change.actions = ['create', 'delete'];
      metadata.change.before = { family, skip_destroy: false };
    },
  ],
  ['task forget', ({ metadata }) => (metadata.change.actions = ['forget'])],
  ['task move', ({ metadata }) => (metadata.previous_address = 'aws_ecs_task_definition.old')],
  ['unknown provider', ({ metadata }) => (metadata.provider_name = 'example/other/aws')],
  [
    'provider alias substitution',
    ({ plan }) => (plan.configuration.root_module.resources[0].provider_config_key = 'aws.edge'),
  ],
  [
    'unreviewed provider region',
    ({ plan }) =>
      (plan.configuration.provider_config.aws.expressions.region = { constant_value: 'us-east-1' }),
  ],
  [
    'task provisioner',
    ({ plan }) =>
      (plan.configuration.root_module.resources[0].provisioners = [{ type: 'local-exec' }]),
  ],
  ['different task family', ({ after }) => (after.family = 'cotsel-other-task')],
  ['unexpected runtime role', ({ after }) => (after.task_role_arn = role)],
  ['execution role substitution', ({ after }) => (after.execution_role_arn = `${role}-other`)],
  ['unknown task role', ({ metadata }) => (metadata.change.after_unknown.task_role_arn = true)],
  [
    'unknown volume source',
    ({ metadata }) => {
      metadata.change.after_unknown.volume[0].host_path = true;
    },
  ],
  ['no task retention', ({ after }) => (after.skip_destroy = false)],
  ['fault injection', ({ after }) => (after.enable_fault_injection = true)],
  ['a different account', ({ plan }) => (plan.variables.account_id.value = '111111111111')],
  ['a different region', ({ plan }) => (plan.variables.region.value = 'us-east-1')],
  ['a different environment', ({ plan }) => (plan.variables.environment.value = 'production')],
  ['deferred action', ({ plan }) => (plan.deferred_changes = [{ reason: 'unknown' }])],
  [
    'managed refresh drift',
    ({ plan }) => {
      plan.resource_drift = [
        { address: 'aws_ecs_service.gateway', mode: 'managed', change: { actions: ['update'] } },
      ];
    },
  ],
  [
    'unexpected output',
    ({ plan }) => {
      plan.output_changes.gateway_runtime = { actions: ['update'] };
    },
  ],
  [
    'unrelated output disguised as no-op',
    ({ plan }) => {
      plan.output_changes.gateway_runtime = { actions: ['no-op'], before: 1, after: 2 };
    },
  ],
  [
    'unexpected field in the approved output',
    ({ plan }) => {
      plan.output_changes[output].after.db_host = host;
    },
  ],
  ['sensitive approved output', ({ plan }) => (plan.output_changes[output].after_sensitive = true)],
  ['changed container image', ({ container }) => (container.image = 'some-other-image')],
  ['changed command', ({ container }) => (container.command[2] += 'other command')],
  ['entrypoint override', ({ container }) => (container.entryPoint = ['sh'])],
  ['mount override', ({ container }) => (container.mountPoints[0].containerPath = '/')],
  [
    'different log group',
    ({ container }) => {
      container.logConfiguration.options['awslogs-group'] = 'some-other-group';
    },
  ],
  ['different database host', ({ container }) => (container.environment[0].value = 'other')],
  [
    'hidden environment drift',
    ({ container }) => {
      container.environment.push({
        name: 'PGOPTIONS',
        value: '-c default_transaction_read_only=off',
      });
    },
  ],
  [
    'wrong database credential selector',
    ({ container }) => {
      container.secrets[0].valueFrom = container.secrets[0].valueFrom.replace('runtime-', 'other-');
    },
  ],
  [
    'wrong database credential field',
    ({ container }) => {
      container.secrets[0].valueFrom = container.secrets[0].valueFrom.replace(':password::', ':::');
    },
  ],
  ['missing credential', ({ container }) => container.secrets.pop()],
  [
    'missing trusted reference',
    ({ plan }) => plan.prior_state.values.root_module.resources.shift(),
  ],
]) {
  test(`refuses ${name}`, () => {
    const state = fixture();
    mutate(state);
    state.after.container_definitions = JSON.stringify([state.container]);
    assert.throws(() => assertMetadataPreflightPlan(state.plan, script));
  });
}

test('refuses an extra container', () => {
  const { plan, after, container } = fixture();
  after.container_definitions = JSON.stringify([container, container]);
  assert.throws(() => assertMetadataPreflightPlan(plan, script));
});

test('the protected workflow checks rendered scope before publishing and after fetching', () => {
  const workflow = readFileSync(
    new URL('../../../.github/workflows/terraform.yml', import.meta.url),
    'utf8',
  );
  assert.match(workflow, /guard-runtime-deployment-stage\.sh[\s\S]*Store the exact plan/);
  assert.match(
    workflow,
    /sha256sum --check --strict[\s\S]*guard-runtime-deployment-stage\.sh[\s\S]*- name: Apply/,
  );
  assert.match(workflow, /deployment-stage=\$DEPLOYMENT_STAGE/);
});

test('plan helper isolates both target sets and preserves full-root arguments', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const directory = mkdtempSync(path.join(tmpdir(), 'cotsel-plan-stage-'));
  try {
    mkdirSync(path.join(directory, 'infra/terraform/staging-platform'), { recursive: true });
    mkdirSync(path.join(directory, 'infra/terraform/staging-foundation'), { recursive: true });
    const bin = path.join(directory, 'bin');
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, 'terraform'),
      `#!/usr/bin/env node
const fs=require('node:fs');
fs.appendFileSync(process.env.ARG_LOG, JSON.stringify(process.argv.slice(2))+'\\n');
if(process.argv.includes('show'))process.stdout.write('{}');
`,
      { mode: 0o700 },
    );
    // Use the real input guard while resolving helpers in the disposable working directory.
    const { symlinkSync } = await import('node:fs');
    symlinkSync(
      new URL('.', import.meta.url).pathname,
      path.join(directory, 'infra/terraform/scripts'),
    );
    const log = path.join(directory, 'arguments.jsonl');
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      ARG_LOG: log,
      ROOT: root,
      DEPLOYMENT_STAGE: stage,
      AWS_ACCOUNT_ID: account,
      EDGE_CERTIFICATE_ARN: 'reviewed-edge-certificate',
      ORIGIN_CERTIFICATE_ARN: 'reviewed-origin-certificate',
      GATEWAY_IMAGE_TAG: 'a'.repeat(40),
      BASE_SEPOLIA_ESCROW_ADDRESS: 'reviewed-address',
      BASE_SEPOLIA_CONTRACT_START_BLOCK: '123',
      BASE_SEPOLIA_USDC_ADDRESS: 'reviewed-usdc',
      BASE_SEPOLIA_ESCROW_CODEHASH: 'reviewed-codehash',
      BASE_SEPOLIA_RECOVERY_REGISTRY: 'none',
      ESCROW_ABI_FINGERPRINT: 'reviewed-abi',
    };
    const helper = new URL('./plan-runtime-deployment-stage.sh', import.meta.url).pathname;
    const run = (environment) =>
      spawnSync('bash', [helper], {
        cwd: directory,
        env: environment,
        encoding: 'utf8',
      });
    assert.equal(run(env).status, 0);
    const calls = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const planned = calls.find((args) => args.includes('plan'));
    assert.equal(planned.filter((arg) => arg.startsWith('-target=')).length, 1);
    assert.ok(planned.includes(`-target=${task}`));
    assert.ok(planned.includes('-var=gateway_image_tag=' + env.GATEWAY_IMAGE_TAG));
    writeFileSync(log, '');
    assert.equal(run({ ...env, ROOT: 'staging-foundation', DEPLOYMENT_STAGE: 'full' }).status, 0);
    const fullCalls = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const full = fullCalls.find((args) => args.includes('plan'));
    assert.ok(!full.some((arg) => arg.startsWith('-target=')));
    assert.deepEqual(
      full.filter((arg) => arg.startsWith('-var=')),
      [`-var=account_id=${account}`],
    );
    writeFileSync(log, '');
    assert.equal(
      run({ ...env, DEPLOYMENT_STAGE: 'relayer-secrets', TF_VAR_gateway_desired_count: '' }).status,
      0,
    );
    const scoped = JSON.parse(readFileSync(log, 'utf8').split('\n')[0]);
    assert.deepEqual(
      scoped.filter((arg) => arg.startsWith('-target=')),
      [
        'database/relayer/migration',
        'database/relayer/runtime',
        'relayer-server-ca',
        'relayer-server-tls',
      ].map((key) => '-target=aws_secretsmanager_secret.platform["' + key + '"]'),
    );
    const priorLog = readFileSync(log, 'utf8');
    assert.notEqual(
      run({ ...env, DEPLOYMENT_STAGE: 'full', TF_VAR_gateway_desired_count: '' }).status,
      0,
    );
    assert.notEqual(run({ ...env, ROOT: 'staging-foundation' }).status, 0);
    assert.equal(readFileSync(log, 'utf8'), priorLog);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('deployment-stage helpers run after checkout and before AWS role assumption', () => {
  const workflow = readFileSync(
    new URL('../../../.github/workflows/terraform.yml', import.meta.url),
    'utf8',
  );
  for (const job of ['dispatch-plan', 'dispatch-apply']) {
    const start = workflow.indexOf(`  ${job}:`);
    const next = workflow.indexOf('\n  dispatch-', start + 1);
    const body = workflow.slice(start, next === -1 ? undefined : next);
    const checkout = body.indexOf('- name: Checkout');
    const guard = body.indexOf('guard-runtime-deployment-stage.sh --inputs');
    const assume = body.indexOf('- name: Assume');
    assert.ok(
      checkout >= 0 && checkout < guard && guard < assume,
      `${job}: checkout < stage guard < AWS`,
    );
  }
});
