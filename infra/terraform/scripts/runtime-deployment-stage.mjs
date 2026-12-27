import { isDeepStrictEqual } from 'node:util';
import { parseOracleSigningPolicy } from '../../../oracle/src/blockchain/oracle-policy-config.ts';

export const METADATA_STAGE = 'database-metadata-preflight';
export const RELAYER_STAGE = 'relayer-secrets';
const SECRET = 'aws_secretsmanager_secret.platform';
const ROOTS = ['base-sepolia-evidence-archive', 'staging-foundation', 'staging-platform'];
const TASK = 'aws_ecs_task_definition.database_metadata_verification';
const OUTPUT = 'database_metadata_verification_runtime';
const ACCOUNT = '655177116834';
const REGION = 'ap-south-1';
const FAMILY = 'cotsel-staging-database-metadata-verification';
const EXECUTION_ROLE = `arn:aws:iam::${ACCOUNT}:role/cotsel-staging-db-parity-verifier`;
const LOG_GROUP = '/agroasys/cotsel/staging/database-parity-verification';
const POSTGRES_IMAGE =
  'public.ecr.aws/docker/library/postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685';
const SERVICES = [
  'auth',
  'gateway',
  'indexer',
  'oracle',
  'reconciliation',
  'relayer',
  'ricardian',
  'treasury',
];

