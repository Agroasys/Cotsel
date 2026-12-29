import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const account = '655177116834';
const region = 'ap-south-1';
const sourceId = 'agroasys-staging';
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

class RehearsalError extends Error {}

function requireMatch(condition, message) {
  if (!condition) throw new RehearsalError(message);
}

function exactKeys(object, keys) {
  return (
    object &&
    typeof object === 'object' &&
    !Array.isArray(object) &&
    isDeepStrictEqual(Object.keys(object).sort(), [...keys].sort())
  );
}

function validatePacket(packet) {
  requireMatch(
    exactKeys(packet, [
      'targetIdentifier',
      'targetResourceId',
      'taskGroup',
      'dbGroup',
      'subnets',
      'images',
      'secretVersions',
    ]),
    'Unexpected rehearsal inputs',
  );
  const { targetIdentifier, targetResourceId, taskGroup, dbGroup, subnets, images } = packet;
  requireMatch(
    typeof targetIdentifier === 'string' &&
      /^cotsel-rehearsal-\d{8}t\d{6}z$/.test(targetIdentifier) &&
      typeof targetResourceId === 'string' &&
      /^db-[A-Z0-9]{26}$/.test(targetResourceId),
    'Invalid restore identity',
  );
  requireMatch(
    taskGroup !== dbGroup &&
      [taskGroup, dbGroup].every((id) => typeof id === 'string' && /^sg-[0-9a-f]{17}$/.test(id)),
    'Expected two dedicated security groups',
  );
  requireMatch(
    Array.isArray(subnets) &&
      subnets.length > 0 &&
      subnets.length <= 16 &&
      new Set(subnets).size === subnets.length &&
      subnets.every((id) => typeof id === 'string' && /^subnet-[0-9a-f]{17}$/.test(id)),
    'Invalid private subnet selection',
  );
  requireMatch(
    exactKeys(images, services) &&
      services.every(
        (s) => typeof images[s] === 'string' && /^sha256:[0-9a-f]{64}$/.test(images[s]),
      ),
    'Expected eight reviewed image digests',
  );
  requireMatch(
    exactKeys(packet.secretVersions, services) &&
      services.every(
        (service) =>
          typeof packet.secretVersions[service] === 'string' &&
          /^[A-Za-z0-9-]{32,64}$/.test(packet.secretVersions[service]),
      ),
    'Expected eight migration version IDs recorded before the restore point',
  );
}

function readDatabase(id, read) {
  const { DBInstances } = read('rds', 'describe-db-instances', '--db-instance-identifier', id);
  const [db] = DBInstances;
  const host = db.Endpoint.Address;
  requireMatch(
    DBInstances.length === 1 &&
      db.DBInstanceIdentifier === id &&
      db.DBInstanceArn === `arn:aws:rds:${region}:${account}:db:${id}` &&
      db.DBInstanceStatus === 'available' &&
      db.Engine === 'postgres' &&
      db.Endpoint.Port === 5432 &&
      typeof host === 'string' &&
      host.startsWith(id + '.') &&
      /^[a-z0-9-]+\.[a-z0-9]+\.ap-south-1\.rds\.amazonaws\.com$/.test(host) &&
      db.PubliclyAccessible === false &&
      db.StorageEncrypted === true &&
      db.DeletionProtection === true &&
      db.MultiAZ === true,
    'Unexpected RDS identity or protection settings',
  );
  return db;
}

function exactPort(rule, port) {
  return rule.IpProtocol === 'tcp' && rule.FromPort === port && rule.ToPort === port;
}

function onlyPostgresPeer(rules, peer) {
  if (rules.length !== 1) return false;
  const [rule] = rules;
  return (
    exactPort(rule, 5432) &&
    rule.UserIdGroupPairs.length === 1 &&
    rule.UserIdGroupPairs[0].GroupId === peer &&
    rule.UserIdGroupPairs[0].UserId === account &&
    [rule.IpRanges, rule.Ipv6Ranges, rule.PrefixListIds].every((ranges) => ranges.length === 0)
  );
}

