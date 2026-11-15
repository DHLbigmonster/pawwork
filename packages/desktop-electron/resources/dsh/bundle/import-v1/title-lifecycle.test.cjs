'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { buildDshSession } = require('./import-v1.cjs');

// Resolve the same installed DSH services as the desktop, not a second SDK or
// an invented SessionStore mock. No importer apply(), user homes, model, or
// network is involved; only the exported single-session importer is invoked.
const fromDesktop = createRequire(path.resolve(__dirname, '../../../../package.json'));
const fromDsh = createRequire(fromDesktop.resolve('@deepseek-ai/dsh/package.json'));
const load = (name) => import(pathToFileURL(fromDsh.resolve(name)).href);

async function realServices(root) {
  const { Context } = await load('@deepseek-ai/cordis');
  const { Session, SessionStore } = await load('@deepseek-ai/dsh-session');
  const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection');
  const { AgentRegistry } = await load('@deepseek-ai/dsh-agent');
  const { SessionTitleService } = await load('@deepseek-ai/dsh-session-title');
  const jsonl = await load('@deepseek-ai/dsh-session-persistence-jsonl');
  const ctx = new Context();
  const fibers = [];
  const setup = async (plugin, config) => {
    const fiber = ctx.plugin(plugin, config);
    fibers.push(fiber);
    await fiber;
  };
  try {
    await setup(SessionStore);
    await setup(SessionProjectionRegistry);
    await setup(AgentRegistry);
    await setup(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 128, maxTitleBytes: 256 });
    await setup(jsonl, { root });
  } catch (error) {
    for (const fiber of fibers.reverse()) await fiber.dispose();
    throw error;
  }
  return {
    ctx,
    Session,
    dispose: async () => { for (const fiber of fibers.reverse()) await fiber.dispose(); },
  };
}

function sourceSession(cwd, id = 'title-lifecycle') {
  return buildDshSession({
    id,
    title: '原始会话标题 · preserved title',
    cwd,
    createdAt: 1_000,
    version: 'v1-test',
    archivedAt: null,
    messages: [{
      id: 'v1-human', createdAt: 1_001, updatedAt: 1_001,
      data: { role: 'user' },
      parts: [{ id: 'v1-text', createdAt: 1_001, updatedAt: 1_001, data: { type: 'text', text: 'A different first prompt, not the saved title.' } }],
    }],
  });
}

async function storedSession(ctx, id) {
  const handle = await ctx.sessionPersistence.open(id, 'read');
  try {
    const { events } = await handle.read();
    return { header: handle.header, inheritedEventCount: handle.inheritedEventCount, events };
  } finally {
    await handle.close();
  }
}

test('fresh v1 import persists its explicit title across a cold JSONL reopen', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pawwork-import-title-'));
  const storage = path.join(root, 'sessions');
  let services;
  let cold;
  try {
    services = await realServices(storage);
    const { ctx } = services;
    const imported = sourceSession(root);
    const persisted = [];
    const attached = [];
    const titleEvents = [];
    ctx.on('session/event', (session, event) => {
      if (session.id === imported.id && event.type === 'session/title') titleEvents.push(event);
    });
    // These unrelated adapters are deliberately tiny; title, projection,
    // live lifecycle, write ownership, append, flush and reopen are all real.
    ctx.provide('attachments', { saveImage: async () => { throw new Error('text-only import must not save an image'); } });
    ctx.provide('workspaceRegistry', {
      create: async (cwd) => {
        assert.equal(cwd, root);
        return { attachSession: async (id) => { attached.push(id); } };
      },
    });
    const { createDshSessionImporter } = await import(pathToFileURL(path.join(__dirname, 'index.mjs')).href);
    const importSession = createDshSessionImporter(ctx, (id) => { persisted.push(id); });
    assert.equal(await importSession(imported), 'attached');
    assert.equal(ctx.sessions.get(imported.id), undefined, 'imported sessions must retire from the live store');
    assert.deepEqual(persisted, [imported.id]);
    assert.deepEqual(attached, [imported.id]);
    assert.ok(titleEvents.some((event) => event.data.title === imported.title), 'explicit rename must commit after announcement');
    const stored = await storedSession(ctx, imported.id);
    assert.deepEqual(stored.events.slice(0, imported.seed.length), imported.seed, 'the entire original seed must survive');
    assert.equal(stored.events.filter((event) => event.type === 'session/title').at(-1)?.data.title, imported.title,
      'sessions.flush alone must not silently omit the newly appended title from the write handle');

    // A second Context and backend instance prevent an in-memory title fold or
    // cached handle from making a non-durable rename look like a successful import.
    await services.dispose();
    services = undefined;
    cold = await realServices(storage);
    const reopened = await storedSession(cold.ctx, imported.id);
    assert.equal(reopened.header.id, imported.id);
    const title = reopened.events.filter((event) => event.type === 'session/title').at(-1);
    assert.equal(title?.data.title, imported.title);
    assert.equal(title.data.source.kind, 'user', 'the v1 title must stay explicitly pinned, not become an automatic fallback');
    const replayed = cold.Session.create(imported.id, reopened.events, reopened.header, reopened.inheritedEventCount);
    assert.equal(cold.ctx.sessionTitle.get(replayed)?.title, imported.title, 'the real title service must reconstruct the cold log');
    assert.equal(cold.ctx.sessionProjections.stateOf(replayed, 'title'), imported.title);
    assert.equal(cold.ctx.sessions.get(imported.id), undefined, 'cold inspection must not publish a live session');
  } finally {
    await cold?.dispose();
    await services?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('real rc3 lifecycle rejects the old enter-rename-before-announce order after the seed was saved', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pawwork-import-readonly-'));
  let services;
  try {
    services = await realServices(path.join(root, 'sessions'));
    const { ctx } = services;
    const imported = sourceSession(root, 'old-order');
    const session = ctx.sessions.prepare(imported.id, { seed: imported.seed, meta: imported.meta });
    const handle = await ctx.sessionPersistence.create(session.header, { inheritedEventCount: session.inheritedEventCount });
    let detach;
    try {
      await handle.append(session.snapshotEvents());
      detach = ctx.sessions.enter(session);
      assert.equal(ctx.sessions.get(session.id), session, 'entered is live but still read-only');
      assert.throws(() => ctx.sessionTitle.rename(session, imported.title), /cannot append before session\/created completes/,
        'the pre-fix importer order must fail against the actual Session implementation');
    } finally {
      detach?.();
      await handle.close();
    }
    const stored = await storedSession(ctx, imported.id);
    assert.equal(stored.events.length, session.snapshotEvents().length, 'the failure leaves the seed and its generated end-seed marker behind');
    assert.deepEqual(stored.events.slice(0, imported.seed.length), imported.seed);
    assert.equal(stored.events.some((event) => event.type === 'session/title'), false, 'the old order loses the explicit title');
  } finally {
    await services?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