function requirePlan(condition, detail) {
  if (!condition) throw new Error(detail);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function same(actual, expected, detail) {
  requirePlan(isDeepStrictEqual(actual, expected), detail);
}

function onlyKeys(object, keys) {
  return isObject(object) && Object.keys(object).every((key) => keys.includes(key));
}

function containsUnknown(value) {
  return (
    value === true ||
    (value && typeof value === 'object' && Object.values(value).some(containsUnknown))
  );
}

export function assertDeploymentStage(root, stage) {
  requirePlan(ROOTS.includes(root), 'Unknown Terraform root.');
  requirePlan(
    ['full', METADATA_STAGE, RELAYER_STAGE].includes(stage),
    'Unknown Terraform deployment stage.',
  );
  requirePlan(
    stage === 'full' || root === 'staging-platform',
    'A scoped deployment requires the staging-platform root.',
  );
}

function preflightScope(plan, target) {
  requirePlan(
    plan?.format_version === '1.2' &&
      plan.applyable === true &&
      plan.errored === false &&
      Array.isArray(plan.resource_changes) &&
      isObject(plan.output_changes),
    'Missing or unsupported applyable Terraform plan metadata.',
  );
  for (const name of [
    'deferred_changes',
    'resource_drift',
    'action_invocations',
    'deferred_action_invocations',
  ]) {
    requirePlan(
      plan[name] === undefined || (Array.isArray(plan[name]) && plan[name].length === 0),
      'Scoped deployment refuses drift, deferred changes and provider actions.',
    );
  }
  for (const [key, value] of Object.entries({
    account_id: ACCOUNT,
    environment: 'staging',
    region: REGION,
  })) {
    same(plan.variables?.[key]?.value, value, `Unexpected scoped deployment ${key}.`);
  }

  const configuration = plan.configuration;
  const targets = configuration?.root_module?.resources?.filter(
    (entry) => entry.address === target,
  );
  requirePlan(targets?.length === 1, 'Missing exact target provider configuration.');
  same(targets[0].provider_config_key, 'aws', 'Target must use the staging AWS provider.');
  const provisioners = targets[0].provisioners;
  requirePlan(
    provisioners === undefined || (Array.isArray(provisioners) && provisioners.length === 0),
    'Target cannot execute provisioners.',
  );
  same(
    configuration.provider_config?.aws?.full_name,
    'registry.terraform.io/hashicorp/aws',
    'Unrecognized staging provider.',
  );
  same(
    configuration.provider_config.aws.expressions?.region,
    { references: ['var.region'] },
    'Target provider must use the reviewed region variable.',
  );

  const changes = plan.resource_changes.filter((entry) => {
    const actions = entry?.change?.actions;
    requirePlan(
      typeof entry?.address === 'string' &&
        Array.isArray(actions) &&
        !entry.previous_address &&
        !entry.deposed &&
        (entry.change.importing === undefined || entry.change.importing === null) &&
        (entry.mode === 'managed' || entry.mode === 'data'),
      'Unexpected resource change scope or state move.',
    );
    if (isDeepStrictEqual(actions, ['no-op'])) return false;
    if (entry.mode === 'data' && isDeepStrictEqual(actions, ['read'])) {
      requirePlan(
        entry.address.startsWith('data.') || entry.address.includes('.data.'),
        'Unexpected data read scope.',
      );
      return false;
    }
    requirePlan(
      entry.mode === 'managed' &&
        (target === SECRET
          ? entry.address === SECRET + '[' + JSON.stringify(entry.index) + ']'
          : entry.address === TASK),
      'Unexpected managed change scope.',
    );
    return true;
  });
  return { changes, configuration: targets[0] };
}

function taskDefinition(entry) {
  requirePlan(
    entry.type === 'aws_ecs_task_definition' &&
      entry.name === 'database_metadata_verification' &&
      entry.provider_name === 'registry.terraform.io/hashicorp/aws' &&
      !entry.module_address &&
      entry.index === undefined,
    'Metadata task identity did not match the permitted resource.',
  );
  const {
    actions,
    before,
    after,
    after_unknown: unknown,
    after_sensitive: sensitive,
  } = entry.change;
  const creating = isDeepStrictEqual(actions, ['create']);
  const replacing =
    actions.length === 2 && actions.includes('create') && actions.includes('delete');
  requirePlan(
    (creating && before === null) ||
      (replacing && before?.skip_destroy === true && before.family === FAMILY),
    'Only creation or retained replacement of the exact metadata task is allowed.',
  );
  requirePlan(
    isObject(after) && isObject(unknown) && !containsUnknown(sensitive),
    'Unreviewable task definition.',
  );

  const knownComputed = ['arn', 'arn_without_revision', 'id', 'revision'];
  const { tags_all: unknownTags, volume: unknownVolume, ...unknownFields } = unknown;
  requirePlan(
    !containsUnknown(unknownTags) &&
      Array.isArray(unknownVolume) &&
      unknownVolume.length === 1 &&
      isObject(unknownVolume[0]) &&
      Object.entries(unknownVolume[0]).every(
        ([key, value]) => key === 'configure_at_launch' || !containsUnknown(value),
      ) &&
      Object.entries(unknownFields).every(
        ([key, value]) => knownComputed.includes(key) || !containsUnknown(value),
      ),
    'Metadata task contains unreviewable settings.',
  );
  const { container_definitions: containers, tags_all: tags, ...settings } = after;
  const expected = {
    family: FAMILY,
    execution_role_arn: EXECUTION_ROLE,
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
  };
  same(settings, expected, 'Metadata task settings, runtime role or retention drifted.');
  requirePlan(tags === undefined || isObject(tags), 'Invalid metadata task tags.');
  requirePlan(typeof containers === 'string', 'Metadata container definition is missing.');
  return JSON.parse(containers);
}

function verifiedPrerequisites(plan) {
  const resources = plan.prior_state?.values?.root_module?.resources;
  requirePlan(Array.isArray(resources), 'Metadata preflight is missing reviewed state references.');
  function resource(address, mode) {
    const matches = resources.filter((entry) => entry.address === address && entry.mode === mode);
    requirePlan(
      matches.length === 1,
      'Metadata preflight has a missing or ambiguous state reference.',
    );
    return matches[0].values;
  }
  same(
    resource('aws_iam_role.database_parity_verification_execution', 'managed').arn,
    EXECUTION_ROLE,
    'Metadata verification execution role differs from the existing parity role.',
  );
  same(
    resource('aws_cloudwatch_log_group.database_parity_verification', 'managed').name,
    LOG_GROUP,
    'Metadata verification log group differs from the existing parity log group.',
  );
  const endpoint = resource('data.terraform_remote_state.data', 'data').outputs?.postgres_endpoint;
  requirePlan(
    typeof endpoint === 'string' &&
      /^agroasys-staging\.[a-z0-9]+\.ap-south-1\.rds\.amazonaws\.com:5432$/.test(endpoint),
    'Metadata preflight database endpoint does not match the staging RDS boundary.',
  );
  const host = endpoint.split(':')[0];
  const secrets = SERVICES.flatMap((service) => {
    const arn = resource(
      `aws_secretsmanager_secret.platform["database/${service}/runtime"]`,
      'managed',
    ).arn;
    const prefix = `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:/agroasys/staging/cotsel/database/${service}/runtime-`;
    requirePlan(
      typeof arn === 'string' &&
        arn.startsWith(prefix) &&
        /^[a-zA-Z0-9]{6}$/.test(arn.slice(prefix.length)),
      'Metadata verification credential is outside the exact staging runtime secret scope.',
    );
    return ['password', 'username'].map((field) => ({
      name: `${service.toUpperCase()}_RUNTIME_${field.toUpperCase()}`,
      valueFrom: `${arn}:${field}::`,
    }));
  });
  return { host, secrets };
}

function verifyContainer(containers, script, { host, secrets }) {
  requirePlan(
    Array.isArray(containers) &&
      containers.length === 1 &&
      typeof script === 'string' &&
      script.length > 0,
    'Expected one container and the reviewed metadata command.',
  );
  const [container] = containers;
  requirePlan(Array.isArray(container?.secrets), 'Metadata container credentials are missing.');
  const orderSecrets = (entries) => [...entries].sort((a, b) => a.name.localeCompare(b.name));
  same(
    { ...container, secrets: orderSecrets(container.secrets) },
    {
      name: 'database-metadata-verification',
      image: POSTGRES_IMAGE,
      essential: true,
      readonlyRootFilesystem: true,
      mountPoints: [{ containerPath: '/tmp', readOnly: false, sourceVolume: 'tmp' }],
      command: ['/bin/sh', '-ec', script],
      environment: [{ name: 'COTSEL_POSTGRES_HOST', value: host }],
      secrets: orderSecrets(secrets),
      logConfiguration: {
        logDriver: 'awslogs',
        options: {
          'awslogs-group': LOG_GROUP,
          'awslogs-region': REGION,
          'awslogs-stream-prefix': 'metadata',
        },
      },
    },
    'Metadata task image, command, environment, credentials or container settings drifted.',
  );
}

function verifyOutputs(changes) {
  requirePlan(
    changes[OUTPUT] && ['create', 'update'].includes(changes[OUTPUT].actions?.[0]),
    'Metadata task revision output must be recorded.',
  );
  for (const [name, change] of Object.entries(changes)) {
    if (isDeepStrictEqual(change.actions, ['no-op'])) {
      same(change.before, change.after, 'Unexpected output change disguised as a no-op.');
      requirePlan(!containsUnknown(change.after_unknown), 'Output no-op contains unknown values.');
      continue;
    }
    requirePlan(
      name === OUTPUT &&
        (isDeepStrictEqual(change.actions, ['create']) ||
          isDeepStrictEqual(change.actions, ['update'])) &&
        change.after_sensitive === false &&
        onlyKeys(change.after_unknown, ['task_revision']),
      'Unexpected scoped deployment output change.',
    );
    same(
      change.after,
      { task_family: FAMILY, execution_role_arn: EXECUTION_ROLE },
      'Metadata preflight output includes unreviewed fields or identity.',
    );
    same(
      change.after_unknown.task_revision,
      true,
      'Metadata task revision must be provider-assigned.',
    );
  }
}

export function assertMetadataPreflightPlan(plan, script) {
  const { changes } = preflightScope(plan, TASK);
  requirePlan(changes.length === 1, 'Expected exactly one metadata task registration.');
  const [entry] = changes;
  verifyContainer(taskDefinition(entry), script, verifiedPrerequisites(plan));
  verifyOutputs(plan.output_changes);
}

export function assertFullRuntimeCounts(env, plan) {
  for (const service of SERVICES) {
    if (service === 'auth') continue; // Auth runs in the gateway task.
    const key = service + '_desired_count';
    const value = env['TF_VAR_' + key];
    requirePlan(
      ['0', '1'].includes(value) || (service === 'gateway' && value === '2'),
      'Set an explicit COTSEL_STAGING_' + key.toUpperCase() + ' before planning or applying.',
    );
    if (plan !== undefined)
      same(plan?.variables?.[key]?.value, Number(value), 'Saved plan differs from ' + key + '.');
  }
  const policy = env.TF_VAR_oracle_signing_policy_json ?? '';
  const signer = env.TF_VAR_oracle_kms_expected_address ?? '';
  if (env.TF_VAR_oracle_desired_count === '1') {
    requirePlan(
      /^0x[0-9a-fA-F]{40}$/.test(signer),
      'Oracle signing policy requires a KMS address.',
    );
    try {
      parseOracleSigningPolicy(policy, signer);
    } catch {
      // Do not print JSON parser errors or address values from the supplied policy.
      throw new Error('A running Oracle requires a valid signing policy matching its KMS address.');
    }
  }
  // Terraform can attach the KMS grant and register the task even at zero replicas.
  if (plan !== undefined) {
    same(
      plan?.variables?.oracle_kms_expected_address?.value,
      signer,
      'Saved Oracle KMS address differs.',
    );
    same(
      plan?.variables?.oracle_signing_policy_json?.value,
      policy,
      'Saved Oracle signing policy differs.',
    );
  }
}

export function assertRelayerSecretsPlan(plan) {
  const { changes, configuration } = preflightScope(plan, SECRET);
  requirePlan(
    onlyKeys(configuration.expressions, [
      'name',
      'kms_key_id',
      'description',
      'recovery_window_in_days',
    ]),
    'Unreviewed secret configuration.',
  );
  const keys = plan.prior_state?.values?.root_module?.resources?.filter(
    (e) => e.address === 'aws_kms_key.platform' && e.mode === 'managed',
  );
  const arn = keys?.[0]?.values?.arn;
  requirePlan(
    keys?.length === 1 && arn?.startsWith('arn:aws:kms:' + REGION + ':' + ACCOUNT + ':key/'),
    'Missing staging platform key.',
  );
  const allowed = new Set([
    'database/relayer/migration',
    'database/relayer/runtime',
    'relayer-server-ca',
    'relayer-server-tls',
  ]);
  requirePlan(changes.length > 0, 'Expected a relayer secret creation.');
  for (const e of changes) {
    requirePlan(
      allowed.delete(e.index) &&
        e.type === 'aws_secretsmanager_secret' &&
        e.name === 'platform' &&
        e.provider_name === 'registry.terraform.io/hashicorp/aws' &&
        !e.module_address,
      'Unexpected relayer secret identity.',
    );
    const { actions, before, after, after_unknown: unknown, after_sensitive: sensitive } = e.change;
    same(actions, ['create'], 'Only new relayer secret containers are permitted.');
    requirePlan(
      before === null && isObject(after.tags_all) && !containsUnknown(sensitive),
      'Unexpected relayer secret contents.',
    );
    same(
      unknown,
      { arn: true, id: true, name_prefix: true, policy: true, replica: true, tags_all: {} },
      'Unexpected computed relayer secret fields.',
    );
    same(
      after,
      {
        name: '/agroasys/staging/cotsel/' + e.index,
        description: 'Cotsel staging ' + e.index.replaceAll('-', ' '),
        kms_key_id: arn,
        recovery_window_in_days: 30,
        force_overwrite_replica_secret: false,
        tags: null,
        tags_all: after.tags_all,
      },
      'Relayer secret settings differ from the staging boundary.',
    );
  }
  for (const change of Object.values(plan.output_changes))
    same(change.actions, ['no-op'], 'Unexpected output change.');
}
