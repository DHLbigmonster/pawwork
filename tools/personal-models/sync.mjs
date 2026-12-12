#!/usr/bin/env node
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const MAX_BYTES = 2 * 1024 * 1024;
const PROVIDER = 'openai-codex';
const ROW = 'llm-pi-ai';
const dangerous = new Set(['__proto__', 'constructor', 'prototype', '<<']);
const modelFields = new Set(['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat']);
const usage = 'Usage: node tools/personal-models/sync.mjs check|apply --profile <existing-profile-directory> [--yaml-from <dependency-directory>]';
class Refusal extends Error {}
function ensure(condition, message) { if (!condition) throw new Refusal(message); }
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (object, key) => Object.hasOwn(object, key);

function argumentsOf(args) {
  const [mode, ...options] = args;
  ensure(['check', 'apply'].includes(mode) && (options.length === 2 || options.length === 4), usage);
  const result = { mode };
  for (let i = 0; i < options.length; i += 2) {
    const key = ({ '--profile': 'profile', '--yaml-from': 'yamlFrom' })[options[i]];
    const value = options[i + 1];
    ensure((key === 'profile' || key === 'yamlFrom') && value && !value.startsWith('--') && !hasOwn(result, key), usage);
    result[key] = value;
  }
  ensure(result.profile, usage);
  return result;
}

function loadYaml(yamlFrom) {
  const tool = createRequire(import.meta.url);
  const desktop = createRequire(new URL('../../packages/desktop-electron/package.json', import.meta.url));
  const anchors = yamlFrom ? [createRequire(join(resolve(yamlFrom), 'package.json'))] : [tool, desktop];
  for (const from of anchors) {
    // pnpm may expose yaml only to the installed credentials package, not the desktop app.
    const candidates = [from];
    try { candidates.push(createRequire(from.resolve('@deepseek-ai/dsh-credentials-local/package.json'))); } catch {}
    for (const require of candidates) {
      try {
        const version = require('yaml/package.json').version;
        if (version.startsWith('2.')) return require('yaml');
      } catch {}
    }
  }
  throw new Refusal('YAML v2 is required. Install the repository dependencies or pass --yaml-from with a package directory that resolves yaml v2.');
}

async function readCatalog() {
  let catalog;
  try { catalog = JSON.parse(await readFile(new URL('./catalog.json', import.meta.url), 'utf8')); }
  catch { throw new Refusal('Cannot read catalog.json as JSON.'); }
  ensure(isObject(catalog) && Object.keys(catalog).length === 1 && Array.isArray(catalog.models) && catalog.models.length > 0, 'Catalog must have a nonempty models array.');
  const ids = new Set();
  function safeKeys(value) {
    if (Array.isArray(value)) value.forEach(safeKeys);
    else if (isObject(value)) for (const [key, child] of Object.entries(value)) {
      ensure(!dangerous.has(key) && /^[A-Za-z][\w-]*$/u.test(key), 'Catalog contains an unsupported key.');
      safeKeys(child);
    }
    else if (typeof value === 'number') ensure(Number.isFinite(value), 'Catalog numbers must be finite.');
  }
  for (const model of catalog.models) {
    ensure(isObject(model) && typeof model.id === 'string' && /^[a-z0-9][a-z0-9._-]*$/u.test(model.id) && !ids.has(model.id), 'Catalog model IDs must be valid and unique.');
    ids.add(model.id);
    ensure(Object.keys(model).every(key => modelFields.has(key)), 'Catalog contains an unsupported model field.');
    if (hasOwn(model, 'name')) ensure(typeof model.name === 'string' && model.name.trim(), 'Catalog names must be nonempty strings.');
    for (const key of ['contextWindow', 'maxTokens']) if (hasOwn(model, key)) {
      ensure(Number.isSafeInteger(model[key]) && model[key] > 0, 'Catalog token limits must be positive integers.');
    }
    if (hasOwn(model, 'input')) ensure(Array.isArray(model.input) && model.input.length && model.input.every(input => input === 'text' || input === 'image'), 'Catalog inputs must be text/image.');
    if (hasOwn(model, 'reasoningEfforts')) {
      const efforts = model.reasoningEfforts;
      const levels = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
      ensure(efforts === false || (isObject(efforts) && Object.keys(efforts).some(key => key !== 'off') && Object.entries(efforts).every(([key, wire]) => levels.has(key) && ((key === 'off' && wire === null) || (typeof wire === 'string' && wire.trim())))), 'Catalog reasoning levels are unsupported.');
    }
    if (hasOwn(model, 'compat')) ensure(isObject(model.compat), 'Catalog compat must be a mapping.');
    safeKeys(model);
  }
  return catalog.models;
}

