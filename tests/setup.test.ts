// Runs the disk part of server/setup.sh against stand-ins for the Linux disk tools.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const volume = 'vol-0123456789abcdef0';

interface Disk {
  type?: string;
  label?: string;
  blkidStatus?: number;
  parts?: number;
  sectorsWritten?: number;
  mountedUuid?: string;
  attached?: boolean;
}

function setup(disk: Disk, flags: string[] = [], allow = '', devTools = '', devInstance?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-roam-setup-'));
  try {
    const [bin, ids, root] = ['bin', 'by-id', 'root'].map((d) => join(dir, d)) as [string, string, string];
    for (const d of [bin, ids, join(root, 'etc')]) mkdirSync(d, { recursive: true });
    const log = join(dir, 'log');
    writeFileSync(log, '');
    writeFileSync(
      join(root, 'etc/fstab'),
      'LABEL=root / ext4 defaults 0 1\nUUID=old /data ext4 defaults 0 2\n',
    );
    const device = join(ids, 'nvme-Amazon_Elastic_Block_Store_vol0123456789abcdef0');
    if (disk.attached !== false) writeFileSync(device, 'never-written blocks read as noise');
    const stats = join(dir, 'sys', device.split('/').at(-1)!);
    mkdirSync(stats, { recursive: true });
    writeFileSync(join(stats, 'stat'), `589 0 162088 9 1 0 ${disk.sectorsWritten ?? 0} 0 0 0 0\n`);
    const formatted = join(dir, 'formatted');
    const stub = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/bash\necho "${name} $*" >> '${log}'\n${body}\n`, {
        mode: 0o755,
      });
    stub('lsblk', `case "$*" in *TYPE*) echo disk;; *) for i in $(seq ${disk.parts ?? 1}); do echo d$i; done;; esac`);
    stub(
      'blkid',
      `t='${disk.type ?? ''}' l='${disk.label ?? ''}'
      [ -e '${formatted}' ] && t=ext4 l=pi-data
      [ ${disk.blkidStatus ?? 0} -ne 0 ] && exit ${disk.blkidStatus ?? 0}
      [ -z "$t" ] && exit 2
      case "$*" in *TYPE*) echo "$t";; *LABEL*) echo "$l";; *UUID*) echo new-uuid;; esac`,
    );
    stub('mkfs.ext4', `touch '${formatted}'`);
    stub('mountpoint', 'exit 1');
    stub('mount', '');
    stub('findmnt', `echo ${disk.mountedUuid ?? 'new-uuid'}`);
    stub('systemctl', '');
    const run = spawnSync('/bin/bash', [resolve('server/setup.sh'), volume, ...flags], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        SETUP_ROOT: root,
        SETUP_BY_ID: ids,
        SETUP_SYS: join(dir, 'sys'),
        AGENT_ALLOW: allow,
        DEV_TOOLS: devTools,
        DEV_INSTANCE: devInstance,
      },
    });
    const calls = readFileSync(log, 'utf8');
    return {
      ok: run.status === 0,
      error: run.stderr,
      formatted: calls.includes('mkfs'),
      mounted: /^mount /m.test(calls),
      fstab: readFileSync(join(root, 'etc/fstab'), 'utf8'),
      firewall: run.status === 0 ? readFileSync(join(root, 'etc/pi-firewall.nft'), 'utf8') : '',
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function refused(result: ReturnType<typeof setup>, why: RegExp) {
  assert.equal(result.ok, false);
  assert.match(result.error, why);
  assert.equal(result.formatted, false, 'must not format');
}

test('a blank disk is formatted only when asked, then mounted by UUID', () => {
  refused(setup({}), /is blank.*--format-blank-disk/);
  const result = setup({}, ['--format-blank-disk']);
  assert.ok(result.ok, result.error);
  assert.ok(result.formatted && result.mounted);
  assert.equal(
    result.fstab,
    'LABEL=root / ext4 defaults 0 1\nUUID=new-uuid /data ext4 defaults,nofail,x-systemd.device-timeout=30s 0 2\n',
  );
});

test('an existing Pi data disk is never formatted, even with the flag', () => {
  for (const flags of [[], ['--format-blank-disk']]) {
    const result = setup({ type: 'ext4', label: 'pi-data', sectorsWritten: 8 }, flags);
    assert.ok(result.ok, result.error);
    assert.equal(result.formatted, false);
    assert.ok(result.mounted);
  }
});

test('anything unexpected on the disk stops setup before formatting', () => {
  const flag = ['--format-blank-disk'];
  refused(setup({ type: 'xfs', label: 'pi-data' }, flag), /holds something else/);
  refused(setup({ type: 'ext4', label: 'other' }, flag), /holds something else/);
  refused(setup({ blkidStatus: 4 }, flag), /could not read/);
  refused(setup({ sectorsWritten: 8 }, flag), /has been written to/);
  refused(setup({ parts: 2 }, flag), /has partitions/);
  refused(setup({ attached: false }, flag), /is not attached/);
});

test('stops when another disk is already mounted, or on a bad argument', () => {
  refused(setup({ type: 'ext4', label: 'pi-data', mountedUuid: 'other' }), /different disk/);
  refused(setup({}, ['--force']), /unknown option/);
});

test('the firewall exception is one Tailscale address and port, ahead of the reject', () => {
  const disk = { type: 'ext4', label: 'pi-data' };
  const base = readFileSync('server/pi-firewall.nft', 'utf8');
  assert.equal(setup(disk).firewall, base);

  // Assembled, so the publishing test doesn't take it for a real address.
  const address = [100, 64, 0, 1].join('.');
  const rule = `\t\tmeta skuid 1500 oifname "tailscale0" ip daddr ${address} tcp dport 11434 accept\n`;
  const reject = '\t\tmeta skuid 1500 oifname "tailscale0" reject\n';
  assert.equal(setup(disk, [], `${address}:11434`).firewall, base.replace(reject, rule + reject));

  for (const bad of [address, `${address}:0`, `${address}:65536`, `${address}/8:80`, '10.0.0.1:80', `${address}:80; drop`]) {
    refused(setup(disk, [], bad), /PI_ROAM_AGENT_ALLOW/);
  }
});

test('development tools are opt-in and invalid settings fail before disk writes', () => {
  for (const value of ['true', 'false']) {
    const result = setup({ type: 'ext4', label: 'pi-data' }, [], '', value);
    assert.ok(result.ok, result.error);
  }
  refused(setup({}, ['--format-blank-disk'], '', 'yes'), /PI_ROAM_DEV_TOOLS/);
});

test('a bad mise download does not replace the existing executable', () => {
  const bin = mkdtempSync(join(tmpdir(), 'pi-roam-tools-'));
  try {
    const mise = join(bin, 'mise');
    writeFileSync(mise, 'old', { mode: 0o755 });
    writeFileSync(join(bin, 'curl'), '#!/bin/bash\necho corrupt > "${!#}"\n', { mode: 0o755 });
    const run = spawnSync('/bin/bash', ['server/install-mise.sh', bin], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin` },
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /mise checksum mismatch/);
    assert.equal(readFileSync(mise, 'utf8'), 'old');
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test('development Pi accepts explicit switches and rejects typos before touching the disk', () => {
  for (const value of [undefined, 'true', 'false']) {
    const result = setup({ type: 'ext4', label: 'pi-data' }, [], '', '', value);
    assert.ok(result.ok, result.error);
  }
  for (const value of ['', '1', 'yes', 'TRUE']) {
    refused(setup({}, ['--format-blank-disk'], '', '', value), /PI_ROAM_DEV_INSTANCE/);
  }
});

test('only the unprivileged development service runs the checkout launcher, with disk and firewall guards', () => {
  const unit = readFileSync('server/pi-roam-dev.service', 'utf8').split('\n');
  for (const line of [
    'User=pi', 'Group=pi', 'NoNewPrivileges=yes', 'StandardOutput=null',
    'RequiresMountsFor=/data', 'AssertPathIsMountPoint=/data', 'Requires=pi-firewall.service',
    'WorkingDirectory=/data/home/repos/pi-roam-plugins',
    'ExecStart=/opt/node/bin/node scripts/dev.mjs start', 'ExecStop=/opt/node/bin/node scripts/dev.mjs stop',
  ]) assert.ok(unit.includes(line), line);
  assert.doesNotMatch(readFileSync('server/pi-roam.service', 'utf8'), /repos|dev\.mjs/);
});
