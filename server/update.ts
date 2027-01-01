// The timer runs this file as pi, never root. No SSH, AWS or GitHub login.
import { execFileSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pack } from './pack.ts';
import { type Bundle, ids, install, pulledRevision, selection, updateRoot } from './plugins.ts';

const repo = 'omnesiac/pi-roam-plugins';
const revision = /^[a-f0-9]{40}$/;
async function github(path: string) {
  const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
    redirect: 'error', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'pi-roam-plugin-updater' },
  });
  if (!response.ok) throw new Error(`GitHub API: ${response.status}`);
  return response.json() as Promise<unknown>;
}

// Only push runs on this exact main commit. PR, fork and manual runs don't count.
export async function candidate(skip: (sha: string) => boolean, get = github) {
  const ref = await get('git/ref/heads/main') as { ref: string; object: { type: string; sha: string } };
  const sha = ref.object.sha;
  if (ref.ref !== 'refs/heads/main' || ref.object.type !== 'commit' || !revision.test(sha)) {
    throw new Error('Unexpected GitHub main ref');
  }
  if (skip(sha)) return;
  for (const file of ['check.yml', 'artifacts.yml']) {
    const runs = await get(`actions/workflows/${file}/runs?branch=main&event=push&head_sha=${sha}&per_page=1`) as {
      workflow_runs: { path: string; head_sha: string; head_branch: string; event: string;
        head_repository: { full_name: string }; status: string; conclusion: string | null }[];
    };
    const run = runs.workflow_runs[0];
    if (!run || run.path !== `.github/workflows/${file}` || run.head_sha !== sha || run.head_branch !== 'main' ||
        run.event !== 'push' || run.head_repository.full_name !== repo || run.status !== 'completed' ||
        run.conclusion !== 'success') {
      console.log(`Waiting for successful ${file} on ${sha}`);
      return;
    }
  }
  return sha;
}

export interface Host {
  root: string;
  links: string;
  opt: string;
  pin: string;
  enabled: string;
  cli: (...args: string[]) => string;
}

type Change = { name: string; before: string; after: string };
type Transaction = { sha: string; changes: Change[] };

// Never replace an unrelated entry, including one changed since preflight.
function switchLink(host: Host, name: string, expected: string, target: string) {
  const link = join(host.links, name);
  const current = readlinkSync(link);
  if (current === target) return;
  if (current !== expected) throw new Error(`Unexpected ${name} link; manual review needed`);
  // systemd can mount the two ReadWritePaths separately even on a single disk.
  // Rename within the destination mount for both rollout and rollback.
  const tmp = mkdtempSync(join(host.links, '.link-'));
  try {
    symlinkSync(target, join(tmp, 'new'));
    renameSync(join(tmp, 'new'), link);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function healthy(host: Host, names: string[]) {
  const { plugins } = JSON.parse(host.cli('plugin', 'list', '--json')) as {
    plugins: { name: string; origin: string; state: string; needs: string[] }[];
  };
  // Apply is global, not scoped to one plugin. Leave other outstanding edits to the operator.
  if (plugins.some(p => p.state !== 'loaded' && p.state !== 'off')) throw new Error('Pi has pending or failed plugins');
  for (const name of names) {
    const rows = plugins.filter(p => p.name === ids.get(name));
    if (rows.length !== 1 || rows[0]?.origin !== 'yours' || rows[0].state !== 'loaded' || rows[0].needs.length) {
      throw new Error(`${name} must be installed, enabled and healthy`);
    }
  }
}

export async function update(host: Host, discover = candidate, download = pack) {
  const names = selection(host.enabled);
  if (!names.length || !revision.test(host.pin)) throw new Error('Missing update selection or pin');
  const { root, links } = host;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory() || !lstatSync(links).isDirectory()) throw new Error('Expected real directories');
  const pending = join(root, 'pending.json');
  const rejected = join(root, 'rejected');
  const pinned = (name: string) => join(host.opt, `pi-roam-plugins-${host.pin.slice(0, 12)}`, 'plugins', name);
  const previous = (name: string, path: string) => {
    if (path === pinned(name)) return host.pin;
    const sha = pulledRevision(root, name, path);
    if (!sha) throw new Error(`${name} is not managed by setup`);
    return sha;
  };
  function rollback({ sha, changes }: Transaction) {
    if (!revision.test(sha) || !changes.length) throw new Error('Invalid update journal');
    for (const { name, before, after } of changes) {
      if (!names.includes(name) || pulledRevision(root, name, after) !== sha || !previous(name, before)) {
        throw new Error('Update settings changed during recovery; inspect pending.json');
      }
    }
    for (const { name, before, after } of changes) switchLink(host, name, after, before);
    host.cli('apply');
    healthy(host, changes.map(c => c.name));
    writeFileSync(rejected, sha);
    unlinkSync(pending);
    console.error(`Rolled back ${sha}; won't retry that revision automatically`);
  }
  // Recover before any network operation, including after a timeout or a reboot.
  if (existsSync(pending)) {
    rollback(JSON.parse(readFileSync(pending, 'utf8')));
    return;
  }
  const prior = names.map(name => {
    const before = readlinkSync(join(links, name));
    return { name, before, commit: previous(name, before) };
  });
  const bad = existsSync(rejected) ? readFileSync(rejected, 'utf8') : undefined;
  const sha = await discover(s => s === bad || prior.every(p => p.commit === s));
  if (!sha) return;
  const bundle: Bundle = download(sha, host.enabled, undefined, prior.map(p => p.commit));
  const parent = install(bundle, sha, root, true);
  const changes = prior.filter(p => p.commit !== sha).map(({ name, before }) => {
    const after = join(parent, name);
    host.cli('plugin', 'check', after);
    return { name, before, after };
  });
  healthy(host, names);
  const tx = { sha, changes };
  const temp = join(root, 'next.json');
  writeFileSync(temp, JSON.stringify(tx));
  renameSync(temp, pending);
  try {
    for (const { name, before, after } of changes) switchLink(host, name, before, after);
    host.cli('apply');
    healthy(host, names);
    unlinkSync(pending);
    console.log(`Applied ${sha}: ${names.join(', ')}`);
  } catch (error) {
    rollback(tx);
    throw error;
  }
}

if (import.meta.main) {
  if (process.getuid?.() !== 1500) throw new Error('Run only as the pi service user');
  const [pin, enabled] = process.argv.slice(2);
  await update({
    root: updateRoot, links: '/data/home/.config/pi/plugins', opt: '/opt', pin: pin ?? '', enabled: enabled ?? '',
    cli: (...args) => {
      try {
        return execFileSync('/usr/local/lib/pi-roam', args, {
          encoding: 'utf8', stdio: 'pipe', timeout: 90000,
        });
      } catch {
        throw new Error(`Pi Roam ${args.slice(0, 2).join(' ')} failed`);
      }
    },
  });
}
