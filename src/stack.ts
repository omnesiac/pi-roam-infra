import { readFileSync } from 'node:fs';
import * as AWS from '@alchemy.run/aws';
import { Stack, RemovalPolicy, inMemoryState } from 'alchemy';
import * as Effect from 'effect/Effect';
import type { deployment } from './target.ts';
import { settings, type Network } from './config.ts';

export const firstBoot = readFileSync(new URL('../server/first-boot.sh', import.meta.url), 'utf8');

export interface Inputs {
  deployment: ReturnType<typeof deployment>;
  network: Network;
  imageId: string;
  alertEmail: string;
}

// The caller picks the state: empty and in memory for a preview, S3 for a deploy.
export function piRoamStack(
  { network, imageId, alertEmail, deployment }: Inputs,
  state: ReturnType<typeof inMemoryState> | ReturnType<typeof AWS.state> = inMemoryState(),
) {
  return Stack(
    'PiRoam',
    { providers: AWS.providers(), state },
    Effect.gen(function* () {
      // The login profile can have a different home region from this server.
      const target = yield* AWS.AWSEnvironment.current;
      if (target.region !== settings.region) {
        throw new Error(`Alchemy resolved ${target.region}; expected ${settings.region}`);
      }
      const tags = { Project: 'pi-roam' };
      const firewall = yield* AWS.EC2.SecurityGroup('ServerFirewall', {
        vpcId: network.vpcId,
        description: 'Pi Roam - outbound connections only',
        ingress: [],
        egress: [{ ipProtocol: '-1', cidrIpv4: '0.0.0.0/0' }],
        tags,
      });
      const disk = yield* AWS.EC2.Volume('Data', {
        availabilityZone: settings.zone,
        size: settings.dataGiB,
        volumeType: 'gp3',
        encrypted: true,
        tags: { ...tags, Name: deployment.disk, Backup: deployment.backup },
      }).pipe(RemovalPolicy.protect());
      const host = yield* AWS.EC2.Instance('Server', {
        imageId,
        instanceType: settings.instanceType,
        subnetId: network.subnetId,
        availabilityZone: settings.zone,
        associatePublicIpAddress: true, // IPv4 egress via the default VPC internet gateway
        securityGroupIds: [firewall.groupId],
        metadataOptions: { httpTokens: 'required', httpPutResponseHopLimit: 1 },
        userData: firstBoot,
        tags: { ...tags, Name: deployment.server },
      }).pipe(RemovalPolicy.protect()); // Stop and detach in a separate maintenance step first.
      yield* AWS.EC2.VolumeAttachment('DataMount', {
        volumeId: disk.volumeId,
        instanceId: host.instanceId,
        device: '/dev/sdf',
        forceDetach: false,
      });
      yield* AWS.DLM.LifecyclePolicy('Snapshots', {
        description: 'Pi Roam data disk snapshots',
        executionRoleArn: `arn:aws:iam::${target.accountId}:role/${settings.snapshotRole}`,
        policyDetails: {
          resourceTypes: ['VOLUME'],
          targetTags: { Backup: deployment.backup },
          schedules: [
            {
              name: 'Daily',
              copyTags: true,
              createRule: { interval: 24, intervalUnit: 'HOURS', times: ['10:00'] }, // UTC
              retainRule: { count: 7 },
            },
            {
              name: 'Weekly',
              copyTags: true,
              createRule: { cronExpression: 'cron(0 11 ? * SUN *)' },
              retainRule: { count: 4 },
            },
          ],
        },
        tags,
      });
      // Only the original stage manages the account-wide budget.
      const output = { server: host.instanceId, data: disk.volumeId };
      if (!deployment.ownsBudget) return output;
      const alert = (notificationType: 'ACTUAL' | 'FORECASTED', threshold: number) => ({
        notificationType,
        comparisonOperator: 'GREATER_THAN',
        threshold,
        thresholdType: 'ABSOLUTE_VALUE',
        subscribers: [{ subscriptionType: 'EMAIL', address: alertEmail }],
      });
      yield* AWS.Budgets.Budget('Budget', {
        budgetName: 'pi-roam-monthly',
        budgetLimit: { amount: String(settings.budgetUsd), unit: 'USD' },
        costTypes: { includeCredit: false, includeRefund: false },
        notifications: [
          alert('ACTUAL', 40),
          alert('ACTUAL', settings.budgetUsd),
          alert('FORECASTED', settings.budgetUsd),
        ],
      });
      return output;
    }),
  );
}
