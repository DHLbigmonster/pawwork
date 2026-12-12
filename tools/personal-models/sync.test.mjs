import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, link, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const directory = dirname(fileURLToPath(import.meta.url));
const cli = join(directory, 'sync.mjs');
const catalog = JSON.parse(await readFile(join(directory, 'catalog.json'), 'utf8')).models;
const entry = catalog.find(model => model.contextWindow && model.name && typeof model.reasoningEfforts === 'object');
assert(entry, 'fixtures exercise a fully described catalog model');
const pathName = 'cordis.patch.yml';
const profile = (provider = '{}', separator = '\n') => [
  '# profile comment',
  '- id: llm-pi-ai',
  '  name: "@deepseek-ai/dsh-llm-pi-ai"',
  '  config:',
  '    providers:',
  `      openai-codex:${provider}`,
  '      another-provider: {test: true} # unrelated',
  '- id: agent-default-model',
  '  config: {provider: openai-codex, model: user-default} # preserve default',
  '# end of profile',
  '',
].join(separator);
const run = (fixture, mode) => {
  const parser = process.env.PAWWORK_TEST_YAML_FROM;
  const result = spawnSync(process.execPath, [cli, mode, '--profile', fixture, ...(parser ? ['--yaml-from', parser] : [])], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  return result;
};
async function fixture(t, source) {
  const folder = await mkdtemp(join(directory, '.sync-test-'));
  // The path is assigned by mkdtemp under this test's own directory; no existing profile is used.
  t.after(() => rm(folder, { recursive: true, force: true }));
  const filename = join(folder, pathName);
  await writeFile(filename, source, { mode: 0o600 });
  return { folder, filename, read: () => readFile(filename, 'utf8') };
}
function assertSuccess(result) { assert.equal(result.status, 0, result.stderr); }

const longProfile = profile(`
        transport: sse # route setting
        models:
          # model comment
          - id: ${entry.id} # keep id comment
            name: "Old Name" # keep inline comment
            contextWindow: 999
            reasoningEfforts:
              low: previous # keep nested comment
              minimal: low # keep user-only nested field
            compat: {supportsStrictTools: false} # preserve user field
          - id: user-default # keep unmanaged model
            name: 'Local title'
            vendorSetting: {enabled: true}
        # after list
        timeoutMs: 100 # provider field`);

test('check detects drift without writes and reports only public model IDs', async t => {
  const item = await fixture(t, longProfile);
  const before = await stat(item.filename);
  const result = run(item.folder, 'check');
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stdout, /Would apply:/);
  assert.doesNotMatch(result.stdout, /Local title|user-default|vendorSetting/u);
  assert.equal(await item.read(), longProfile);
  const after = await stat(item.filename);
  assert.equal(before.ino, after.ino);
  assert.equal(before.mtimeMs, after.mtimeMs);
  assert.deepEqual(await readdir(item.folder), [pathName]);
});

test('apply preserves comments, extra fields, unknown models, mode and defaults; rerun is a no-op', async t => {
  const item = await fixture(t, longProfile);
  const result = run(item.folder, 'apply');
  assertSuccess(result);
  assert.match(result.stdout, /Applied:/);
  const saved = await item.read();
  assert.ok(saved.includes(`name: ${JSON.stringify(entry.name)} # keep inline comment`));
  assert.ok(saved.includes(`contextWindow: ${entry.contextWindow}`));
  assert.ok(saved.includes(`low: ${JSON.stringify(entry.reasoningEfforts.low)} # keep nested comment`));
  for (const snippet of [
    'transport: sse # route setting', '# model comment', `id: ${entry.id} # keep id comment`,
    'minimal: low # keep user-only nested field', 'compat: {supportsStrictTools: false} # preserve user field',
    "- id: user-default # keep unmanaged model\n            name: 'Local title'\n            vendorSetting: {enabled: true}",
    '# after list\n        timeoutMs: 100 # provider field',
    '      another-provider: {test: true} # unrelated\n- id: agent-default-model\n  config: {provider: openai-codex, model: user-default} # preserve default\n# end of profile\n',
  ]) assert.ok(saved.includes(snippet), snippet);
  for (const { id } of catalog) assert.ok(saved.includes(id), id);
  const before = await stat(item.filename);
  if (process.platform !== 'win32') assert.equal(before.mode & 0o777, 0o600);
  assertSuccess(run(item.folder, 'check'));
  assertSuccess(run(item.folder, 'apply'));
  const after = await stat(item.filename);
  assert.equal(before.ino, after.ino);
  assert.equal(before.mtimeMs, after.mtimeMs);
  assert.equal(await item.read(), saved);
  assert.deepEqual(await readdir(item.folder), [pathName]);
});

