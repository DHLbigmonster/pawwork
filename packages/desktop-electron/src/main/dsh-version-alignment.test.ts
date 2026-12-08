import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import yaml from "js-yaml"
import { describe, expect, test } from "vitest"
import { PAWWORK_APP, parsePawWorkChannel } from "./app-identity"

const desktopRoot = new URL("../../", import.meta.url)
const workspaceRoot = new URL("../../", desktopRoot)
const manifest = JSON.parse(readFileSync(new URL("package.json", desktopRoot), "utf8")) as {
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
}
const harnessVersion = manifest.dependencies["@deepseek-ai/dsh"]

// Read the source manifests, not node_modules: a successful installed runtime
// must not conceal an older version that the next installer would package.
describe("PawWork harness upgrade invariants", () => {
  test("pins every direct DSH dependency to the same explicit harness version", () => {
    expect(harnessVersion).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    for (const section of ["dependencies", "devDependencies"] as const) {
      const entries = Object.entries(manifest[section]).filter(([name]) =>
        name === "@deepseek-ai/dsh" || name.startsWith("@deepseek-ai/dsh-"),
      )
      expect(entries.length).toBeGreaterThan(0)
      for (const [name, version] of entries) {
        expect(version, `${section}.${name} must match the packaged harness`).toBe(harnessVersion)
      }
    }
  })

  test("targets the packaged harness in every active DSH workspace patch", () => {
    const workspace = yaml.load(readFileSync(new URL("pnpm-workspace.yaml", workspaceRoot), "utf8")) as {
      patchedDependencies: Record<string, string>
    }
    const patches = Object.entries(workspace.patchedDependencies).filter(([name]) =>
      name.startsWith("@deepseek-ai/dsh-"),
    )
    expect(patches.length).toBeGreaterThan(0)
    for (const [specifier, path] of patches) {
      const version = specifier.slice(specifier.lastIndexOf("@") + 1)
      expect(version, `active patch ${specifier} must not target an older harness`).toBe(harnessVersion)
      expect(path, `patch filename for ${specifier}`).toContain(`@${harnessVersion}.patch`)
      const patch = new URL(path, workspaceRoot)
      expect(existsSync(patch), `missing patch ${fileURLToPath(patch)}`).toBe(true)
      expect(readFileSync(patch, "utf8")).toContain("diff --git ")
    }
  })

  test("keeps the custom ChatGPT login plugin registered and staged", () => {
    const bundle = readFileSync(new URL("resources/dsh/bundle/cordis.patch.yml", desktopRoot), "utf8")
    expect(bundle).toMatch(/- id: pawwork-chatgpt\s+name: ['"]@pawwork\/dsh-chatgpt['"]/)
    const preparation = readFileSync(new URL("src/main/dsh-product-home.ts", desktopRoot), "utf8")
    expect(preparation).toMatch(/for \(const plugin of \[[^\]]*"chatgpt"[^\]]*\] as const\)/)
    const plugin = JSON.parse(readFileSync(new URL("resources/dsh/chatgpt/package.json", desktopRoot), "utf8")) as { name: string }
    expect(plugin.name).toBe("@pawwork/dsh-chatgpt")
    const entry = readFileSync(new URL("resources/dsh/chatgpt/lib/index.js", desktopRoot), "utf8")
    // Retain the existing credential namespace across runtime upgrades.
    expect(entry).toContain('credentialKey("llm-pi-ai", "openai-codex")')
  })

  test("keeps development launches isolated from the production app identity", () => {
    expect(parsePawWorkChannel(undefined)).toBe("dev")
    expect(PAWWORK_APP.dev.id).toBe("ai.pawwork.desktop.dev")
    expect(PAWWORK_APP.dev.name).toBe("PawWork Dev")
    expect(String(PAWWORK_APP.dev.id)).not.toBe(PAWWORK_APP.prod.id)
    expect(PAWWORK_APP.dev.releaseRepo).toBeUndefined()
  })
})
