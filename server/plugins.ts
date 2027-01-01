// Shared by the operator's packer and the server. No plugin archives, extraction or
// package scripts on the server: just regular files from a reviewed Git revision.
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const ids = new Map([
  ['commit-viewer', 'jsonp.commits'],
  ['subscription-usage', 'jsonp.subscription-usage'],
  ['voice', 'jsonp.voice'],
]);

export function selection(csv: string): string[] {
  const names = csv === '' ? [] : csv.split(',');
  if (new Set(names).size !== names.length || names.some((name) => !ids.has(name))) {
    throw new Error('PI_ROAM_PLUGINS_ENABLED: use unique comma-separated names: commit-viewer,subscription-usage,voice');
  }
  return names;
}

export type Bundle = { commit: string; plugins: { name: string; files: Record<string, string> }[] };

export function check(bundle: Bundle, commit: string) {
  if (!/^[a-f0-9]{40}$/.test(commit) || bundle.commit !== commit) throw new Error('Invalid plugin pin');
  const names = new Set<string>();
  for (const { name, files } of bundle.plugins) {
    if (!ids.has(name) || names.has(name)) throw new Error('Invalid plugin selection');
    names.add(name);
    for (const [path, data] of Object.entries(files)) {
      const safe = path.split('/').every((part) =>
        /^[a-zA-Z0-9._-]+$/.test(part) && !['.', '..', '.git'].includes(part.toLowerCase()));
      if (!safe || typeof data !== 'string') throw new Error('Invalid plugin file');
    }
    const manifest = files['plugin.json'];
    if (!manifest || JSON.parse(Buffer.from(manifest, 'base64').toString()).name !== ids.get(name)) {
      throw new Error(`Missing or wrong plugin.json for ${name}`);
    }
  }
}

// Includes old, all-plugin installs. Never merge files into an existing tree.
function matches(dir: string, files: Record<string, string>) {
  let count = 0;
  function visit(prefix: string): boolean {
    return readdirSync(join(dir, prefix), { withFileTypes: true }).every((entry) => {
      const path = prefix + entry.name;
      if (entry.isDirectory()) return visit(`${path}/`);
      count++;
      return entry.isFile() && readFileSync(join(dir, path), 'base64') === files[path];
    });
  }
  return visit('') && count === Object.keys(files).length;
}

export function install(bundle: Bundle, pin: string, opt: string, fullPin = false) {
  check(bundle, pin);
  // Retain the original path, including on a replacement host with a surviving data disk.
  const release = join(opt, `pi-roam-plugins-${fullPin ? pin : pin.slice(0, 12)}`);
  const parent = join(release, 'plugins');
  if (!bundle.plugins.length) return parent;
  for (const dir of [release, parent]) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o755 });
    if (!lstatSync(dir).isDirectory()) throw new Error(`Unexpected path: ${dir}`);
  }
  for (const { name, files } of bundle.plugins) {
    const dest = join(parent, name);
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isDirectory() || !matches(dest, files)) throw new Error(`${dest} differs; left alone`);
      continue;
    }
    const tmp = mkdtempSync(join(release, '.new-'));
    try {
      const src = join(tmp, name);
      for (const [path, data] of Object.entries(files)) {
        const file = join(src, path);
        mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
        writeFileSync(file, data, { encoding: 'base64', flag: 'wx', mode: 0o644 });
      }
      renameSync(src, dest);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return parent;
}

export const updateRoot = '/data/home/.local/share/pi-plugin-updates';

// Recognize only a specific managed release for this exact name, never a local checkout.
export function pulledRevision(root: string, name: string, target: string) {
  const sha = /pi-roam-plugins-([a-f0-9]{40})\/plugins\//.exec(target)?.[1];
  if (sha && target === join(root, `pi-roam-plugins-${sha}`, 'plugins', name)) return sha;
  return undefined;
}

// Only pi may touch the user-controlled home. No unlink, even for dangling links.
export function linkPlugins(bundle: Bundle, parent: string, links: string, releases = updateRoot) {
  if (!bundle.plugins.length) return;
  mkdirSync(links, { recursive: true, mode: 0o700 });
  const pending = [];
  for (const { name } of bundle.plugins) {
    const path = join(links, name);
    const target = join(parent, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) pending.push({ path, target });
    else if (entry.isSymbolicLink() && pulledRevision(releases, name, readlinkSync(path))) {
      if (!lstatSync(readlinkSync(path), { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`Missing pulled release for ${name}; inspect ${path}`);
      }
      // Repeating setup (including disabling polling) must not downgrade a pulled release.
    } else if (!entry.isSymbolicLink() || readlinkSync(path) !== target) {
      throw new Error(`${path} already exists; inspect and move it aside manually before switching versions`);
    }
  }
  for (const { path, target } of pending) symlinkSync(target, path);
}

if (import.meta.main) {
  const bundle: Bundle = JSON.parse(readFileSync(0, 'utf8'));
  process.umask(0o022); // Release files must be readable by pi even under a strict admin umask.
  const parent = install(bundle, process.argv[2]!, '/opt');
  process.setgroups!([]);
  process.setgid!('pi');
  process.setuid!('pi');
  linkPlugins(bundle, parent, '/data/home/.config/pi/plugins');
  console.log('==> Plugins requested:', bundle.plugins.map(({ name }) => name).join(', ') || 'none',
    '(existing links preserved)');
}
