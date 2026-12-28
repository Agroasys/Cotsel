import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { prepareRehearsal, verifyBundle } from './rehearsal-migrations.mjs';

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
const region = 'ap-south-1';
const account = '655177116834';
const target = 'cotsel-rehearsal-20261228t100000z';
const taskGroup = 'sg-11111111111111111';
const dbGroup = 'sg-22222222222222222';
const subnet = 'subnet-11111111111111111';
const vpc = 'vpc-33333333333333333';
const version = 'a'.repeat(32);
const pgRule = (GroupId) => ({
  IpProtocol: 'tcp',
  FromPort: 5432,
  ToPort: 5432,
  UserIdGroupPairs: [{ GroupId, UserId: account }],
  IpRanges: [],
  Ipv6Ranges: [],
  PrefixListIds: [],
});

function fixture() {
  const database = (id, group) => ({
    DBInstanceIdentifier: id,
    DBInstanceArn: `arn:aws:rds:${region}:${account}:db:${id}`,
    DbiResourceId: 'db-' + (id === target ? 'A' : 'B').repeat(26),
    DBInstanceStatus: 'available',
    Engine: 'postgres',
    EngineVersion: '16.13',
    Endpoint: { Address: `${id}.abc123xyz987.${region}.rds.amazonaws.com`, Port: 5432 },
    DBSubnetGroup: { VpcId: vpc, DBSubnetGroupName: 'private' },
    VpcSecurityGroups: [{ VpcSecurityGroupId: group, Status: 'active' }],
    PubliclyAccessible: false,
    StorageEncrypted: true,
    DeletionProtection: true,
    MultiAZ: true,
    KmsKeyId: 'test-key',
  });
  const restored = database(target, dbGroup);
  const source = database('agroasys-staging', 'sg-44444444444444444');
  const group = (GroupId, IpPermissions, IpPermissionsEgress) => ({
    GroupId,
    OwnerId: account,
    VpcId: vpc,
    IpPermissions,
    IpPermissionsEgress,
  });
  const tasks = group(
    taskGroup,
    [],
    [
      pgRule(dbGroup),
      { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, IpRanges: [{ CidrIp: '0.0.0.0/0' }] },
    ],
  );
  const db = group(dbGroup, [pgRule(taskGroup)], []);
  const network = {
    SubnetId: subnet,
    VpcId: vpc,
    OwnerId: account,
    MapPublicIpOnLaunch: false,
    State: 'available',
  };
  const packet = {
    targetIdentifier: target,
    targetResourceId: restored.DbiResourceId,
    taskGroup,
    dbGroup,
    subnets: [subnet],
    secretVersions: Object.fromEntries(services.map((service) => [service, version])),
    images: Object.fromEntries(services.map((name) => [name, 'sha256:' + 'b'.repeat(64)])),
  };
  const secrets = Object.fromEntries(
    services.map((name) => {
      const path = '/agroasys/staging/cotsel/database/' + name + '/migration';
      return [
        path,
        {
          ARN: `arn:aws:secretsmanager:${region}:${account}:secret:${path}-abcdef`,
          VersionIdsToStages: { [version]: ['AWSCURRENT'] },
        },
      ];
    }),
  );
  function read(service, operation, ...args) {
    const key = service + ' ' + operation;
    if (key === 'sts get-caller-identity') return { Account: account };
    if (key === 'rds describe-db-instances')
      return { DBInstances: [source, restored].filter((d) => d.DBInstanceIdentifier === args[1]) };
    if (key === 'ec2 describe-security-groups') return { SecurityGroups: [tasks, db] };
    if (key === 'ec2 describe-subnets') return { Subnets: [network] };
    if (key === 'secretsmanager describe-secret') return secrets[args[1]];
    throw new Error('Unexpected AWS operation');
  }
  return { packet, read, restored, source, tasks, db, network, secrets };
}
function render(f) {
  return prepareRehearsal(f.packet, f.read);
}
test('all eight definitions use only the restored host and dedicated task network', () => {
  const f = fixture();
  const bundle = render(f);
  assert.deepEqual(Object.keys(bundle.definitions), services);
  assert.deepEqual(bundle.networkConfiguration.awsvpcConfiguration, {
    assignPublicIp: 'DISABLED',
    securityGroups: [taskGroup],
    subnets: [subnet],
  });
  const tf = readFileSync(
    new URL('../staging-platform/service-migrations.tf', import.meta.url),
    'utf8',
  );
  for (const service of services) {
    const def = bundle.definitions[service];
    assert.equal(def.family, target + '-' + service + '-migrate');
    assert.equal(def.taskRoleArn, undefined);
    assert.equal(
      def.executionRoleArn,
      `arn:aws:iam::${account}:role/cotsel-staging-${service}-migration-execution`,
    );
    assert.equal(def.containerDefinitions.length, 1);
    const [container] = def.containerDefinitions;
    const env = Object.fromEntries(container.environment.map(({ name, value }) => [name, value]));
    assert.equal(env.DB_HOST, f.restored.Endpoint.Address);
    assert.equal(env.DB_NAME, 'cotsel_' + service);
    assert.equal(env.DB_SSL_MODE, 'verify-full');
    assert.equal(env.PGSSLMODE, 'verify-full');
    assert.equal(container.readonlyRootFilesystem, true);
    const indexer = service === 'indexer';
    assert.deepEqual(container.command, ['node', indexer ? 'migrate.js' : 'shared-db/migrate.js']);
    assert.equal(container.workingDirectory, indexer ? '/app/indexer' : undefined);
    if (!indexer) {
      const block = tf.split('    ' + service + ' = {')[1].split('    }')[0];
      assert.ok(block.includes('"' + env.DB_RUNTIME_USER + '"'));
      assert.ok(block.includes('"' + env.MIGRATION_MANIFEST_PATH + '"'));
      assert.equal(env.MIGRATION_SERVICE_NAME, service);
    }
    const repo = indexer ? 'indexer-pipeline' : service;
    assert.equal(
      container.image,
      `${account}.dkr.ecr.${region}.amazonaws.com/cotsel/${repo}@${f.packet.images[service]}`,
    );
    assert.equal(
      container.logConfiguration.options['awslogs-group'],
      '/agroasys/cotsel/staging/' + repo,
    );
    assert.deepEqual(
      container.secrets.map((s) => s.name).sort(),
      indexer ? ['DB_PASS', 'DB_PASSWORD', 'DB_USER'] : ['DB_PASSWORD', 'DB_USER'],
    );
    for (const s of container.secrets)
      assert.equal(
        s.valueFrom,
        f.secrets['/agroasys/staging/cotsel/database/' + service + '/migration'].ARN +
          ':' +
          (s.name === 'DB_USER' ? 'username' : 'password') +
          '::' +
          version,
      );
  }
  assert.ok(!JSON.stringify(bundle).includes(f.source.Endpoint.Address));
  verifyBundle(bundle, structuredClone(bundle));
});

