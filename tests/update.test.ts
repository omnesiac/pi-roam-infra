import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { type Bundle, ids, install, linkPlugins, pulledRevision } from '../server/plugins.ts';
import { candidate, type Host, update } from '../server/update.ts';

const pin = 'a'.repeat(40);
const sha = 'b'.repeat(40);
const ref = { ref: 'refs/heads/main', object: { type: 'commit', sha } };
const tip = async (skip: (commit: string) => boolean) => skip(sha) ? undefined : sha;

test('only successful push runs for both workflows at the exact canonical main tip qualify', async () => {
  const query = (override: object, failedWorkflow = 'check.yml') => candidate(() => false, async path => {
    if (path === 'git/ref/heads/main') return ref;
    const file = path.split('/')[2];
    assert.match(path, new RegExp(`branch=main&event=push&head_sha=${sha}&per_page=1$`));
    return { workflow_runs: [{
      status: 'completed', conclusion: 'success', event: 'push', head_sha: sha, head_branch: 'main',
      path: `.github/workflows/${file}`, head_repository: { full_name: 'omnesiac/pi-roam-plugins' },
      ...(file === failedWorkflow ? override : {}),
    }] };
  });
  assert.equal(await query({}), sha);
  for (const invalid of [{ status: 'queued' }, { conclusion: 'failure' }, { conclusion: 'skipped' },
    { head_sha: pin }, { head_branch: 'other' }, { path: 'other' }, { event: 'pull_request' },
    { event: 'workflow_dispatch' }, { head_repository: { full_name: 'fork/pi-roam-plugins' } }]) {
    assert.equal(await query(invalid), undefined);
  }
  assert.equal(await query({ conclusion: 'failure' }, 'artifacts.yml'), undefined);
  await assert.rejects(candidate(() => false, async () => ({ ...ref, ref: 'refs/heads/dev' })), /main ref/);
  assert.equal(await candidate(() => false, async p => p.startsWith('git/') ? ref : { workflow_runs: [] }), undefined);
});

