'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { AutomationStore, automationRunSessionId } = require('./automations.cjs');

// The automation tools are registered per agent by an agent/created listener, and
// two of that listener's guards have no other expression anywhere: an automation's
// own run session must not be handed the tools that create automations, and a
// registered tool must refuse an execution routed from a different agent. Both are
// only reachable through apply(), so drive the plugin the way DSH does.
async function applyPlugin(overrides = {}) {
  const home = overrides.home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pawwork-automations-plugin-'));
  const originalHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const teardowns = [];
  const listeners = new Map();
  let service;
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'acme', model: 'big-pickle' }) },
    agents: { get: (id) => overrides.live?.find((agent) => agent.id === id), ...overrides.agents },
    effect: (setup) => { teardowns.push(setup()); },
    get: () => undefined,
    llm: overrides.llm,
    logger: { warn: () => {} },
    on: (event, handler) => {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    provide: (_name, value) => { service = value; },
    sessions: { flush: async () => {} },
    sessionTitle: { rename: () => {} },
  };
  try {
    const { apply } = await import(`${pathToFileURL(path.join(__dirname, 'index.js')).href}?t=${Date.now()}`);
    apply(ctx);
    return {
      ctx,
      home,
      emit: (event, payload) => listeners.get(event)?.(payload),
      service: () => service,
      dispose: async () => { for (const teardown of teardowns.reverse()) await teardown?.(); },
    };
  } finally {
    if (originalHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = originalHome;
  }
}

function fakeAgent(id, meta = {}) {
  const registered = [];
  return {
    id,
    options: {},
    session: { header: { cwd: '/workspace', ...meta } },
    ctx: {
      effect: (setup) => { setup(); },
      tools: { register: (definition) => { registered.push(definition); return () => {}; } },
    },
    registered,
  };
}

test('gives a root agent the automation tools', async () => {
  const agent = fakeAgent('agent-1');
  const { emit } = await applyPlugin({ live: [agent] });

  emit('agent/created', { agent });

  assert.deepEqual(agent.registered.map((definition) => definition.name).sort(), [
    'automation_create',
    'automation_delete',
    'automation_list',
    'automation_run_now',
    'automation_set_paused',
    'automation_update',
  ]);
});

test('withholds the automation tools from an automation run session', async () => {
  // Named from a real run record rather than a literal: the executor and this
  // exclusion derive the session id from the same rule, so a change to the
  // run-id format has to break here instead of silently re-arming the tools.
  const store = new AutomationStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pawwork-run-id-')), 'automations.json'));
  const definition = store.createDefinition({
    title: 'Brief',
    prompt: 'Write the brief.',
    cwd: '/workspace',
    model: { provider: 'acme', model: 'big-pickle' },
    timezone: 'UTC',
    kind: 'recurring',
    rhythm: { kind: 'interval', everyMs: 60_000 },
  }, 1_000);
  const run = store.createRunRecord(definition.id, 2_000);
  const agent = fakeAgent(automationRunSessionId(run.id));
  const { emit } = await applyPlugin({ live: [agent] });

  emit('agent/created', { agent });

  assert.deepEqual(agent.registered, []);
});

test('withholds the automation tools from a live subagent', async () => {
  const agent = fakeAgent('subagent-1', { origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 });
  const { emit } = await applyPlugin({ live: [agent] });

  emit('agent/created', { agent });

  assert.deepEqual(agent.registered, []);
});

test('withholds tools from an unregistered or replaced agent identity', async () => {
  const old = fakeAgent('same-id');
  const current = fakeAgent('same-id');
  const plugin = await applyPlugin({ live: [current] });
  try {
    plugin.emit('agent/created', { agent: old });
    plugin.emit('agent/created', { agent: fakeAgent('not-live') });
    assert.deepEqual(old.registered, []);
  } finally {
    await plugin.dispose();
  }
});