function verifyIsolation(packet, read) {
  const { targetIdentifier, targetResourceId, dbGroup, taskGroup, subnets } = packet;
  const source = readDatabase(sourceId, read);
  const target = readDatabase(targetIdentifier, read);
  const vpc = source.DBSubnetGroup.VpcId;
  requireMatch(
    source.DbiResourceId &&
      source.DbiResourceId !== targetResourceId &&
      target.DbiResourceId === targetResourceId &&
      source.Endpoint.Address !== target.Endpoint.Address &&
      vpc &&
      target.DBSubnetGroup.VpcId === vpc &&
      source.DBSubnetGroup.DBSubnetGroupName &&
      source.DBSubnetGroup.DBSubnetGroupName === target.DBSubnetGroup.DBSubnetGroupName &&
      source.EngineVersion &&
      source.EngineVersion === target.EngineVersion &&
      source.KmsKeyId &&
      source.KmsKeyId === target.KmsKeyId,
    'Restore does not match the reviewed source and target',
  );
  requireMatch(
    source.VpcSecurityGroups.length > 0 &&
      source.VpcSecurityGroups.every(
        (group) =>
          group.Status === 'active' &&
          group.VpcSecurityGroupId &&
          ![dbGroup, taskGroup].includes(group.VpcSecurityGroupId),
      ) &&
      target.VpcSecurityGroups.length === 1 &&
      target.VpcSecurityGroups[0].Status === 'active' &&
      target.VpcSecurityGroups[0].VpcSecurityGroupId === dbGroup,
    'Source and restore security groups must be isolated',
  );
  const { SecurityGroups } = read(
    'ec2',
    'describe-security-groups',
    '--group-ids',
    taskGroup,
    dbGroup,
  );
  const tasks = SecurityGroups.find((g) => g.GroupId === taskGroup);
  const db = SecurityGroups.find((g) => g.GroupId === dbGroup);
  requireMatch(
    SecurityGroups.length === 2 &&
      tasks &&
      db &&
      SecurityGroups.every((g) => g.OwnerId === account && g.VpcId === vpc) &&
      tasks.IpPermissions.length === 0 &&
      onlyPostgresPeer(db.IpPermissions, taskGroup) &&
      tasks.IpPermissionsEgress.some((rule) => exactPort(rule, 443)) &&
      onlyPostgresPeer(
        tasks.IpPermissionsEgress.filter((rule) => !exactPort(rule, 443)),
        dbGroup,
      ),
    'Expected dedicated PostgreSQL access and HTTPS-only auxiliary egress',
  );
  const { Subnets } = read('ec2', 'describe-subnets', '--subnet-ids', ...subnets);
  requireMatch(
    Subnets.length === subnets.length &&
      subnets.every((id) =>
        Subnets.some(
          (s) =>
            s.SubnetId === id &&
            s.OwnerId === account &&
            s.VpcId === vpc &&
            s.MapPublicIpOnLaunch === false &&
            s.State === 'available',
        ),
      ),
    'Unsafe rehearsal subnet',
  );
  // Security group IDs survive rule edits. Bind the destinations, independent of AWS ordering.
  const httpsDestinations = tasks.IpPermissionsEgress.filter((rule) => exactPort(rule, 443))
    .flatMap((rule) => [
      ...(rule.IpRanges ?? []).map((x) => 'ipv4:' + x.CidrIp),
      ...(rule.Ipv6Ranges ?? []).map((x) => 'ipv6:' + x.CidrIpv6),
      ...(rule.PrefixListIds ?? []).map((x) => 'prefix:' + x.PrefixListId),
      ...(rule.UserIdGroupPairs ?? []).map((x) => 'group:' + x.UserId + ':' + x.GroupId),
    ])
    .sort();
  requireMatch(httpsDestinations.length > 0, 'Missing HTTPS destinations');
  return {
    host: target.Endpoint.Address,
    sourceResourceId: source.DbiResourceId,
    httpsDestinations,
  };
}

function migrationSecret(service, version, read) {
  const path = '/agroasys/staging/cotsel/database/' + service + '/migration';
  const { ARN, VersionIdsToStages, DeletedDate } = read(
    'secretsmanager',
    'describe-secret',
    '--secret-id',
    path,
  );
  const prefix = `arn:aws:secretsmanager:${region}:${account}:secret:${path}-`;
  const versions = Object.entries(VersionIdsToStages).filter(([, stages]) =>
    stages.includes('AWSCURRENT'),
  );
  requireMatch(
    !DeletedDate &&
      ARN.startsWith(prefix) &&
      /^[A-Za-z0-9]{6}$/.test(ARN.slice(prefix.length)) &&
      versions.length === 1 &&
      versions[0][0] === version &&
      !Object.values(VersionIdsToStages).some(
        (stages) => stages.includes('AWSPENDING') && !stages.includes('AWSCURRENT'),
      ),
    'Missing, changed or rotating migration secret for ' + service,
  );
  return { arn: ARN, version };
}

