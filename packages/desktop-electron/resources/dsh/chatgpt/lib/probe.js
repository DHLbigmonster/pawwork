// Exercise the same registered adapter as a chat, without creating a session,
// reading credentials directly, or exposing provider errors and model output.
const provider = "openai-codex"

export async function listCodexModels(llm) {
  try {
    const models = await llm.listModels(provider)
    return { models: models.filter((model) => !model.inputModalities || model.inputModalities.includes("text"))
      .map(({ id }) => id) }
  } catch {
    return { models: [], code: "MODEL_UNAVAILABLE" }
  }
}

function failureCode(error) {
  const code = error?.code
  if (["AUTH", "MISSING_CREDENTIAL", "INVALID_CREDENTIAL", "ACCOUNT_SIGN_IN_REQUIRED",
    "ACCOUNT_TOKEN_INVALID", "HTTP_401"].includes(code)) return "AUTH"
  if (["HTTP_403", "HTTP_404", "MODEL_UNSUPPORTED", "UNKNOWN_MODEL", "NO_ADAPTER"].includes(code)) return "MODEL_UNAVAILABLE"
  if (["RATE_LIMIT", "QUOTA", "ACCOUNT_QUOTA", "HTTP_429"].includes(code)) return "LIMIT"
  if (["TRANSPORT", "STREAM_CLOSED"].includes(code)) return "NETWORK"
  if (code === "EMPTY_RESPONSE") return "EMPTY"
  if (code === "TIMEOUT") return "TIMEOUT"
  return "FAILED"
}

export async function testCodexModel(llm, model, signal) {
  try {
    if (signal.aborted) return { code: "CANCELLED" }
    const { models } = await listCodexModels(llm)
    if (signal.aborted) return { code: "CANCELLED" }
    if (typeof model !== "string" || !models.includes(model)) return { code: "MODEL_UNAVAILABLE" }

    let hasText = false
    for await (const chunk of llm.stream({
      provider, model, signal, maxTokens: 64,
      messages: [{ role: "user", content: [{ type: "text", text: "Reply with OK only." }] }],
    })) {
      if ((chunk.type === "text-delta" && chunk.text.trim()) ||
          (chunk.type === "block-end" && chunk.block.type === "text" && chunk.block.text.trim())) hasText = true
      if (chunk.type !== "finish") continue
      if (signal.aborted) return { code: "CANCELLED" }
      if (chunk.reason.kind === "error") return { code: failureCode(chunk.reason.failure) }
      if (chunk.reason.kind === "aborted") return { code: failureCode(chunk.reason.failure) }
      return { code: hasText && ["stop", "max-tokens"].includes(chunk.reason.kind) ? "OK" : "EMPTY" }
    }
    return { code: "EMPTY" }
  } catch (error) {
    return { code: signal.aborted ? "CANCELLED" : failureCode(error) }
  }
}