// Exercise the installed factory and registry, not an invented roots() mock.
// Both create and persisted resume publish the exact agent before agent/created;
// plain forks are roots, while durable subagent origin survives a cold resume.
test('real DSH create/resume publishes root tools without arming subagents or automation runs', async () => {
  const fromDsh = createRequire(require.resolve('@deepseek-ai/dsh/package.json'));
  const load = (name) => import(pathToFileURL(fromDsh.resolve(name)).href);
  const { Context } = await load('@deepseek-ai/cordis');
  const { AgentRegistry } = await load('@deepseek-ai/dsh-agent');
  const { AgentLoop } = await load('@deepseek-ai/dsh-agent-loop');
  const { SessionStore } = await load('@deepseek-ai/dsh-session');
  const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection');
  const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt');
  const { ToolsService } = await load('@deepseek-ai/dsh-tools');
  const persistence = await load('@deepseek-ai/dsh-session-persistence-jsonl');
  const plugin = await import(pathToFileURL(path.join(__dirname, 'index.js')).href);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pawwork-real-automations-'));
  const previousHome = process.env.DSH_HOME;
  const ctx = new Context();
  const fibers = [];
  const handles = new Set();
  const setup = async (entry, config) => { const fiber = ctx.plugin(entry, config); fibers.push(fiber); await fiber; };
  try {
    await setup(SessionStore);
    await setup(SessionProjectionRegistry);
    await setup(AgentRegistry);
    await setup(SystemPrompt);
    await setup(ToolsService);
    await setup(persistence, { root: path.join(home, 'sessions') });
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'idle' }) });
    // No prompts are sent: any accidental model request is a test failure.
    ctx.provide('llm', { resolveModelInfo: async () => { throw new Error('unexpected model request'); } });
    ctx.provide('sessionTitle', { rename() {} });
    await setup(AgentLoop, {});
    process.env.DSH_HOME = home;
    await setup(plugin);
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;

    assert.equal(ctx.agents.roots, undefined);
    const events = [];
    ctx.on('agent/created', ({ agent, source }) => {
      assert.equal(ctx.agents.get(agent.id), agent, 'agent must be live before creation listeners run');
      events.push({ id: agent.id, source });
    });
    const names = (agent) => agent.ctx.tools.definitions(agent).map((tool) => tool.name).filter((name) => name.startsWith('automation_')).sort();
    const expected = ['automation_create', 'automation_delete', 'automation_list', 'automation_run_now', 'automation_set_paused', 'automation_update'];
    for (const [id, meta, allowed] of [
      ['real-root', {}, true],
      ['ordinary-fork', { parentSession: 'real-root' }, true],
      ['real-child', { parentSession: 'real-root', origin: 'subagent', delegationDepth: 1 }, false],
      ['orphan-child', { origin: 'subagent', delegationDepth: 1 }, false],
      [automationRunSessionId('automation-run-99'), {}, false],
    ]) {
      const created = await ctx.agents.create({
        sessionId: id, meta: { cwd: home, ...meta },
        setup: (_agentCtx, agent) => { assert.equal(ctx.agents.get(agent.id), undefined, 'setup must precede publication'); },
      });
      handles.add(created);
      assert.deepEqual(names(created.agent), allowed ? expected : [], `fresh ${id}`);
      await ctx.sessions.flush(created.agent.session);
      await created.dispose();
      handles.delete(created);
      assert.equal(ctx.agents.get(id), undefined);
      const resumed = await ctx.agents.resume({
        resumeSessionId: id,
        setup: (_agentCtx, agent) => { assert.equal(ctx.agents.get(agent.id), undefined, 'resume setup must precede publication'); },
      });
      handles.add(resumed);
      assert.deepEqual(names(resumed.agent), allowed ? expected : [], `resumed ${id}`);
      assert.equal(resumed.agent.session.header.origin, meta.origin);
      await resumed.dispose();
      handles.delete(resumed);
      assert.deepEqual(events.filter((event) => event.id === id).map((event) => event.source), ['startup', 'resume']);
    }
    assert.deepEqual(ctx.agents.list(), []);
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    for (const handle of handles) await handle.dispose();
    for (const fiber of fibers.reverse()) await fiber.dispose();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// The adapter is asked directly whether it can serve the pair. UNKNOWN_MODEL moves the run to
