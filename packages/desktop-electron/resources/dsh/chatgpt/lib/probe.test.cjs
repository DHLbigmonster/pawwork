const assert = require("node:assert/strict")
const { test } = require("node:test")

test("probe uses only a listed Codex model and discloses neither reply nor provider error", async () => {
  const { testCodexModel } = await import("./probe.js")
  const signal = new AbortController().signal
  let request
  const llm = {
    listModels: async (provider) => {
      assert.equal(provider, "openai-codex")
      return [{ id: "selected" }]
    },
    async *stream(options) {
      request = options
      yield { type: "text-delta", text: "PRIVATE REPLY" }
      yield { type: "finish", reason: { kind: "stop" } }
    },
  }
  assert.deepEqual(await testCodexModel(llm, "other", signal), { code: "MODEL_UNAVAILABLE" })
  assert.equal(request, undefined)
  assert.deepEqual(await testCodexModel(llm, "selected", signal), { code: "OK" })
  assert.equal(request.model, "selected")
  assert.equal(request.provider, "openai-codex")
  assert.equal(request.signal, signal)
  assert.equal(request.messages.length, 1)
  llm.stream = async function* () {
    yield { type: "text-delta", text: "PARTIAL REPLY" }
    yield { type: "finish", reason: { kind: "error", failure: { code: "HTTP_403", message: "PRIVATE DETAIL" } } }
  }
  assert.deepEqual(await testCodexModel(llm, "selected", signal), { code: "MODEL_UNAVAILABLE" })
  llm.stream = async function* () { yield { type: "finish", reason: { kind: "stop" } } }
  assert.deepEqual(await testCodexModel(llm, "selected", signal), { code: "EMPTY" })
  assert.deepEqual(await testCodexModel(llm, "selected", AbortSignal.abort()), { code: "CANCELLED" })
})
