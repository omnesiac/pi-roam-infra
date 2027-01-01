// Operator and timer share one packer. Fetch the exact commit into a fresh bare repository;
// never copy a checkout, follow links, run filters or use the current branch.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Bundle, check, selection } from './plugins.ts';

export function pack(commit: string, csv: string, local?: string, previous: string[] = []): Bundle {
  const names = selection(csv);
  const bundle: Bundle = { commit, plugins: [] };
  check(bundle, commit);
  if (!names.length) return bundle;
  const source = local ? pathToFileURL(realpathSync(local)).href : 'https://github.com/omnesiac/pi-roam-plugins.git';
  const cwd = mkdtempSync(join(tmpdir(), 'pi-plugins-'));
  // Never inherit another checkout's index/object paths (e.g. when invoked in a Git hook).
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  if (previous.length) {
    // Timer: don't inherit the agent's login, URL rewrites or credential helpers.
    Object.assign(env, { HOME: cwd, XDG_CONFIG_HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: local ? 'file' : 'https', GIT_TERMINAL_PROMPT: '0' });
  }
  const git = (...args: string[]) => execFileSync('git', ['--no-replace-objects', ...args], { cwd, env, stdio: 'pipe' });
  try {
    git('init', '--bare', '--quiet');
    git('-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', ...(previous.length ? [] : ['--depth=1']), '--no-tags', '--no-recurse-submodules', source, commit);
    if (git('rev-parse', '--verify', 'FETCH_HEAD^{commit}').toString().trim() !== commit) {
      throw new Error('Git did not return the pinned plugin commit');
    }
    // Never roll an installation backwards on a stale API response or rewritten branch.
    for (const sha of new Set(previous)) {
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Invalid previous revision');
      git('merge-base', '--is-ancestor', sha, commit);
    }
    for (const name of names) {
      const prefix = `plugins/${name}/`;
      const entries = git('ls-tree', '-rz', commit, '--', prefix).toString().split('\0');
      const files: Record<string, string> = Object.create(null);
      for (const entry of entries) {
        if (!entry) continue;
        const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
        if (!match || !match[2]!.startsWith(prefix)) throw new Error(`Expected regular files under ${prefix}`);
        files[match[2]!.slice(prefix.length)] = git('cat-file', 'blob', match[1]!).toString('base64');
      }
      bundle.plugins.push({ name, files });
    }
    check(bundle, commit);
    return bundle;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { PI_ROAM_PLUGINS_ENABLED = '', PI_ROAM_PLUGINS } = process.env;
  const channel = process.env.PI_ROAM_PLUGIN_UPDATES ?? 'pinned';
  if (channel !== 'pinned' && (channel !== 'checked-main' || !PI_ROAM_PLUGINS_ENABLED || PI_ROAM_PLUGINS)) {
    throw new Error('PI_ROAM_PLUGIN_UPDATES: expected pinned or checked-main with selected public plugins');
  }
  process.stdout.write(JSON.stringify(pack(process.argv[2]!, PI_ROAM_PLUGINS_ENABLED, PI_ROAM_PLUGINS)));
}