// the default model, and so does NO_ADAPTER once adapters are registered; a lookup that fails
// for any other reason, an empty adapter table, or an abort all leave the definition's choice
// in place, as does a default model that is itself unknown.
test('moves a run to the default model only on a verdict from the adapter table', async () => {
  const { createModelCheck, resolveRunModel } = await import(`${pathToFileURL(path.join(__dirname, 'index.js')).href}?resolve=${Date.now()}`);
  const unknown = (model) => Object.assign(new Error(`no configured model ${model}`), { code: 'UNKNOWN_MODEL' });
  const noAdapter = Object.assign(new Error('no adapter registered'), { code: 'NO_ADAPTER' });
  const answers = {
    'acme/mimo-v2.5-free': null,
    'acme/big-pickle': null,
    'acme/deepseek-v4-flash-free': unknown('deepseek-v4-flash-free'),
    'acme/other-gone': unknown('other-gone'),
    'anthropic/claude': noAdapter,
    'custom/anything': new Error('catalog offline'),
  };
  let providers = [{ id: 'acme' }, { id: 'acme-responses' }];
  let defaultModel = { provider: 'acme', model: 'big-pickle' };
  const ctx = {
    llm: {
      listProviders: () => providers,
      resolveModelInfo: async (provider, model) => {
        const failure = answers[`${provider}/${model}`];
        if (failure) throw failure;
        return { provider, id: model, name: model };
      },
    },
    agentDefaultModel: { currentSelection: () => defaultModel },
  };
  const moved = (provider, model) => ({ requested: { provider, model }, used: { provider: 'acme', model: 'big-pickle' } });

  assert.equal(await resolveRunModel(ctx, { provider: 'acme', model: 'mimo-v2.5-free' }), null);
  assert.deepEqual(await resolveRunModel(ctx, { provider: 'acme', model: 'deepseek-v4-flash-free' }), moved('acme', 'deepseek-v4-flash-free'));
  assert.deepEqual(await resolveRunModel(ctx, { provider: 'anthropic', model: 'claude' }), moved('anthropic', 'claude'));
  assert.equal(await resolveRunModel(ctx, { provider: 'custom', model: 'anything' }), null);
  assert.equal(await resolveRunModel(ctx, { provider: 'acme', model: 'big-pickle' }), null);
  providers = [];
  assert.equal(await resolveRunModel(ctx, { provider: 'anthropic', model: 'claude' }), null);
  providers = [{ id: 'acme' }];
  defaultModel = { provider: 'acme', model: 'other-gone' };
  assert.equal(await resolveRunModel(ctx, { provider: 'acme', model: 'deepseek-v4-flash-free' }), null);
  defaultModel = { provider: 'acme', model: 'big-pickle' };

  // Writers apply the same verdict and refuse instead of substituting.
  const checkModel = createModelCheck(ctx);
  await checkModel({ provider: 'acme', model: 'mimo-v2.5-free' });
  await checkModel({ provider: 'custom', model: 'anything' });
  for (const model of [{ provider: 'acme', model: 'deepseek-v4-flash-free' }, { provider: 'anthropic', model: 'claude' }]) {
    await assert.rejects(checkModel(model), (error) => error.code === 'unknown-model' && error.message === `model ${model.provider}/${model.model} is not available`);
  }
});

