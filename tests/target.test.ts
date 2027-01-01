import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('join selects the named instance, not the host alias, and refuses ambiguity', () => {
  const bin = mkdtempSync(join(tmpdir(), 'pi-roam-join-'));
  try {
    symlinkSync(process.execPath, join(bin, 'node'));
    writeFileSync(join(bin, 'aws'), `#!/bin/sh
      echo "$*" >&2
      case "$*" in
        *get-caller-identity*) echo 000000000001 ;;
        *describe-instances*) echo 'i-0123456789abcdef0 i-00000000000000001' ;;
        *) exit 1 ;;
      esac
    `, { mode: 0o755 });
    const run = (instance?: string) => spawnSync('/bin/bash', ['scripts/host.sh', 'join'], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        PI_ROAM_INSTANCE: instance,
        PI_ROAM_SERVER_NAME: 'custom',
        PI_ROAM_AWS_ACCOUNT_ID: '000000000001',
        PI_ROAM_DEPLOY_PROFILE: 'test-deploy',
      },
    });
    for (const instance of [undefined, 'lab']) {
      const result = run(instance);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /--profile test-deploy/);
      assert.match(result.stderr, instance ? /Values=pi-roam-lab / : /tag:Name,Values=pi-roam /);
      assert.match(result.stderr, /Expected exactly one running server/);
      assert.doesNotMatch(result.stderr, /get-console-output/);
    }
    const invalid = run('bad*');
    assert.notEqual(invalid.status, 0);
    assert.doesNotMatch(invalid.stderr, /get-caller-identity/);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test('setup selects only the named backup volume attached to the chosen instance and refuses ambiguity', () => {
  const bin = mkdtempSync(join(tmpdir(), 'pi-roam-volume-'));
  try {
    symlinkSync(process.execPath, join(bin, 'node'));
    writeFileSync(join(bin, 'aws'), `#!/bin/sh
      echo "$*" >&2
      case "$*" in
        *get-caller-identity*) echo 000000000001 ;;
        *describe-instances*) echo i-0123456789abcdef0 ;;
        *describe-volumes*) echo 'vol-0123456789abcdef0 vol-00000000000000001' ;;
        *) exit 1 ;;
      esac
    `, { mode: 0o755 });
    writeFileSync(join(bin, 'ssh'), '#!/bin/sh\necho unexpected-ssh >&2\nexit 1\n', { mode: 0o755 });
    const result = spawnSync('/bin/bash', ['scripts/host.sh', 'setup', '--format-blank-disk'], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        PI_ROAM_INSTANCE: 'lab',
        PI_ROAM_AWS_ACCOUNT_ID: '000000000001',
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /tag:Name,Values=pi-roam-lab-data /);
    assert.match(result.stderr, /tag:Backup,Values=pi-roam-lab /);
    assert.match(result.stderr, /attachment.instance-id,Values=i-0123456789abcdef0 /);
    assert.match(result.stderr, /attachment.device,Values=\/dev\/sdf /);
    assert.match(result.stderr, /Expected exactly one data disk/);
    assert.doesNotMatch(result.stderr, /--volume-ids|unexpected-ssh/);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