for (const [name, change] of Object.entries({
  'live identifier': (f) => (f.packet.targetIdentifier = 'agroasys-staging'),
  'host override': (f) => (f.packet.DB_HOST = f.source.Endpoint.Address),
  'task overrides': (f) => (f.packet.overrides = {}),
  'source host': (f) => (f.restored.Endpoint.Address = f.source.Endpoint.Address),
  'untrusted DNS suffix': (f) => (f.restored.Endpoint.Address += '.example.org'),
  'wrong account': (f) =>
    (f.restored.DBInstanceArn = f.restored.DBInstanceArn.replace(account, '000000000000')),
  'wrong region': (f) =>
    (f.restored.DBInstanceArn = f.restored.DBInstanceArn.replace(region, 'eu-west-1')),
  'recreated target': (f) => (f.restored.DbiResourceId = 'db-' + 'C'.repeat(26)),
  'source resource': (f) => (f.source.DbiResourceId = f.restored.DbiResourceId),
  'public instance': (f) => (f.restored.PubliclyAccessible = true),
  'pending restore': (f) => (f.restored.DBInstanceStatus = 'creating'),
  'unprotected instance': (f) => (f.restored.DeletionProtection = false),
  'single AZ': (f) => (f.restored.MultiAZ = false),
  'unencrypted target': (f) => (f.restored.StorageEncrypted = false),
  'wrong KMS key': (f) => (f.restored.KmsKeyId = 'different'),
  'wrong VPC': (f) => (f.restored.DBSubnetGroup.VpcId = 'another'),
  'unapproved subnet group': (f) => (f.restored.DBSubnetGroup.DBSubnetGroupName = 'other'),
  'source DB group': (f) => (f.source.VpcSecurityGroups[0].VpcSecurityGroupId = dbGroup),
  'extra DB group': (f) => f.restored.VpcSecurityGroups.push(...f.source.VpcSecurityGroups),
  'task and DB share a group': (f) => (f.packet.taskGroup = dbGroup),
  'task ingress': (f) => f.tasks.IpPermissions.push(pgRule(dbGroup)),
  'public egress': (f) => f.tasks.IpPermissionsEgress.push({ IpProtocol: '-1' }),
  'postgres with an extra CIDR': (f) =>
    f.tasks.IpPermissionsEgress[0].IpRanges.push({ CidrIp: '0.0.0.0/0' }),
  'postgres with IPv6 bypass': (f) =>
    f.tasks.IpPermissionsEgress[0].Ipv6Ranges.push({ CidrIpv6: '::/0' }),
  'extra postgres destination': (f) =>
    f.tasks.IpPermissionsEgress[0].UserIdGroupPairs.push({ GroupId: taskGroup }),
  'missing target access': (f) => (f.db.IpPermissions = []),
  'additional target access': (f) => f.db.IpPermissions.push(pgRule(dbGroup)),
  'wrong EC2 group owner': (f) => (f.tasks.OwnerId = '000000000000'),
  'public subnet defaults': (f) => (f.network.MapPublicIpOnLaunch = true),
  'unexpected subnet': (f) => (f.network.SubnetId = 'subnet-other'),
  'wrong subnet VPC': (f) => (f.network.VpcId = 'other'),
  'duplicate subnet': (f) => f.packet.subnets.push(subnet),
  'missing Relayer': (f) => delete f.packet.images.relayer,
  'mutable image': (f) => (f.packet.images.oracle = 'latest'),
  'extra service': (f) => (f.packet.images.admin = f.packet.images.auth),
  'wrong secret': (f) =>
    (f.secrets['/agroasys/staging/cotsel/database/auth/migration'].ARN =
      f.secrets['/agroasys/staging/cotsel/database/oracle/migration'].ARN),
  'no current credentials': (f) => (Object.values(f.secrets)[0].VersionIdsToStages = {}),
  'rotation in progress': (f) =>
    (Object.values(f.secrets)[0].VersionIdsToStages['c'.repeat(32)] = ['AWSPENDING']),
})) {
  test('rejects ' + name, () => {
    const f = fixture();
    change(f);
    assert.throws(() => render(f), { name: 'Error' });
  });
}

