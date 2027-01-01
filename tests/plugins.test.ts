import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pack } from '../server/pack.ts';
import { install, linkPlugins, selection, type Bundle } from '../server/plugins.ts';

const pin = 'a'.repeat(40);
const manifest = Buffer.from('{"name":"jsonp.voice"}').toString('base64');
const voice: Bundle = { commit: pin, plugins: [{ name: 'voice', files: { 'plugin.json': manifest } }] };

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'plugins test '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('empty selection does not access a source, create directories or alter existing plugins', (t) => {
  const dir = scratch(t);
  const bundle = pack(pin, '', join(dir, 'absent'));
  writeFileSync(join(dir, 'voice'), 'local');
  linkPlugins(bundle, install(bundle, pin, dir), dir);
  assert.deepEqual(readdirSync(dir), ['voice']);
  assert.equal(readFileSync(join(dir, 'voice'), 'utf8'), 'local');
});

test('only unique catalog names and immutable pins', () => {
  assert.deepEqual(selection('voice,commit-viewer,subscription-usage'), ['voice', 'commit-viewer', 'subscription-usage']);
  for (const csv of ['foo', 'voice,voice', '../voice', 'Voice', 'voice,', ',voice', 'voice, commit-viewer', '*', 'voice\n']) {
    assert.throws(() => selection(csv), /PI_ROAM_PLUGINS_ENABLED/);
  }
  assert.throws(() => pack('main', ''), /pin/);
});

// Synthetic Git objects, no working tree, identity config, remotes or network.
function fixture(dir: string) {
  const git = (input: string, ...args: string[]) =>
    execFileSync('git', args, { cwd: dir, input, encoding: 'utf8' }).trim();
  git('', 'init', '--quiet', '--bare');
  const blob = (data: string) => git(data, 'hash-object', '-w', '--stdin');
  const tree = (...entries: string[]) => git(`${entries.join('\n')}\n`, 'mktree');
  const files = tree(`100644 blob ${blob('{"name":"jsonp.voice"}')}\tplugin.json`,
    `100644 blob ${blob('hello')}\tweb.tsx`);
  const other = tree(`120000 blob ${blob('../voice')}\tlink`);
  const plugins = tree(`040000 tree ${files}\tvoice`, `040000 tree ${other}\tcommit-viewer`);
  const root = tree(`040000 tree ${plugins}\tplugins`);
  const who = 'test <test@example.com> 1700000000 +0000';
  return git(`tree ${root}\nauthor ${who}\ncommitter ${who}\n\nfixture\n`, 'hash-object', '-w', '-t', 'commit', '--stdin');
}

test('fetches an exact pin with no branch; transfers only chosen files and rejects Git symlinks', (t) => {
  const dir = scratch(t);
  const commit = fixture(dir);
  const bundle = pack(commit, 'voice', dir);
  assert.deepEqual(JSON.parse(JSON.stringify(bundle)), {
    commit, plugins: [{ name: 'voice', files: { 'plugin.json': manifest, 'web.tsx': 'aGVsbG8=' } }],
  });
  assert.throws(() => pack(commit, 'commit-viewer', dir), /regular files/);
  assert.throws(() => pack(commit, 'subscription-usage', dir), /plugin.json/);
});

test('checked updates require the new Git object to descend from the installed commit', (t) => {
  const dir = scratch(t);
  const first = fixture(dir);
  const tree = execFileSync('git', ['rev-parse', `${first}^{tree}`], { cwd: dir, encoding: 'utf8' }).trim();
  const who = 'test <test@example.com> 1700000001 +0000';
  const second = execFileSync('git', ['hash-object', '-w', '-t', 'commit', '--stdin'], {
    cwd: dir, encoding: 'utf8',
    input: `tree ${tree}\nparent ${first}\nauthor ${who}\ncommitter ${who}\n\nnext\n`,
  }).trim();
  assert.equal(pack(second, 'voice', dir, [first]).commit, second);
  assert.throws(() => pack(first, 'voice', dir, [second]));
});

test('server checks pin, paths, names and manifests before writing files', (t) => {
  const dir = scratch(t);
  assert.throws(() => install(voice, 'b'.repeat(40), dir), /pin/);
  const bad = (name: string, files: Record<string, string>) =>
    install({ commit: pin, plugins: [{ name, files }] }, pin, dir);
  assert.throws(() => bad('../voice', {}), /selection/);
  assert.throws(() => bad('commit-viewer', { 'plugin.json': manifest }), /plugin.json/);
  for (const path of ['../escape', 'dir/../file', '.git/config', '/absolute']) {
    assert.throws(() => bad('voice', { 'plugin.json': manifest, [path]: '' }), /Invalid plugin file/);
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('additive and repeatable, also with a legacy release; never overwrites changed files', (t) => {
  const dir = scratch(t);
  const links = join(dir, 'links');
  const parent = install(voice, pin, dir);
  const file = join(parent, 'voice/plugin.json');
  const both = structuredClone(voice);
  both.plugins.push({ name: 'commit-viewer', files: {
    'plugin.json': Buffer.from('{"name":"jsonp.commits"}').toString('base64'), 'src/test.ts': '',
  } });
  for (const bundle of [voice, both, both, voice]) linkPlugins(bundle, install(bundle, pin, dir), links);
  assert.deepEqual(readdirSync(links).sort(), ['commit-viewer', 'voice']);
  assert.equal(readlinkSync(join(links, 'voice')), join(dir, `pi-roam-plugins-${pin.slice(0, 12)}/plugins/voice`));
  assert.equal(readFileSync(file, 'base64'), manifest);
  writeFileSync(file, 'different');
  assert.throws(() => install(voice, pin, dir), /differs/);
  assert.equal(readFileSync(file, 'utf8'), 'different');
});

test('never adopts local paths or switches installed versions, even on a broken link', (t) => {
  const dir = scratch(t);
  const links = join(dir, 'links');
  const target = join(links, 'voice');
  mkdirSync(links);
  for (const kind of ['directory', 'file', 'link']) {
    if (kind === 'directory') mkdirSync(target);
    else if (kind === 'file') writeFileSync(target, 'local');
    else symlinkSync('different-release', target);
    assert.throws(() => linkPlugins(voice, dir, links), /already exists/);
    if (kind === 'link') assert.equal(readlinkSync(target), 'different-release');
    else assert.ok(existsSync(target));
    rmSync(target, { recursive: true });
  }
});
