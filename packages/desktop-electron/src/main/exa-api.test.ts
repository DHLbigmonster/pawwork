import { afterEach, expect, test, vi } from "vitest"
import { ExaSearchProvider } from "../../resources/dsh/web-search/lib/exa-api.js"

afterEach(() => vi.unstubAllGlobals())

const provider = () => new ExaSearchProvider({
  apiKey: "private-key",
  baseURL: "https://api.exa.ai",
  searchType: "auto",
  highlightsPerResult: 1,
})

test("the retained Exa adapter forwards limits and cancellation but never follows redirects", async () => {
  const fetch = vi.fn(async () => Response.json({ results: [
    { url: "https://example.com", highlights: ["", "Excerpt"], title: "Result" },
    { url: "https://example.com/empty", highlights: [] },
  ] }))
  vi.stubGlobal("fetch", fetch)
  const controller = new AbortController()
  await expect(provider().search({ query: "search", maxResults: 3 }, controller.signal)).resolves.toEqual({
    sources: [{ url: "https://example.com", title: "Result", snippet: "Excerpt" }],
    truncated: false,
  })
  expect(fetch).toHaveBeenCalledWith("https://api.exa.ai/search", expect.objectContaining({
    redirect: "error", signal: controller.signal,
    body: expect.stringContaining('"numResults":3'),
  }))
})

test("Exa transport and HTTP errors do not expose credential-bearing upstream messages", async () => {
  vi.stubGlobal("fetch", async () => { throw new Error("private-key leaked by upstream") })
  await expect(provider().search({ query: "search" })).rejects.toMatchObject({
    message: "Exa search request failed", code: "WEB_PROVIDER_ERROR",
  })
  vi.stubGlobal("fetch", async () => Response.json({ error: "private-key" }, { status: 401 }))
  await expect(provider().search({ query: "search" })).rejects.toMatchObject({
    message: "Exa API error (HTTP 401)", code: "WEB_PROVIDER_ERROR",
  })
})

test("Exa cancellation and malformed payloads retain the web error contract", async () => {
  vi.stubGlobal("fetch", async () => { throw new DOMException("cancelled", "AbortError") })
  await expect(provider().search({ query: "search" })).rejects.toMatchObject({ code: "WEB_ABORTED" })
  vi.stubGlobal("fetch", async () => new Response("invalid JSON"))
  await expect(provider().search({ query: "search" })).rejects.toMatchObject({ code: "WEB_PROVIDER_ERROR" })
})
