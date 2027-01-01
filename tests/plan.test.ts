import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inMemoryState } from 'alchemy';
import * as Alchemist from 'alchemy/Alchemist';
import type { CreatedResourceState } from 'alchemy/State';
import * as Effect from 'effect/Effect';
import { selectNetwork, settings, verifyImage } from '../src/config.ts';
import { deployment } from '../src/target.ts';
import { firstBoot, piRoamStack } from '../src/stack.ts';

// This test file runs in its own process. Supply synthetic credentials and
// intercept the provider's read-only drift checks; never contact AWS.
const home = mkdtempSync(join(tmpdir(), 'pi-roam-test-'));
after(() => rmSync(home, { recursive: true, force: true }));
Object.assign(process.env, {
  ALCHEMY_HOME: home,
  AWS_REGION: settings.region,
  AWS_ACCOUNT_ID: '000000000001',
  AWS_ACCESS_KEY_ID: 'fixture',
  AWS_SECRET_ACCESS_KEY: 'fixture',
  AWS_ENDPOINT_URL: 'http://127.0.0.1:1',
});
const groupId = 'sg-0123456789abcdef0';
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  // Neither the snapshot schedule nor the budget exists yet.
  const json = (value: object, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/x-amz-json-1.1' },
    });
  if (new URL(request.url).pathname.startsWith('/policies')) return json({ Policies: [] });
  const target = request.headers.get('x-amz-target') ?? '';
  if (target.endsWith('.DescribeBudget')) return json({ __type: 'NotFoundException' }, 400);
  if (target.endsWith('.DescribeBudgets')) return json({ Budgets: [] });
  const params = new URLSearchParams(await request.text());
  const action = params.get('Action');
  let body;
  switch (action) {
    case 'DescribeVolumes':
      body = '<volumeSet/>';
      break;
    case 'DescribeInstances':
      body = '<reservationSet/>';
      break;
    case 'DescribeSecurityGroups':
      body = !params.has('GroupId.1') ? '<securityGroupInfo/>' : `<securityGroupInfo><item><groupId>${groupId}</groupId></item></securityGroupInfo>`;
      break;
    case 'DescribeSecurityGroupRules':
      body = `<securityGroupRuleSet><item><securityGroupRuleId>sgr-1234</securityGroupRuleId>
        <groupId>${groupId}</groupId><isEgress>true</isEgress><ipProtocol>-1</ipProtocol>
        <cidrIpv4>0.0.0.0/0</cidrIpv4></item></securityGroupRuleSet>`;
      break;
    default:
      console.error('Unexpected AWS operation', request.method, request.url, target, action);
      throw new Error(`Unexpected AWS operation: ${action}`);
  }
  return new Response(`<${action}Response>${body}</${action}Response>`, {
    headers: { 'content-type': 'text/xml' },
  });
};

const subnet = {
  AvailabilityZone: settings.zone,
  SubnetId: 'subnet-0123456789abcdef0',
  VpcId: 'vpc-0123456789abcdef0',
  DefaultForAz: true,
  State: 'available',
  AvailableIpAddressCount: 12,
};
const network = selectNetwork([subnet]);

test('rejects missing, ambiguous, wrong-zone and full subnets', () => {
  assert.throws(() => selectNetwork([]));
  assert.throws(() => selectNetwork([subnet, subnet]));
  assert.throws(() => selectNetwork([{ ...subnet, AvailabilityZone: 'us-west-2b' }]));
  assert.throws(() => selectNetwork([{ ...subnet, AvailableIpAddressCount: 0 }]));
});