test('refuses a modified bundle or a secret rotation since review', () => {
  const f = fixture();
  const bundle = render(f);
  for (const mutate of [
    (b) => (b.overrides = { containerOverrides: [] }),
    (b) => (b.definitions.oracle.taskRoleArn = 'extra'),
    (b) => (b.definitions.gateway.containerDefinitions[0].command = ['different']),
    (b) =>
      (b.definitions.indexer.containerDefinitions[0].environment[0].value =
        f.source.Endpoint.Address),
    (b) => b.networkConfiguration.awsvpcConfiguration.securityGroups.push('extra'),
    (b) => (b.networkConfiguration.awsvpcConfiguration.assignPublicIp = 'ENABLED'),
    (b) => delete b.definitions.relayer,
  ]) {
    const changed = structuredClone(bundle);
    mutate(changed);
    assert.throws(() => verifyBundle(bundle, changed), /differs/);
  }
  Object.values(f.secrets)[0].VersionIdsToStages = { ['d'.repeat(32)]: ['AWSCURRENT'] };
  assert.throws(() => render(f), /changed or rotating/);
});

test('CLI prepares and checks a complete bundle, hiding AWS and parse failures', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cotsel-rehearsal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = fixture();
  const responses = {};
  const expected = prepareRehearsal(f.packet, (...args) => {
    const result = f.read(...args);
    responses[args.join(' ')] = result;
    return result;
  });
  const script = fileURLToPath(new URL('./rehearsal-migrations.mjs', import.meta.url));
  const packet = join(dir, 'packet.json');
  const bundle = join(dir, 'bundle.json');
  const aws = join(dir, 'aws');
  writeFileSync(
    aws,
    `#!/bin/sh
exec "${process.execPath}" -e '
const args=process.argv.slice(1);
if(args.splice(-5).join(" ")!=="--region ap-south-1 --output json --no-cli-pager")process.exit(2);
const response=require("./responses.json")[args.join(" ")];
if(!response){ console.error("PRIVATE-METADATA");process.exit(1); }
process.stdout.write(JSON.stringify(response));' -- "$@"
`,
    { mode: 0o700 },
  );
  const run = (...args) =>
    spawnSync(process.execPath, [script, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: dir },
    });
  writeFileSync(packet, JSON.stringify(f.packet));
  writeFileSync(join(dir, 'responses.json'), JSON.stringify(responses));
  const result = run('prepare', packet);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), expected);
  writeFileSync(bundle, result.stdout);
  const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
  const hashes = [hash(packet), hash(bundle)];
  assert.equal(run('verify', packet, bundle).status, 2);
  assert.equal(run('verify', packet, bundle, ...hashes).status, 0);
  writeFileSync(bundle, JSON.stringify({ ...expected, overrides: {} }));
  assert.match(run('verify', packet, bundle, ...hashes).stderr, /SHA-256/);
  assert.match(run('verify', packet, bundle, hash(packet), hash(bundle)).stderr, /differs/);
  const changed = fixture();
  changed.packet.images.auth = 'sha256:' + 'e'.repeat(64);
  writeFileSync(packet, JSON.stringify(changed.packet));
  writeFileSync(bundle, JSON.stringify(render(changed)));
  assert.match(run('verify', packet, bundle, ...hashes).stderr, /SHA-256/);
  writeFileSync(packet, JSON.stringify(f.packet));
  delete responses[Object.keys(responses).at(-1)];
  writeFileSync(join(dir, 'responses.json'), JSON.stringify(responses));
  const failed = run('prepare', packet);
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.doesNotMatch(failed.stderr, /PRIVATE-METADATA|agroasys|amazonaws/);
  writeFileSync(packet, 'PRIVATE-METADATA');
  const invalid = run('prepare', packet);
  assert.equal(invalid.status, 1);
  assert.doesNotMatch(invalid.stderr, /PRIVATE-METADATA/);
  assert.equal(run('prepare', packet, '--overrides').status, 2);
});

for (const [name, mutate] of Object.entries({
  'IPv6 egress': (f) => (f.tasks.IpPermissionsEgress[1].Ipv6Ranges = [{ CidrIpv6: '::/0' }]),
  'HTTPS destination': (f) =>
    (f.tasks.IpPermissionsEgress[1].IpRanges = [{ CidrIp: '10.0.0.0/8' }]),
  'HTTPS prefix list': (f) =>
    (f.tasks.IpPermissionsEgress[1].PrefixListIds = [{ PrefixListId: 'pl-test' }]),
  'HTTPS security group': (f) =>
    (f.tasks.IpPermissionsEgress[1].UserIdGroupPairs = [{ GroupId: dbGroup, UserId: account }]),
  'source replacement': (f) => (f.source.DbiResourceId = 'db-' + 'F'.repeat(26)),
})) {
  test('refuses drift after review: ' + name, () => {
    const f = fixture();
    const original = render(f);
    mutate(f);
    assert.throws(() => verifyBundle(render(f), original));
  });
}
