// Operator side. Fetch just the reviewed commit into a fresh bare repository;
// never copy a checkout, follow links, run filters or use the current branch.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Bundle, check, selection } from '../server/plugins.ts';

export function pack(commit: string, csv: string, local?: string): Bundle {
  const names = selection(csv);
  const bundle: Bundle = { commit, plugins: [] };
  check(bundle, commit);
  if (!names.length) return bundle;
  const source = local ? pathToFileURL(realpathSync(local)).href : 'https://github.com/omnesiac/pi-roam-plugins.git';
  const cwd = mkdtempSync(join(tmpdir(), 'pi-plugins-'));
  // Never inherit another checkout's index/object paths (e.g. when invoked in a Git hook).
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const git = (...args: string[]) => execFileSync('git', ['--no-replace-objects', ...args], { cwd, env });
  try {
    git('init', '--bare', '--quiet');
    git('-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', source, commit);
    if (git('rev-parse', '--verify', 'FETCH_HEAD^{commit}').toString().trim() !== commit) {
      throw new Error('Git did not return the pinned plugin commit');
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
  process.stdout.write(JSON.stringify(pack(process.argv[2]!, PI_ROAM_PLUGINS_ENABLED, PI_ROAM_PLUGINS)));
}