test('setup rejects an unknown channel, empty automatic selection or a local source before download', () => {
  for (const [mode, names, source] of [['unknown', '', ''], ['checked-main', '', ''], ['checked-main', 'voice', '/local']]) {
    const result = spawnSync(process.execPath, ['server/pack.ts', pin], { encoding: 'utf8', env: {
      PI_ROAM_PLUGIN_UPDATES: mode, PI_ROAM_PLUGINS_ENABLED: names, PI_ROAM_PLUGINS: source,
    } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PI_ROAM_PLUGIN_UPDATES/);
  }
});

function bundle(commit: string, csv: string): Bundle {
  return { commit, plugins: csv.split(',').map(name => ({ name, files: {
    'plugin.json': Buffer.from(JSON.stringify({ name: ids.get(name) })).toString('base64'),
    'plugin.ts': Buffer.from(commit).toString('base64'),
  } })) };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pull plugins '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = { applies: 0, checks: 0, broken: false };
  const host: Host = {
    pin, root: join(dir, 'updates'), links: join(dir, 'links'), opt: join(dir, 'opt'),
    enabled: 'voice,subscription-usage',
    cli(command, sub) {
      if (command === 'apply') state.applies++;
      else if (sub === 'check') state.checks++;
      else if (sub === 'list') return JSON.stringify({ plugins: [...ids.values()].map(name => ({
        name, origin: 'yours', needs: [], state: state.broken && name === 'jsonp.voice' ? 'failed' : 'loaded',
      })) });
      else assert.fail('unexpected command');
      return '';
    },
  };
  mkdirSync(host.opt);
  const original = bundle(pin, [...ids.keys()].join(','));
  linkPlugins(original, install(original, pin, host.opt), host.links);
  const targets = () => [...ids.keys()].map(name => readlinkSync(join(host.links, name)));
  return { host, state, targets, before: targets() };
}

test('only selected links advance, all checks precede apply and same revision is a no-op', async t => {
  const { host, targets, before, state } = fixture(t);
  await update(host, tip, (commit, csv, local, previous) => {
    assert.equal(local, undefined);
    assert.deepEqual(previous, [pin, pin]);
    return bundle(commit, csv);
  });
  assert.equal(state.checks, 2);
  assert.equal(state.applies, 1);
  assert.equal(targets()[0], before[0]);
  for (const name of host.enabled.split(',')) {
    const target = readlinkSync(join(host.links, name));
    assert.equal(pulledRevision(host.root, name, target), sha);
    assert.equal(readFileSync(join(target, 'plugin.ts'), 'utf8'), sha);
  }
  const current = targets();
  const bootstrap = bundle(pin, host.enabled);
  linkPlugins(bootstrap, install(bootstrap, pin, host.opt), host.links, host.root);
  assert.deepEqual(targets(), current, 'repeat setup cannot roll back updates');
  await update(host, tip, () => assert.fail('redundant download'));
  assert.equal(state.applies, 1);
});

test('no changes on discovery error, pre-existing failure or unmanaged link', async t => {
  const { host, state, targets, before } = fixture(t);
  await assert.rejects(update(host, async () => { throw new Error('offline'); }, bundle), /offline/);
  state.broken = true;
  await assert.rejects(update(host, tip, bundle), /pending or failed/);
  assert.deepEqual(targets(), before);
  const link = join(host.links, 'voice');
  unlinkSync(link);
  symlinkSync('local', link);
  await assert.rejects(update(host, tip, bundle), /not managed/);
  assert.equal(readlinkSync(link), 'local');
  assert.equal(state.applies, 0);
});

test('failed post-apply health restores the whole selection and quarantines that SHA', async t => {
  const { host, state, targets, before } = fixture(t);
  const run = host.cli;
  host.cli = (...args) => {
    if (args[0] === 'apply') state.broken = state.applies === 0;
    return run(...args);
  };
  await assert.rejects(update(host, tip, bundle), /pending or failed/);
  assert.deepEqual(targets(), before);
  assert.equal(state.applies, 2);
  await update(host, tip, () => assert.fail('retry of failed SHA'));
  assert.equal(state.applies, 2);
});

test('interrupted switch is recovered before going online; rollback failure preserves journal', async t => {
  const { host, state, before, targets } = fixture(t);
  const name = 'voice';
  const link = join(host.links, name);
  const old = readlinkSync(link);
  mkdirSync(host.root);
  const after = join(install(bundle(sha, name), sha, host.root, true), name);
  const journal = join(host.root, 'pending.json');
  writeFileSync(journal, JSON.stringify({ sha, changes: [{ name, before: old, after }] }));
  unlinkSync(link);
  symlinkSync(after, link);
  const offline = async () => assert.fail('should not check GitHub');
  state.broken = true;
  await assert.rejects(update(host, offline, bundle), /pending or failed/);
  assert.ok(existsSync(journal));
  state.broken = false;
  await update(host, offline, bundle);
  assert.deepEqual(targets(), before);
  assert.ok(!existsSync(journal));
});

test('plugin validation failure does not switch links; CLI apply failure rolls them back', async t => {
  const { host, state, targets, before } = fixture(t);
  const run = host.cli;
  host.cli = (...args) => {
    if (args[1] === 'check') throw new Error('invalid plugin');
    return run(...args);
  };
  await assert.rejects(update(host, tip, bundle), /invalid plugin/);
  assert.equal(state.applies, 0);
  assert.deepEqual(targets(), before);
  let first = true;
  host.cli = (...args) => {
    if (args[0] === 'apply' && first) {
      first = false;
      assert.notDeepEqual(targets(), before);
      throw new Error('apply failed');
    }
    return run(...args);
  };
  await assert.rejects(update(host, tip, bundle), /apply failed/);
  assert.deepEqual(targets(), before);
  assert.equal(state.applies, 1);
});

test('link switches and rollback work with releases on a different mount', async t => {
  const { host, targets, state } = fixture(t);
  // Reproduce the systemd ReadWritePaths mount boundary without privileged mounts.
  if (!existsSync('/dev/shm') || statSync('/dev/shm').dev === statSync(host.links).dev) {
    return t.skip('requires a separate /dev/shm mount');
  }
  const releases = mkdtempSync('/dev/shm/pi-updates-');
  t.after(() => rmSync(releases, { recursive: true, force: true }));
  host.root = releases;
  const entries = readdirSync(host.links);
  await update(host, tip, bundle);
  const working = targets();
  assert.equal(state.applies, 1);
  assert.equal(pulledRevision(releases, 'voice', readlinkSync(join(host.links, 'voice'))), sha);
  const run = host.cli;
  host.cli = (...args) => {
    if (args[0] === 'apply') state.broken = state.applies === 1;
    return run(...args);
  };
  await assert.rejects(update(host, async () => 'c'.repeat(40), bundle), /pending or failed/);
  assert.equal(state.applies, 3);
  assert.deepEqual(targets(), working);
  assert.deepEqual(readdirSync(host.links), entries);
});