// Synthetic last-deployed state. Exercise Alchemy's actual AWS diff functions,
// not a hand-rolled imitation of replacement or deletion semantics.
function row(
  id: string,
  type: string,
  props: object,
  attr: object,
  downstream: string[],
): CreatedResourceState {
  return {
    status: 'created',
    fqn: id,
    logicalId: id,
    resourceType: `AWS.EC2.${type}`,
    instanceId: `test-${id}`,
    providerVersion: 0,
    namespace: undefined,
    downstream,
    bindings: [],
    props,
    attr,
  };
}
function fixture() {
  const tags = { Project: 'pi-roam' };
  const volumeId = 'vol-0123456789abcdef0';
  const instanceId = 'i-0123456789abcdef0';
  const Data = row(
    'Data',
    'Volume',
    {
      availabilityZone: settings.zone,
      size: settings.dataGiB,
      volumeType: 'gp3',
      encrypted: true,
      tags: { ...tags, Name: 'pi-roam-data', Backup: 'pi-roam' },
    },
    { volumeId },
    ['DataMount'],
  );
  Data.removalPolicy = 'protect';
  return {
    Data,
    ServerFirewall: row(
      'ServerFirewall',
      'SecurityGroup',
      {
        vpcId: network.vpcId,
        description: 'Pi Roam - outbound connections only',
        ingress: [],
        egress: [{ ipProtocol: '-1', cidrIpv4: '0.0.0.0/0' }],
        tags,
      },
      { groupId },
      ['Server'],
    ),
    Server: row(
      'Server',
      'Instance',
      {
        isExternal: true,
        imageId: settings.sourceImage,
        instanceType: settings.instanceType,
        subnetId: network.subnetId,
        availabilityZone: settings.zone,
        associatePublicIpAddress: true,
        securityGroupIds: [groupId],
        metadataOptions: { httpTokens: 'required', httpPutResponseHopLimit: 1 },
        userData: firstBoot,
        tags: { ...tags, Name: 'pi-roam' },
      },
      { instanceId },
      ['DataMount'],
    ),
    DataMount: row(
      'DataMount',
      'VolumeAttachment',
      {
        volumeId,
        instanceId,
        device: '/dev/sdf',
        forceDetach: false,
      },
      { volumeId, instanceId, device: '/dev/sdf' },
      [],
    ),
  };
}
function plan(previous = fixture(), operation: 'deploy' | 'destroy' = 'deploy', target = deployment()) {
  const stack = piRoamStack(
    { deployment: target, network, imageId: settings.sourceImage, alertEmail: 'alerts@example.test' },
    inMemoryState({ PiRoam: { live: previous } }),
  );
  return Effect.runPromise(
    Alchemist.plan({ stack, stage: target.stage, operation }).pipe(
      Effect.provide(Alchemist.layer()),
      Effect.scoped,
    ),
  );
}

test('refuses an Alchemy region different from the EC2 discovery region', async () => {
  process.env.AWS_REGION = 'us-east-1';
  try {
    await assert.rejects(plan(), /Alchemy resolved us-east-1; expected us-west-2/);
  } finally {
    process.env.AWS_REGION = settings.region;
  }
});

test('unchanged state plans no work and keeps disk protection', async () => {
  const diff = await plan();
  // Snapshots and Budget have no fixture, so they are the only planned work.
  assert.equal(diff.summary.noop, 4, JSON.stringify(diff.resources));
  assert.deepEqual(
    diff.resources.filter((r) => r.action !== 'noop').map((r) => [r.action, r.logicalId]).sort(),
    [
      ['create', 'Budget'],
      ['create', 'Snapshots'],
    ],
  );
  assert.equal(diff.native.resources.Data?.resource.RemovalPolicy, 'protect');
  assert.equal(diff.native.resources.Server?.resource.RemovalPolicy, 'protect');
});

test('named deployments ignore original state and isolate discovery and snapshots', async () => {
  assert.equal(deployment().stage, 'live');
  for (const id of ['lab', 'lab-2']) {
    const target = deployment(id);
    assert.equal(target.stage, `live-${id}`);
    const diff = await plan(fixture(), 'deploy', target);
    assert.equal(diff.resources.length, 5);
    assert.ok(diff.resources.every((r) => r.action === 'create'));
    const resources: Record<string, any> = diff.native.resources;
    assert.equal(resources.Budget, undefined);
    assert.equal(resources.Server.resource.RemovalPolicy, 'protect');
    assert.equal(resources.Data.resource.RemovalPolicy, 'protect');
    const server = resources.Server.resource.Props;
    const disk = resources.Data.resource.Props;
    assert.equal(server.userData, firstBoot);
    assert.equal(server.tags.Name, `pi-roam-${id}`);
    assert.equal(disk.tags.Name, `pi-roam-${id}-data`);
    assert.equal(disk.tags.Backup, `pi-roam-${id}`);
    assert.deepEqual(resources.Snapshots.resource.Props.policyDetails.targetTags, {
      Backup: disk.tags.Backup,
    });
  }
});