function parseProfile(yaml, input) {
  const doc = yaml.parseDocument(input, { schema: 'core', strict: true, uniqueKeys: true, keepSourceTokens: true, prettyErrors: false });
  ensure(!doc.errors.length && !doc.warnings.length && !(/^%/mu.test(input)) && yaml.isSeq(doc.contents), 'Unsupported YAML: expected a single top-level patch sequence without custom directives or tags.');
  let targetRows = 0;
  yaml.visit(doc, (_key, node) => {
    ensure(!yaml.isAlias(node) && !node.anchor && !node.tag, 'Unsupported YAML: anchors, aliases and explicit tags are not supported.');
    if (yaml.isPair(node)) ensure(yaml.isScalar(node.key) && typeof node.key.value === 'string' && !dangerous.has(node.key.value), 'Unsupported YAML: mapping keys must be safe strings.');
    if (yaml.isMap(node) && node.get('id') === ROW) targetRows++;
  });
  const index = doc.contents.items.findIndex(row => yaml.isMap(row) && row.get('id') === ROW);
  ensure(targetRows === 1 && index >= 0, 'Expected exactly one top-level llm-pi-ai patch row.');
  const row = doc.contents.items[index];
  ensure(!row.has('group') && !row.has('insert') && (!row.has('name') || row.get('name') === '@deepseek-ai/dsh-llm-pi-ai'), 'The llm-pi-ai row is not a supported direct plugin patch.');
  const config = row.get('config', true);
  const providers = yaml.isMap(config) && config.get('providers', true);
  const provider = yaml.isMap(providers) && providers.get(PROVIDER, true);
  ensure(yaml.isMap(provider), 'Expected an existing llm-pi-ai config.providers.openai-codex mapping.');
  return { doc, index, provider };
}