test('records the model a run was moved to before the agent exists, and does not create one after an abort', async () => {
  const { createDshExecutor } = await import(`${pathToFileURL(path.join(__dirname, 'index.js')).href}?fallback=${Date.now()}`);
  const requested = { provider: 'acme', model: 'deepseek-v4-flash-free' };
  const recorded = [];
  const warnings = [];
  let recordFailure = null;
  const store = {
    recordRunModel: (id, modelFallback) => {
      if (recordFailure) throw recordFailure;
      recorded.push({ id, modelFallback });
    },
  };
  let releaseLookup;
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'acme' }],
      // The requested pair is answered on release; the default model resolves at once.
      resolveModelInfo: (provider, model) => new Promise((resolve, reject) => {
        if (model !== 'deepseek-v4-flash-free') return resolve({ provider, id: model, name: model });
        releaseLookup = () => reject(Object.assign(new Error('no configured model'), { code: 'UNKNOWN_MODEL' }));
      }),
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'acme', model: 'big-pickle' }) },
    logger: { warn: (message) => warnings.push(message) },
  };

  const created = [];
  let createFailure = null;
  const events = [];
  let turn = 0;
  const agent = {
    session: { snapshotEvents: () => events },
    followup() {
      turn += 1;
      events.push(
        { type: 'turn/start', data: { turn } },
        { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: 'ran' }] } } },
        { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
      );
    },
    whenIdle: async () => {},
    cancel() {},
    runMaintenance: async (task) => task(new AbortController().signal),
  };
  const execute = createDshExecutor({
    ...ctx,
    get: () => undefined,
    agents: {
      get: () => undefined,
      create: async ({ agentOptions }) => {
        if (createFailure) throw createFailure;
        created.push(agentOptions);
        return { agent, dispose: async () => {} };
      },
    },
    sessions: { flush: async () => {} },
    sessionTitle: { rename: () => {} },
  }, store);
  const definition = { context: 'fresh', cwd: '/tmp', title: 'Digest', prompt: 'Go.', model: requested };

  const completion = execute(definition, { id: 'automation-run-1' }, new AbortController().signal);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(recorded, []);
  releaseLookup();
  const output = await completion;

  assert.deepEqual(recorded, [{ id: 'automation-run-1', modelFallback: { requested, used: { provider: 'acme', model: 'big-pickle' } } }]);
  assert.deepEqual(created, [{ provider: 'acme', model: 'big-pickle' }]);
  assert.equal(output.result, 'ran');

  const controller = new AbortController();
  const aborted = execute(definition, { id: 'automation-run-2' }, controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  releaseLookup();
  await assert.rejects(aborted, /aborted|AbortError/);
  assert.equal(created.length, 1);
  assert.equal(recorded.length, 1);

  // The record exists before the agent does, so a run that never gets one still says which
  // model it was meant to start on.
  createFailure = new Error('agent quota exhausted');
  const failed = execute(definition, { id: 'automation-run-3' }, new AbortController().signal);
  await new Promise((resolve) => setImmediate(resolve));
  releaseLookup();
  await assert.rejects(failed, /agent quota exhausted/);
  assert.equal(recorded.at(-1).id, 'automation-run-3');
  createFailure = null;

  // Bookkeeping that cannot be written does not stop the run.
  recordFailure = new Error('ENOSPC: no space left on device');
  const unrecorded = execute(definition, { id: 'automation-run-4' }, new AbortController().signal);
  await new Promise((resolve) => setImmediate(resolve));
  releaseLookup();
  assert.equal((await unrecorded).result, 'ran');
  assert.equal(created.length, 2);
  assert.match(warnings.at(-1), /automation-run-4 could not record its model: ENOSPC/);
});