test('invalid selectors never fall back to the original deployment or become AWS wildcards', () => {
  for (const id of ['', '*', '../live', 'a,b', 'all?', 'A', '-bad', 'bad-', 'a'.repeat(41)]) {
    assert.throws(() => deployment(id), /PI_ROAM_INSTANCE/);
  }
});

test('a stack destroy plan is refused before apply', async () => {
  await assert.rejects(plan(fixture(), 'destroy'), /Refusing to delete 'Data'/);
});

test('disk replacement is refused even if upgrading from unprotected state', async () => {
  const previous = fixture();
  previous.Data.removalPolicy = 'destroy';
  previous.Data.props.size = settings.dataGiB + 1;
  await assert.rejects(plan(previous), /Refusing to replace 'Data'/);
});

test('refuses one-shot server replacement while a disk could still be mounted', async () => {
  const previous = fixture();
  previous.Server.props.imageId = 'ami-00000000000000000';
  await assert.rejects(plan(previous), /Refusing to replace 'Server'/);
});

test('a changed first-boot script is refused, not a silent new server', async () => {
  const previous = fixture();
  previous.Server.props.userData = '#!/bin/bash\n# older';
  await assert.rejects(plan(previous), /Refusing to replace 'Server'/);
});

test('snapshots target the data disk, use the fixed role, and alerts match the budget', async () => {
  const resources: Record<string, any> = (await plan()).native.resources;
  const snapshots = resources.Snapshots.resource.Props;
  assert.deepEqual(snapshots.policyDetails.targetTags, { Backup: 'pi-roam' });
  assert.equal(resources.Data.resource.Props.tags.Backup, 'pi-roam');
  assert.match(snapshots.executionRoleArn, /:role\/PiRoamSnapshots$/);
  const alerts = resources.Budget.resource.Props.notifications;
  assert.deepEqual(
    alerts.map((n: any) => [n.notificationType, n.threshold]),
    [
      ['ACTUAL', 40],
      ['ACTUAL', 50],
      ['FORECASTED', 50],
    ],
  );
});

test('first boot stays small and holds no secrets', () => {
  assert.ok(Buffer.byteLength(firstBoot) < 16 * 1024);
  assert.doesNotMatch(firstBoot, /tskey-|authkey|AKIA|PRIVATE KEY/i);
});

const ubuntu = {
  ImageId: settings.sourceImage,
  State: 'available',
  Architecture: 'x86_64',
  RootDeviceType: 'ebs',
  RootDeviceName: '/dev/sda1',
  BlockDeviceMappings: [{ DeviceName: '/dev/sda1', Ebs: { Encrypted: false } }],
};

test('unencrypted source is preview-only unless regional encryption applies', () => {
  assert.equal(verifyImage(ubuntu, false), false);
  assert.equal(verifyImage(ubuntu, true), true);
  assert.throws(() => verifyImage({ ...ubuntu, Architecture: 'arm64' }, true));
  assert.throws(() => verifyImage({ ...ubuntu, RootDeviceName: '/dev/not-root' }, true));
});

test('private copy must be encrypted and traceable to the pinned source', () => {
  const copy = {
    ...ubuntu,
    ImageId: 'ami-00000000000000001',
    SourceImageRegion: settings.region,
    SourceImageId: settings.sourceImage,
    BlockDeviceMappings: [{ DeviceName: '/dev/sda1', Ebs: { Encrypted: true } }],
  };
  assert.equal(verifyImage(copy, false), true);
  assert.throws(() => verifyImage({ ...copy, SourceImageId: undefined }, true));
  assert.throws(() =>
    verifyImage({ ...copy, BlockDeviceMappings: ubuntu.BlockDeviceMappings }, true),
  );
});