function planSync(yaml, input, catalog) {
  ensure(!/[\u0000\r]/u.test(input.replaceAll('\r\n', '\n')), 'Unsupported YAML: invalid characters or line endings.');
  const newline = input.includes('\r\n') ? '\r\n' : '\n';
  ensure(newline === '\n' || !input.replaceAll('\r\n', '').includes('\n'), 'Unsupported YAML: mixed line endings.');
  const { doc, index, provider } = parseProfile(yaml, input);
  const original = doc.toJS({ maxAliasCount: 0 });
  const expected = structuredClone(original);
  const expectedProvider = expected[index].config.providers[PROVIDER];
  const models = provider.get('models', true);
  ensure(!provider.has('models') || yaml.isSeq(models), 'The existing models field must be a YAML sequence.');
  const overrides = provider.get('modelOverrides', true);
  ensure(!provider.has('modelOverrides') || (yaml.isMap(overrides) && overrides.items.length === 0), 'Nonempty or unsupported modelOverrides cannot be combined with an explicit models list.');
  const desired = expectedProvider.models ?? (expectedProvider.models = []);
  const oldModels = new Map();
  for (const [i, node] of (models?.items ?? []).entries()) {
    const id = yaml.isMap(node) && node.get('id');
    ensure(typeof id === 'string' && id.trim() && !oldModels.has(id), 'Expected unique, nonempty model IDs in mapping entries.');
    oldModels.set(id, { node, value: desired[i] });
  }

  const edits = [];
  const appends = new Map();
  function add(start, end, text) { edits.push({ start, end, text }); }
  function append(offset, text, block = false) {
    if (!appends.has(offset)) appends.set(offset, []);
    appends.get(offset).push({ text, block });
  }
  function linePrefix(offset) { return input.slice(input.lastIndexOf('\n', offset - 1) + 1, offset); }
  function blockEnd(node) {
    const end = node.range[1];
    ensure(end > 0 && (end === input.length || input[end - 1] === '\n'), 'Unsupported YAML: cannot locate a safe block insertion boundary.');
    return end;
  }
  const inline = value => JSON.stringify(value).replace(/\u0085|\u2028|\u2029/gu, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  function addFlow(node, elements, closing) {
    const [start, end] = node.range;
    const span = input.slice(start, end);
    ensure(span.endsWith(closing) && !/[\r\n#]/u.test(span) && !/,\s*.$/u.test(span), 'Unsupported YAML: cannot extend a multiline, commented, or trailing-comma flow collection.');
    append(end - 1, (node.items.length ? ', ' : '') + elements.join(', '));
  }
  function addFields(map, fields) {
    if (map.flow) {
      addFlow(map, fields.map(([key, value]) => `${inline(key)}: ${inline(value)}`), '}');
      return;
    }
    const prefix = linePrefix(map.items[0].key.range[0]);
    ensure(/^ *(?:- +)?$/u.test(prefix), 'Unsupported YAML: unexpected block mapping indentation.');
    const pad = ' '.repeat(prefix.length);
    append(blockEnd(map), fields.map(([key, value]) => `${pad}${key}: ${inline(value)}${newline}`).join(''), true);
  }
  function updateValue(node, value) {
    ensure(node?.range && node.range[0] < node.range[1], 'Unsupported YAML: cannot replace an implicit value.');
    const [start, end] = node.range;
    const span = input.slice(start, end);
    // Leave inline comments after the value alone. Do not discard comments within a value.
    ensure((yaml.isScalar(node) || node.flow) && !/[\r\n]/u.test(span) && (yaml.isScalar(node) || !span.includes('#')), 'Unsupported YAML: cannot replace a multiline block or a commented collection.');
    add(start, end, inline(value));
  }
  function mergeModel(map, actual, baseline) {
    const fields = [];
    for (const [key, value] of Object.entries(baseline)) {
      if (!hasOwn(actual, key)) {
        fields.push([key, value]);
        actual[key] = value;
      } else if (isObject(actual[key]) && isObject(value)) {
        const node = map.get(key, true);
        ensure(yaml.isMap(node), 'Unsupported YAML: expected a managed field mapping.');
        mergeModel(node, actual[key], value);
      } else if (!isDeepStrictEqual(actual[key], value)) {
        updateValue(map.get(key, true), value);
        actual[key] = value;
      }
    }
    if (fields.length) addFields(map, fields);
  }
  const added = [];
  const updated = [];
  for (const baseline of catalog) {
    const old = oldModels.get(baseline.id);
    if (!old) { added.push(baseline); continue; }
    const before = structuredClone(old.value);
    mergeModel(old.node, old.value, baseline);
    if (!isDeepStrictEqual(before, old.value)) updated.push(baseline.id);
  }
  if (added.length) {
    desired.push(...added);
    if (!models) addFields(provider, [['models', added]]);
    else if (models.flow) addFlow(models, added.map(inline), ']');
    else {
      const prefix = linePrefix(models.range[0]);
      ensure(/^ *$/u.test(prefix) && input[models.range[0]] === '-', 'Unsupported YAML: unexpected model sequence indentation.');
      append(blockEnd(models), added.map(model => `${prefix}- ${inline(model)}${newline}`).join(''), true);
    }
  }
  for (const [offset, chunks] of appends) {
    const block = chunks[0].block;
    ensure(chunks.every(chunk => chunk.block === block) && (block || chunks.length === 1), 'Unsupported YAML: ambiguous insertion boundary.');
    const prefix = block && input[offset - 1] !== '\n' ? newline : '';
    let text = prefix + chunks.map(chunk => chunk.text).join('');
    if (prefix && offset === input.length) text = text.slice(0, -newline.length);
    add(offset, offset, text);
  }
  let output = input;
  let boundary = input.length;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    ensure(end <= boundary, 'Unsupported YAML: overlapping edits.');
    output = output.slice(0, start) + text + output.slice(end);
    boundary = start;
  }
  const candidate = parseProfile(yaml, output).doc.toJS({ maxAliasCount: 0 });
  ensure(isDeepStrictEqual(candidate, expected), 'Refused an edit that would change YAML outside the intended model values.');
  return { output, added: added.map(model => model.id), updated };
}

async function readProfile(filename) {
  const before = await lstat(filename);
  ensure(before.isFile() && before.nlink === 1 && before.size <= MAX_BYTES, 'Expected a regular, unlinked-by-alias profile patch no larger than 2 MiB.');
  if (process.getuid) ensure(before.uid === process.getuid(), 'The current user must own the profile patch.');
  const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    ensure(stat.isFile() && stat.ino === before.ino && stat.dev === before.dev && stat.nlink === 1 && stat.size <= MAX_BYTES, 'Profile patch changed while opening it.');
    const data = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    ensure(offset === stat.size && stat.mtimeMs === after.mtimeMs && stat.ctimeMs === after.ctimeMs, 'Profile patch changed while reading it.');
    const bytes = data.subarray(0, offset);
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new Refusal('Profile patch is not valid UTF-8.'); }
    return { stat, bytes, text };
  } finally { await file.close(); }
}