test('supports missing models in an empty provider; preserves CRLF', async t => {
  const original = profile(' {} # empty route', '\r\n');
  const item = await fixture(t, original);
  assertSuccess(run(item.folder, 'apply'));
  const saved = await item.read();
  assert.ok(saved.includes('} # empty route\r\n'));
  assert.ok(!saved.replaceAll('\r\n', '').includes('\n'));
  assertSuccess(run(item.folder, 'check'));
});

test('supports block missing models and an already configured simple flow list', async t => {
  for (const original of [profile('\n        transport: sse # preserve'), profile(` {models: [{id: ${entry.id}, name: old}, {id: test-extra}]}`)]) {
    const item = await fixture(t, original);
    assertSuccess(run(item.folder, 'apply'));
    const saved = await item.read();
    assert.ok(saved.includes('test-extra') || saved.includes('transport: sse # preserve'));
    assertSuccess(run(item.folder, 'check'));
  }
});

test('appends nested fields and sequence items sharing EOF without disturbing absent trailing newline', async t => {
  const item = await fixture(t, `- id: llm-pi-ai\n  config:\n    providers:\n      openai-codex:\n        models:\n          - id: ${entry.id}`);
  assertSuccess(run(item.folder, 'apply'));
  const saved = await item.read();
  assert.ok(!saved.endsWith('\n'));
  assertSuccess(run(item.folder, 'check'));
});

test('unsupported or ambiguous YAML fails closed in check and apply', async t => {
  const cases = [
    'foo: bar\n',
    profile(' &base {models: []}').replace('{test: true}', '*base'),
    profile(' !test {models: []}'),
    profile(' {models: [], models: []}'),
    profile(' {modelOverrides: {x: {name: y}}}'),
    profile(' {models: [{id: x}, {id: x}]}'),
    `${profile(' {}')}---\n[]\n`,
    profile(`\n        models:\n          - id: ${entry.id}\n            name: |-\n              private-value`),
    profile(`\n        models:\n          - id: ${entry.id}\n            input:\n              # internal note must not be lost\n              - text`),
    profile(' {}').replace('- id: agent-default-model', '- id: llm-pi-ai'),
    profile(' {}').replace('      another-provider:', '      openai-codex:'),
  ];
  for (const original of cases) {
    const item = await fixture(t, original);
    for (const mode of ['check', 'apply']) {
      const result = run(item.folder, mode);
      assert.equal(result.status, 1, `expected refusal: ${result.stdout}`);
      assert.doesNotMatch(result.stderr, /private-value/u);
      assert.equal(await item.read(), original);
      assert.deepEqual(await readdir(item.folder), [pathName]);
    }
  }
});

test('refuses linked targets and preserves linked contents', async t => {
  if (process.platform === 'win32') return t.skip('symlink permission depends on Windows Developer Mode');
  const item = await fixture(t, profile(' {}'));
  const target = await fixture(t, profile(' {}'));
  await rm(item.filename);
  await symlink(target.filename, item.filename);
  assert.equal(run(item.folder, 'apply').status, 1);
  assert.equal(await target.read(), profile(' {}'));
  await rm(item.filename);
  await link(target.filename, item.filename);
  assert.equal(run(item.folder, 'apply').status, 1);
  assert.equal(await target.read(), profile(' {}'));
});