function definition(service, packet, host, secret) {
  const indexer = service === 'indexer';
  const repo = indexer ? 'indexer-pipeline' : service;
  const environment = {
    DB_HOST: host,
    DB_NAME: 'cotsel_' + service,
    DB_PORT: '5432',
    DB_SSL_MODE: 'verify-full',
    MIGRATION_LOCK_TIMEOUT_MS: '30000',
    MIGRATION_STATEMENT_TIMEOUT_MS: '300000',
    PGSSLMODE: 'verify-full',
  };
  if (!indexer) {
    const suffix = ['gateway', 'relayer', 'ricardian', 'treasury'].includes(service)
      ? 'runtime'
      : 'app';
    Object.assign(environment, {
      DB_RUNTIME_USER: 'cotsel_' + service + '_' + suffix,
      MIGRATION_MANIFEST_PATH: '/app/' + service + '/dist/database/migrations.json',
      MIGRATION_SERVICE_NAME: service,
      NODE_ENV: 'production',
    });
  }
  const names = indexer ? ['DB_PASS', 'DB_PASSWORD', 'DB_USER'] : ['DB_PASSWORD', 'DB_USER'];
  return {
    family: packet.targetIdentifier + '-' + service + '-migrate',
    requiresCompatibilities: ['FARGATE'],
    networkMode: 'awsvpc',
    cpu: '512',
    memory: '1024',
    runtimePlatform: { cpuArchitecture: 'X86_64', operatingSystemFamily: 'LINUX' },
    executionRoleArn: `arn:aws:iam::${account}:role/cotsel-staging-${service}-migration-execution`,
    volumes: [{ name: 'tmp' }],
    containerDefinitions: [
      {
        name: service + '-migrate',
        image: `${account}.dkr.ecr.${region}.amazonaws.com/cotsel/${repo}@${packet.images[service]}`,
        essential: true,
        readonlyRootFilesystem: true,
        mountPoints: [{ sourceVolume: 'tmp', containerPath: '/tmp', readOnly: false }],
        ...(indexer ? { workingDirectory: '/app/indexer' } : {}),
        command: ['node', indexer ? 'migrate.js' : 'shared-db/migrate.js'],
        environment: Object.entries(environment).map(([name, value]) => ({ name, value })),
        secrets: names.map((name) => ({
          name,
          valueFrom: `${secret.arn}:${name === 'DB_USER' ? 'username' : 'password'}::${secret.version}`,
        })),
        logConfiguration: {
          logDriver: 'awslogs',
          options: {
            'awslogs-group': '/agroasys/cotsel/staging/' + repo,
            'awslogs-region': region,
            'awslogs-stream-prefix': packet.targetIdentifier,
          },
        },
      },
    ],
  };
}

// Only metadata reads. Never register a revision or launch a task from this tool.
export function prepareRehearsal(packet, read) {
  validatePacket(packet);
  requireMatch(read('sts', 'get-caller-identity').Account === account, 'Wrong staging account');
  const { host, sourceResourceId, httpsDestinations } = verifyIsolation(packet, read);
  const definitions = {};
  for (const service of services)
    definitions[service] = definition(
      service,
      packet,
      host,
      migrationSecret(service, packet.secretVersions[service], read),
    );
  return {
    sourceResourceId,
    httpsDestinations,
    targetResourceId: packet.targetResourceId,
    cluster: `arn:aws:ecs:${region}:${account}:cluster/cotsel-staging`,
    networkConfiguration: {
      awsvpcConfiguration: {
        assignPublicIp: 'DISABLED',
        securityGroups: [packet.taskGroup],
        subnets: [...packet.subnets],
      },
    },
    definitions,
  };
}

export function verifyBundle(expected, bundle) {
  requireMatch(
    isDeepStrictEqual(expected, bundle),
    'Rehearsal bundle differs from current approved inputs',
  );
}

function aws(...args) {
  return JSON.parse(
    execFileSync('aws', [...args, '--region', region, '--output', 'json', '--no-cli-pager'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    }),
  );
}

function reviewedJson(file, digest) {
  const bytes = readFileSync(file);
  requireMatch(
    createHash('sha256').update(bytes).digest('hex') === digest,
    'File differs from the independently reviewed SHA-256',
  );
  return JSON.parse(bytes.toString('utf8'));
}

if (import.meta.main) {
  const [mode, packetFile, bundleFile, packetHash, bundleHash] = process.argv.slice(2);
  if (!(
    (mode === 'prepare' && process.argv.length === 4) ||
    (mode === 'verify' && process.argv.length === 7)
  )) {
    console.error(
      'Usage: rehearsal-migrations.mjs prepare PACKET | verify PACKET BUNDLE PACKET_SHA256 BUNDLE_SHA256',
    );
    process.exitCode = 2;
  } else {
    try {
      if (mode === 'prepare') {
        const packet = JSON.parse(readFileSync(packetFile, 'utf8'));
        process.stdout.write(JSON.stringify(prepareRehearsal(packet, aws), null, 2) + '\n');
      } else {
        const packet = reviewedJson(packetFile, packetHash);
        const bundle = reviewedJson(bundleFile, bundleHash);
        verifyBundle(prepareRehearsal(packet, aws), bundle);
        console.log('Rehearsal definitions and network match.');
      }
    } catch (error) {
      // AWS failures and JSON parser messages can contain private input.
      console.error(
        error instanceof RehearsalError
          ? error.message
          : 'Cannot verify rehearsal metadata or input files.',
      );
      process.exitCode = 1;
    }
  }
}
