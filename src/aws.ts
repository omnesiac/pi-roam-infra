// Shared by the scripts: the AWS CLI, read-only discovery, and Alchemy on the CLI's sign-in.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Alchemist from 'alchemy/Alchemist';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import { expectedAccount, selectNetwork, settings, verifyImage } from './config.ts';
import { deployment } from './target.ts';
import type { Inputs } from './stack.ts';

if (process.env.AWS_ACCESS_KEY_ID || process.env.AWS_ACCOUNT_ID || process.env.CI) {
  throw new Error('Use a local aws login profile, not CI, account overrides or environment keys.');
}
// Alchemy honors AWS_REGION over the profile's region. Keep it and the CLI on one target
// without rewriting the CLI profile.
process.env.AWS_REGION = settings.region;

export function aws(profile: string, ...args: string[]) {
  return execFileSync(
    'aws',
    ['--profile', profile, '--no-cli-pager', '--region', settings.region, '--output', 'json', ...args],
    { encoding: 'utf8' },
  ).trim();
}
export function awsJson(profile: string, ...args: string[]) {
  return JSON.parse(aws(profile, ...args) || '{}');
}

/** The everyday profile reads; the role profile writes. Neither may be root. */
export const readProfile = process.env.AWS_PROFILE || 'default';
export const deployProfile = process.env.PI_ROAM_DEPLOY_PROFILE || 'pi-roam-deploy';
export const target = deployment(process.env.PI_ROAM_INSTANCE);

export function requireIdentity(profile: string, suffix: RegExp) {
  const { Account, Arn } = awsJson(profile, 'sts', 'get-caller-identity');
  if (Account !== expectedAccount() || !suffix.test(Arn)) {
    throw new Error(`Profile ${profile} is ${Arn}; expected ${suffix} in ${expectedAccount()}`);
  }
}

export function discover(): Inputs & { rootEncrypted: boolean } {
  const ec2 = (...args: string[]) => awsJson(readProfile, 'ec2', ...args);
  const network = selectNetwork(
    ec2(
      'describe-subnets',
      '--filters',
      'Name=default-for-az,Values=true',
      `Name=availability-zone,Values=${settings.zone}`,
    ).Subnets,
  );
  const copyId = process.env.PI_ROAM_ENCRYPTED_AMI;
  const imageId = copyId || settings.sourceImage;
  if (!/^ami-[a-f0-9]{17}$/.test(imageId)) throw new Error('Invalid AMI ID');
  const offerings = ec2(
    'describe-instance-type-offerings',
    '--location-type',
    'availability-zone',
    '--filters',
    `Name=location,Values=${settings.zone}`,
    `Name=instance-type,Values=${settings.instanceType}`,
  );
  if (!offerings.InstanceTypeOfferings.length)
    throw new Error(`Instance type unavailable in ${settings.zone}`);
  const [image] = ec2(
    'describe-images',
    '--owners',
    copyId ? 'self' : '099720109477',
    '--image-ids',
    imageId,
  ).Images;
  const rootEncrypted = verifyImage(
    image,
    ec2('get-ebs-encryption-by-default').EbsEncryptionByDefault,
  );
  return { deployment: target, network, imageId, alertEmail: target.ownsBudget ? alertEmail() : '', rootEncrypted };
}

/** Reuse the address of the account's existing budget alerts, so it stays out of Git. */
function alertEmail(): string {
  if (process.env.PI_ROAM_ALERT_EMAIL) return process.env.PI_ROAM_ALERT_EMAIL;
  const budgets = (op: string, ...args: string[]) =>
    awsJson(readProfile, 'budgets', op, '--account-id', expectedAccount(), ...args);
  const emails = new Set<string>();
  for (const { BudgetName } of budgets('describe-budgets').Budgets ?? []) {
    const name = ['--budget-name', BudgetName];
    const { Notifications = [] } = budgets('describe-notifications-for-budget', ...name);
    for (const { NotificationState: _, InAlarmCount: __, ...notification } of Notifications) {
      const { Subscribers = [] } = budgets(
        'describe-subscribers-for-notification',
        ...name,
        '--notification',
        JSON.stringify(notification),
      );
      for (const s of Subscribers) if (s.SubscriptionType === 'EMAIL') emails.add(s.Address);
    }
  }
  const [email, extra] = emails;
  if (!email || extra) throw new Error('Set PI_ROAM_ALERT_EMAIL to the address for budget alerts');
  return email;
}

/**
 * Run a program with Alchemy signed in through an AWS CLI profile, from a throwaway
 * Alchemy home. The CLI owns the session; its keys are never exported or printed.
 */
export async function withAlchemy<A, E>(
  profile: string,
  program: Effect.Effect<A, E, any>,
): Promise<A> {
  const home = mkdtempSync(join(tmpdir(), 'pi-roam-alchemy-'));
  process.env.ALCHEMY_HOME = home;
  try {
    const signedIn = Effect.gen(function* () {
      yield* Alchemist.Profile.create({ name: 'pi-roam' });
      const connection = yield* Alchemist.Profile.configure({
        profile: 'pi-roam',
        provider: 'AWS',
        action: 'add',
        method: 'aws-profile',
        values: { awsProfile: Redacted.make(profile) },
      });
      const provider = connection.providers.find((p) => p.name === 'AWS');
      if (provider?.status !== 'connected') {
        throw new Error(`Alchemy login failed: ${provider?.status}`);
      }
      return yield* program;
    });
    return await Effect.runPromise(
      signedIn.pipe(Effect.provide(Alchemist.layer()), Effect.scoped) as Effect.Effect<A, E>,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
