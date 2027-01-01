// Creates or updates the AWS resources, after showing the plan and asking. COSTS MONEY.
import { createInterface } from 'node:readline/promises';
import * as AWS from '@alchemy.run/aws';
import * as Alchemist from 'alchemy/Alchemist';
import * as Effect from 'effect/Effect';
import { awsJson, deployProfile, discover, requireIdentity, target, withAlchemy } from '../src/aws.ts';
import { expectedAccount, settings } from '../src/config.ts';
import { showPlan } from '../src/show.ts';
import { piRoamStack } from '../src/stack.ts';

async function confirm(word: string, question: string) {
  if (!process.stdin.isTTY) throw new Error('Run this in a terminal: it asks before changing AWS.');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question(`${question}\nType ${word} to continue: `);
  terminal.close();
  if (answer !== word) throw new Error('Cancelled. Nothing changed.');
}

requireIdentity(deployProfile, new RegExp(`:assumed-role/${settings.deployRole}/`));
const { rootEncrypted, ...inputs } = discover();
if (!rootEncrypted) throw new Error('The root disk would not be encrypted. Nothing changed.');

console.log(`Deployment: PiRoam/${target.stage}, ${settings.zone}, server ${target.server}`);
if (!target.ownsBudget) console.log('Named deployment: no new budget alerts. Check your account budget.');
const stateBucket = `alchemy-state-${expectedAccount()}-${settings.region}-an`;
const { Buckets = [] } = awsJson(deployProfile, 's3api', 'list-buckets');
if (!Buckets.some((b: { Name: string }) => b.Name === stateBucket)) {
  await confirm(
    'STATE',
    `First run: creates the private state bucket ${stateBucket} and its encryption key (about $1/month).`,
  );
}

const output = await withAlchemy(
  deployProfile,
  Effect.gen(function* () {
    const diff = yield* Alchemist.plan({
      stack: piRoamStack(inputs, AWS.state({ backend: 's3' })),
      operation: 'deploy',
      stage: target.stage,
      profile: 'pi-roam',
    });
    showPlan(diff);
    if (!Alchemist.hasChanges(diff)) return undefined;
    yield* Effect.promise(() => confirm('DEPLOY', 'These changes affect the live AWS account.'));
    return yield* Alchemist.apply(diff);
  }),
);
if (!output) {
  console.log('No changes.');
} else {
  // The provider can't set this. "standard" slows the CPU down when its credits run out;
  // the T3a default, "unlimited", bills extra instead.
  awsJson(
    deployProfile,
    'ec2',
    'modify-instance-credit-specification',
    '--instance-credit-specifications',
    `InstanceId=${output.server},CpuCredits=standard`,
  );
  console.log(`Server ${output.server}, data disk ${output.data}. Next: mise run join`);
}
