import { credentialKey } from "@deepseek-ai/dsh-credentials"
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol"
import { createChatGptEngine } from "./engine.js"
import { listCodexModels, testCodexModel } from "./probe.js"

export const name = "pawwork-chatgpt"
export const inject = ["authorization", "credentials", "llm"]

export class ChatGptService extends TypertRemoteService {
  constructor(ctx, engine) {
    super(ctx, "pawworkChatGpt")
    this.engine = engine
    this.probeState = {}
  }
  status() { return this.engine.status() }
  start(method) {
    if (this.probeState.active) throw new Error("ChatGPT connection check is still running")
    return this.engine.start(method)
  }
  answer(id, value) { return this.engine.answer(id, value) }
  cancel() { return this.engine.cancel() }
  signOut() {
    if (this.probeState.active) throw new Error("ChatGPT connection check is still running")
    return this.engine.signOut()
  }
  async models() {
    if (this.ctx.invocation?.peer.principal.kind !== "owner") return { models: [], code: "AUTH" }
    return listCodexModels(this.ctx.llm)
  }
  async testConnection(model) {
    const invocation = this.ctx.invocation
    if (invocation?.peer.principal.kind !== "owner") return { code: "AUTH" }
    if (this.probeState.active) return { code: "BUSY" }
    const check = new AbortController()
    const timeout = AbortSignal.timeout(20_000)
    const signal = AbortSignal.any([check.signal, invocation.signal, timeout])
    this.probeState.active = check
    const run = (async () => {
      const status = await this.engine.status()
      if (status.signingOut || status.phase === "pending") return { code: "BUSY" }
      if (!status.configured) return { code: "AUTH" }
      return testCodexModel(this.ctx.llm, model, signal)
    })().catch(() => ({ code: "FAILED" })).finally(() => { this.probeState.active = undefined })
    let onAbort
    const abort = new Promise((resolve) => {
      onAbort = () => resolve({ code: timeout.aborted ? "TIMEOUT" : "CANCELLED" })
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    })
    try {
      return await Promise.race([run, abort])
    } finally {
      signal.removeEventListener("abort", onAbort)
    }
  }
}

for (const name of ["status", "start", "answer", "cancel", "signOut", "models", "testConnection"]) {
  Remote(ChatGptService.prototype[name], {
    kind: "method", name, static: false, private: false,
    addInitializer: (initialize) => initialize.call(Object.create(ChatGptService.prototype)),
  })
}

export function apply(ctx) {
  const engine = createChatGptEngine({
    authorization: ctx.authorization,
    credentials: ctx.credentials,
    key: credentialKey("llm-pi-ai", "openai-codex"),
  })
  const service = new ChatGptService(ctx, engine)
  ctx.effect(() => () => {
    service.probeState.active?.abort()
    void engine.cancel()
  }, "pawwork-chatgpt.login")
}