async function atomicApply(filename, snapshot, output) {
  const temp = join(dirname(filename), `.${basename(filename)}.model-sync-${randomUUID()}.tmp`);
  let owned = false;
  try {
    const file = await open(temp, 'wx', 0o600);
    owned = true;
    try {
      await file.writeFile(output, 'utf8');
      if (process.getuid && (await file.stat()).gid !== snapshot.stat.gid) await file.chown(snapshot.stat.uid, snapshot.stat.gid);
      await file.chmod(snapshot.stat.mode & 0o777);
      await file.sync();
    } finally { await file.close(); }
    const latest = await readProfile(filename);
    const fields = ['dev', 'ino', 'mode', 'uid', 'gid', 'mtimeMs', 'ctimeMs'];
    ensure(fields.every(field => latest.stat[field] === snapshot.stat[field]) && latest.bytes.equals(snapshot.bytes), 'Profile patch changed since check; rerun after closing other profile editors.');
    await rename(temp, filename);
    owned = false;
  } finally {
    if (owned) await unlink(temp);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['-h', '--help'].includes(args[0])) { console.log(usage); return; }
  const { mode, profile, yamlFrom } = argumentsOf(args);
  const yaml = loadYaml(yamlFrom);
  const catalog = await readCatalog();
  const filename = join(await realpath(profile), 'cordis.patch.yml');
  const snapshot = await readProfile(filename);
  const { output, added, updated } = planSync(yaml, snapshot.text, catalog);
  if (output === snapshot.text) { console.log('Model list is in sync; nothing changed.'); return; }
  if (mode === 'apply') await atomicApply(filename, snapshot, output);
  console.log(`${mode === 'apply' ? 'Applied' : 'Would apply'}: ${added.length} model(s) added, ${updated.length} model(s) updated. Unmanaged models and default selection preserved.`);
  if (added.length) console.log(`Added: ${added.join(', ')}`);
  if (updated.length) console.log(`Updated: ${updated.join(', ')}`);
  if (mode === 'check') process.exitCode = 2;
}

main().catch(error => {
  // Raw parser/IO errors can include user configuration values; never print them.
  const detail = error instanceof Refusal ? error.message : (typeof error?.code === 'string' && /^[A-Z0-9_]+$/u.test(error.code) ? `I/O error (${error.code}).` : 'Cannot safely process the profile patch.');
  console.error(`Model sync: ${detail}`);
  process.exitCode = 1;
});
