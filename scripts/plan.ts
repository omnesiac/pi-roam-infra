// Read-only: what a first deployment would create. Uses the everyday sign-in, never applies.
import * as Alchemist from 'alchemy/Alchemist';
import * as Effect from 'effect/Effect';
import { discover, readProfile, requireIdentity, target, withAlchemy } from '../src/aws.ts';
import { settings } from '../src/config.ts';
import { showPlan } from '../src/show.ts';
import { piRoamStack } from '../src/stack.ts';

requireIdentity(readProfile, /:(user|assumed-role)\//); // anything but root
const { rootEncrypted, ...inputs } = discover();
console.log(`Preview for PiRoam/${target.stage}: ${settings.zone}, ${settings.instanceType}, ${inputs.imageId}`);
if (!rootEncrypted) console.warn('BLOCKER: the root disk would not be encrypted.');
await withAlchemy(
  readProfile,
  Effect.gen(function* () {
    // "deploy" is the direction of the diff, not an apply. No apply call here.
    const diff = yield* Alchemist.plan({
      stack: piRoamStack(inputs),
      operation: 'deploy',
      stage: target.preview,
      profile: 'pi-roam',
    });
    showPlan(diff);
  }),
);
console.log('Preview from empty state only. No resources applied.');