test('mounts the agent preset a run needs for its tools, fresh or continued', async () => {
  const { createDshExecutor } = await import(`${pathToFileURL(path.join(__dirname, 'index.js')).href}?presets=${Date.now()}`);
  const events = [];
  let turn = 0;
  const agent = {
    session: { snapshotEvents: () => events },
    followup() {
      turn += 1;
      events.push(
        { type: 'turn/start', data: { turn } },
        { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: 'ran' }] } } },
        { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
      );
    },
    whenIdle: async () => {},
    cancel() {},
    runMaintenance: async (task) => task(new AbortController().signal),
  };
  const persisted = { header: { id: 'session-source' } };
  const mounted = [];
  const services = {
    agentPresets: {
      resolve: async () => ({ id: 'standard' }),
      mount: async (agentCtx, id) => { mounted.push([agentCtx, id]); },
    },
    sessionProjections: { stateOf: (session, key) => (session === persisted && key === 'agentPreset' ? 'ptc' : undefined) },
  };
  const calls = [];
  const start = async (options) => {
    calls.push(options);
    await options.setup('agent-ctx', { session: persisted });
    return { agent, dispose: async () => {} };
  };
  const execute = createDshExecutor({
    get: (name) => services[name],
    llm: { listProviders: () => [{ id: 'acme' }], resolveModelInfo: async (provider, id) => ({ provider, id, name: id }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'acme', model: 'big-pickle' }) },
    logger: { warn: () => {} },
    agents: { get: () => undefined, create: start, resume: start },
    sessions: { flush: async () => {} },
    sessionTitle: { rename: () => {} },
  }, { recordRunModel: () => {} });
  const definition = { cwd: '/workspace', title: 'Digest', prompt: 'Go.', model: { provider: 'acme', model: 'big-pickle' } };

  await execute({ ...definition, context: 'fresh' }, { id: 'automation-run-1' }, new AbortController().signal);
  await execute({ ...definition, context: 'continue', sourceSessionId: 'session-source' }, { id: 'automation-run-2' }, new AbortController().signal);

  assert.deepEqual(calls[0].meta, { cwd: '/workspace', agentPreset: 'standard' });
  assert.equal(calls[1].resumeSessionId, 'session-source');
  assert.deepEqual(mounted, [['agent-ctx', 'standard'], ['agent-ctx', 'ptc']]);
});

// Every other test stubs the seam between the executor and the store. This one drives the
// plugin's own wiring: a Settings "run now" on a definition whose model the adapter rejects
// must leave the substitution in automations.json on disk.
test('the plugin as wired writes the substituted model into the run record on disk', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pawwork-wired-'));
  const definition = new AutomationStore(path.join(home, 'automations.json')).createDefinition({
    kind: 'oneshot', title: 'Digest', prompt: 'Go.', cwd: '/workspace', fireAt: Date.now() + 86_400_000,
    model: { provider: 'acme', model: 'deepseek-v4-flash-free' },
  }, Date.now());
  const events = [];
  const agent = {
    session: { snapshotEvents: () => events },
    followup() {
      events.push(
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'ran' }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      );
    },
    whenIdle: async () => {},
    cancel() {},
    runMaintenance: async (task) => task(new AbortController().signal),
  };
  const plugin = await applyPlugin({
    home,
    llm: {
      listProviders: () => [{ id: 'acme' }],
      resolveModelInfo: async (provider, model) => {
        if (model === 'deepseek-v4-flash-free') throw Object.assign(new Error('no configured model'), { code: 'UNKNOWN_MODEL' });
        return { provider, id: model, name: model };
      },
    },
    agents: { create: async () => ({ agent, dispose: async () => {} }) },
  });
  try {
    const started = plugin.service().runNow(definition.id);
    let run;
    for (let attempt = 0; attempt < 50 && run?.state !== 'succeeded'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      run = JSON.parse(fs.readFileSync(path.join(plugin.home, 'automations.json'), 'utf8')).runs.find((entry) => entry.id === started.id);
    }
    assert.equal(run.state, 'succeeded');
    assert.deepEqual(run.modelFallback, {
      requested: { provider: 'acme', model: 'deepseek-v4-flash-free' },
      used: { provider: 'acme', model: 'big-pickle' },
    });
  } finally {
    await plugin.dispose();
  }
});

test('refuses a tool execution routed from another agent', async () => {
  const owner = fakeAgent('agent-owner');
  const { emit } = await applyPlugin({ live: [owner] });

  emit('agent/created', { agent: owner });
  const list = owner.registered.find((definition) => definition.name === 'automation_list');

  await assert.rejects(
    list.execute({}, { agent: fakeAgent('agent-other') }),
    /automation tool owner mismatch/,
  );
  assert.deepEqual(await list.execute({}, { agent: owner }), { items: [] });
});
