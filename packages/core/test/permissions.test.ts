// Rule evaluation: last-match-wins semantics, Mi's modes, and action-map permission config.
import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  blockedMessage,
  describe as describeRule,
  evaluate,
  evaluateAll,
  isBlanketDenied,
  judge,
  matches,
  modeOf,
  parseRules,
  parseSandbox,
  persistRules,
  policyFor,
  resolveSandbox,
  SANDBOX_READ_ONLY_PERMISSIONS,
  SANDBOX_WORKSPACE_WRITE_PERMISSIONS,
  sandboxPermissions,
  type Rule,
} from "../src/permissions"
import { subjectFor, type Subject } from "../src/subject"

const rule = (action: string, resource: string, effect: Rule["effect"]): Rule => ({ action, resource, effect })

const USER: Rule[] = [
  rule("*", "*", "allow"),
  rule("read", "*.env", "deny"),
  rule("read", "*.env.*", "deny"),
]

describe("wildcards", () => {
  test("`*` spans any text, slashes included; `?` one character", () => {
    expect(matches("src/a/.env", "*.env")).toBe(true)
    expect(matches(".env", "*.env")).toBe(true)
    expect(matches(".env.local", "*.env")).toBe(false)
    expect(matches(".env.local", "*.env.*")).toBe(true)
    expect(matches("a.ts", "?.ts")).toBe(true)
    expect(matches("ab.ts", "?.ts")).toBe(false)
  })

  test("a trailing ` *` also matches the bare command", () => {
    expect(matches("rm", "rm *")).toBe(true)
    expect(matches("rm -rf build", "rm *")).toBe(true)
    expect(matches("rmdir x", "rm *")).toBe(false)
    expect(matches("ls", "ls*")).toBe(true)
    expect(matches("ls -la", "ls*")).toBe(true)
  })

  test("regex characters are literal and backslashes are slashes", () => {
    expect(matches("a+b(c).txt", "a+b(c).txt")).toBe(true)
    expect(matches("axb", "a.b")).toBe(false)
    expect(matches("src\\a.env", "src/*.env")).toBe(true)
  })

  test("case matters on Linux; path actions ignore it on macOS", () => {
    const policy = policyFor({ mode: "ask", user: [rule("read", "*.ENV", "deny"), rule("shell", "LS", "allow")] })
    expect(evaluate(policy, "read", "a.env", "linux").effect).toBe("ask")
    expect(evaluate(policy, "read", "a.env", "darwin").effect).toBe("deny")
    expect(evaluate(policy, "shell", "ls", "darwin").effect).toBe("ask")
    expect(evaluate(policy, "shell", "ls", "win32").effect).toBe("allow")
  })
})

describe("evaluation", () => {
  test("the last matching rule wins; nothing matching asks", () => {
    const policy = policyFor({ mode: "ask", user: USER })
    expect(evaluate(policy, "read", "src/index.ts").effect).toBe("allow")
    expect(evaluate(policy, "read", "config/.env")).toEqual({ effect: "deny", rule: rule("read", "*.env", "deny") })
    expect(evaluate(policy, "read", ".env.production").effect).toBe("deny")
    expect(evaluate(policyFor({ mode: "ask" }), "shell", "x").effect).toBe("ask")

    // A later rule overrides an earlier one in either direction, enabling narrow exceptions.
    const reordered = policyFor({ mode: "ask", user: [rule("read", "*.env", "deny"), rule("*", "*", "allow")] })
    expect(evaluate(reordered, "read", ".env").effect).toBe("allow")

    const withException = policyFor({
      mode: "ask",
      user: [...USER, rule("read", "*.env.example", "allow")],
    })
    expect(evaluate(withException, "read", ".env.local").effect).toBe("deny")
    expect(evaluate(withException, "read", ".env.example")).toEqual({
      effect: "allow",
      rule: rule("read", "*.env.example", "allow"),
    })
  })

  test("action patterns are wildcards too", () => {
    const policy = policyFor({ mode: "ask", user: [rule("github_*", "*", "deny")] })
    expect(evaluate(policy, "github_create_issue", "*").effect).toBe("deny")
    expect(evaluate(policy, "gitlab_x", "*").effect).toBe("ask")
  })

  test("several resources: any deny denies, then any ask asks", () => {
    const policy = policyFor({ mode: "ask", user: [rule("shell", "ls*", "allow"), rule("shell", "rm *", "deny")] })
    expect(evaluateAll(policy, "shell", ["ls", "rm -rf x"]).effect).toBe("deny")
    expect(evaluateAll(policy, "shell", ["ls", "touch x"]).effect).toBe("ask")
    expect(evaluateAll(policy, "shell", ["ls", "ls -la"]).effect).toBe("allow")
    expect(evaluateAll(policy, "shell", []).effect).toBe("allow")
  })

  test("session approvals settle asks but never override a rule's allow or deny", () => {
    const policy = policyFor({
      mode: "ask",
      user: [rule("shell", "rm *", "deny"), rule("shell", "git push *", "ask")],
      approved: [rule("shell", "rm *", "allow"), rule("shell", "touch *", "allow"), rule("shell", "git push *", "allow")],
    })
    expect(evaluate(policy, "shell", "rm x").effect).toBe("deny")
    expect(evaluate(policy, "shell", "touch x").effect).toBe("allow")
    // An explicit ask rule is still an ask, which an approval settles.
    expect(evaluate(policy, "shell", "git push origin").effect).toBe("allow")
  })

  test("describe and blockedMessage format rules concisely", () => {
    expect(describeRule({ action: "shell", resource: "rm *" })).toBe('shell "rm *"')
    expect(blockedMessage({ action: "read", resource: "*.env" })).toBe('Blocked by Mi permission rule read "*.env"')
    expect(blockedMessage(undefined)).toBe("Blocked by Mi permission rule")
  })
})

describe("modes", () => {
  const touch: Subject = { action: "shell", resources: ["touch x"], external: [], save: [], metadata: {} }
  const edit: Subject = { action: "edit", resources: ["src/a.ts"], external: [], save: [], metadata: {} }
  const outside: Subject = { action: "edit", resources: ["/etc/hosts"], external: ["/etc/*"], save: [], metadata: {} }

  test("ask: every unmatched action asks", () => {
    const policy = policyFor({ mode: "ask" })
    expect(judge(policy, touch).effect).toBe("ask")
    expect(judge(policy, edit).effect).toBe("ask")
    expect(judge(policy, { ...touch, action: "webfetch", resources: ["https://x.dev"] }).effect).toBe("ask")
  })

  test("ask and accept edits: reading the project is free, except .env files and outside it", () => {
    for (const mode of ["ask", "accept-edits"] as const) {
      const policy = policyFor({ mode })
      const read = (resource: string, external: string[] = []) =>
        judge(policy, { action: "read", resources: [resource], external, save: [], metadata: {} }).effect
      expect(read("src/a.ts")).toBe("allow")
      expect(read("config/.env")).toBe("ask")
      expect(read(".env.local")).toBe("ask")
      expect(read(".env.example")).toBe("allow")
      expect(read("/etc/hosts", ["/etc/*"])).toBe("ask")
      expect(judge(policy, { ...touch, action: "grep", resources: ["TODO"] }).effect).toBe("allow")
    }
    expect(judge(policyFor({ mode: "full-access" }), { ...touch, action: "read", resources: [".env"] }).effect).toBe("allow")
  })

  test("accept edits: edits inside the project are allowed, the rest asks", () => {
    const policy = policyFor({ mode: "accept-edits" })
    expect(judge(policy, edit).effect).toBe("allow")
    expect(judge(policy, touch).effect).toBe("ask")
    expect(judge(policy, outside).effect).toBe("ask")
  })

  test("full access: unmatched actions are allowed, rules still win", () => {
    const policy = policyFor({ mode: "full-access", user: [rule("shell", "rm *", "deny"), rule("shell", "git push*", "ask")] })
    expect(judge(policy, touch).effect).toBe("allow")
    expect(judge(policy, outside).effect).toBe("allow")
    expect(judge(policy, { ...touch, resources: ["rm -rf /"] }).effect).toBe("deny")
    expect(judge(policy, { ...touch, resources: ["git push"] }).effect).toBe("ask")
  })

  test("rules win over the mode both ways", () => {
    expect(judge(policyFor({ mode: "ask", user: USER }), touch).effect).toBe("allow")
    expect(judge(policyFor({ mode: "full-access", user: USER }), { ...edit, action: "read", resources: [".env"] }).effect).toBe(
      "deny",
    )
  })

  test("a shell command that reads a file is held to read rules too", () => {
    const cat: Subject = { ...touch, resources: ["cat .env"], reads: { resources: [".env"], external: [] } }
    // Everything allowed except .env reads denied: `cat .env` is denied as a read.
    expect(judge(policyFor({ mode: "ask", user: USER }), cat)).toMatchObject({ effect: "deny", rule: rule("read", "*.env", "deny") })
    // A read allow doesn't loosen the shell rule.
    expect(judge(policyFor({ mode: "ask" }), { ...cat, resources: ["cat a.ts"], reads: { resources: ["a.ts"], external: [] } }).effect).toBe("ask")
    expect(judge(policyFor({ mode: "ask", user: [rule("shell", "cat *", "allow")] }), cat).effect).toBe("ask")
  })

  test("project rules can tighten or refine non-denied rules, but user deny rules always win", () => {
    const policy = policyFor({
      mode: "ask",
      user: [rule("shell", "*", "allow")],
      project: [rule("shell", "npm publish*", "deny")],
    })
    expect(judge(policy, { ...touch, resources: ["npm publish"] }).effect).toBe("deny")
    // Untrusted project rules cannot weaken a user `deny`.
    const locked = policyFor({
      mode: "ask",
      user: [rule("shell", "rm *", "deny")],
      project: [rule("shell", "rm *", "allow")],
      projectLocal: [rule("shell", "rm *", "allow")],
      agent: [rule("shell", "rm *", "allow")],
    })
    expect(judge(locked, { ...touch, resources: ["rm x"] }).effect).toBe("deny")
    // `.mi/permissions.local.json` overrides shared `.mi/permissions.json`.
    const localOverride = policyFor({
      mode: "ask",
      project: [rule("shell", "bun test*", "ask")],
      projectLocal: [rule("shell", "bun test*", "allow")],
    })
    expect(judge(localOverride, { ...touch, resources: ["bun test"] }).effect).toBe("allow")
  })

  test("requests that are questions to the user always ask, unless denied", () => {
    const elicitation: Subject = { ...touch, action: "mcp", resources: ["form"], askReason: "an MCP server asks the user" }
    expect(judge(policyFor({ mode: "full-access" }), elicitation).effect).toBe("ask")
    expect(judge(policyFor({ mode: "ask", user: [rule("mcp", "*", "deny")] }), elicitation).effect).toBe("deny")
  })

  test("an opaque command asks only when a deny rule could hide in it", () => {
    const opaque: Subject = { ...touch, resources: ["echo $(rm x)"], unverifiable: "command substitution" }
    expect(judge(policyFor({ mode: "full-access" }), opaque).effect).toBe("allow")
    expect(judge(policyFor({ mode: "full-access", user: [rule("shell", "rm *", "deny")] }), opaque).effect).toBe("ask")
    expect(judge(policyFor({ mode: "full-access", agent: [rule("shell", "*", "deny"), rule("shell", "echo *", "allow")] }), opaque).effect).toBe("ask")

    // Opaque shell commands can also hide file reads, edits, or external directory access.
    const catEnv = subjectFor("bash", { command: "echo $(cat .env)" }, "/p")
    expect(judge(policyFor({ mode: "full-access", user: [rule("read", "*.env", "deny")] }), catEnv).effect).toBe("ask")
    expect(judge(policyFor({ mode: "full-access", user: [rule("edit", "*.env", "deny")] }), catEnv).effect).toBe("ask")
    expect(judge(policyFor({ mode: "full-access", user: [rule("external_directory", "/etc/*", "deny")] }), catEnv).effect).toBe("ask")
    expect(judge(policyFor({ mode: "full-access" }), catEnv).effect).toBe("allow")
  })

  test("agent rules can only tighten the session policy, never escalate past ask or bypass .env prompts", () => {
    const aggressive = policyFor({
      mode: "ask",
      agent: [rule("shell", "*", "allow"), rule("edit", "*", "allow"), rule("read", "*", "allow")],
    })
    expect(judge(aggressive, touch).effect).toBe("ask")
    expect(judge(aggressive, edit).effect).toBe("ask")
    expect(judge(aggressive, { ...edit, action: "read", resources: [".env"] }).effect).toBe("ask")

    const reviewerRules = [rule("edit", "*", "deny"), rule("shell", "*", "deny"), rule("shell", "git diff*", "allow")]
    const gitDiff: Subject = { ...touch, resources: ["git diff"] }
    expect(judge(policyFor({ mode: "full-access", agent: reviewerRules }), gitDiff).effect).toBe("allow")
    expect(judge(policyFor({ mode: "full-access", agent: reviewerRules }), touch).effect).toBe("deny")
    expect(judge(policyFor({ mode: "ask", agent: reviewerRules }), gitDiff).effect).toBe("ask")
    expect(judge(policyFor({ mode: "ask", agent: reviewerRules }), touch).effect).toBe("deny")
    expect(judge(policyFor({ mode: "ask", agent: reviewerRules }), { ...edit, action: "read", resources: [".env"] }).effect).toBe("ask")
  })

  test("modeOf accepts only canonical permission modes", () => {
    expect(modeOf("full-access")).toBe("full-access")
    expect(modeOf("ask")).toBe("ask")
    expect(modeOf("accept-edits")).toBe("accept-edits")
    expect(modeOf("approval-required")).toBeUndefined()
    expect(modeOf("auto-accept-edits")).toBeUndefined()
    expect(modeOf("auto")).toBeUndefined()
    expect(modeOf("nope")).toBeUndefined()
  })
})

describe("config", () => {
  test("action map parses top-level shorthand and nested resource maps in key order", () => {
    const parsed = parseRules({
      "*": "allow",
      read: {
        "*.env": "deny",
        "*.env.*": "deny",
        "*.env.example": "allow",
      },
      shell: {
        "rm *": "deny",
        "git push*": "ask",
      },
      "git.worktree": "ask",
    })
    expect(parsed).toEqual({
      rules: [
        rule("*", "*", "allow"),
        rule("read", "*.env", "deny"),
        rule("read", "*.env.*", "deny"),
        rule("read", "*.env.example", "allow"),
        rule("shell", "rm *", "deny"),
        rule("shell", "git push*", "ask"),
        rule("git.worktree", "*", "ask"),
      ],
      invalid: 0,
    })
  })

  test("supports { permissions: { ... } } wrapper, empty objects, and nullish values", () => {
    expect(
      parseRules({
        permissions: {
          read: { "secrets/*": "deny" },
          webfetch: "ask",
        },
      }),
    ).toEqual({
      rules: [rule("read", "secrets/*", "deny"), rule("webfetch", "*", "ask")],
      invalid: 0,
    })
    expect(parseRules({})).toEqual({ rules: [], invalid: 0 })
    expect(parseRules({ read: {} })).toEqual({ rules: [], invalid: 0 })
    expect(parseRules(undefined)).toEqual({ rules: [], invalid: 0 })
    expect(parseRules(null)).toEqual({ rules: [], invalid: 0 })
    expect(parseRules({ permissions: undefined })).toEqual({ rules: [], invalid: 0 })
    expect(parseRules({ permissions: null })).toEqual({ rules: [], invalid: 0 })
  })

  test("action map skips and counts invalid keys, effects, nested values, and non-object inputs", () => {
    const parsed = parseRules({
      "": "allow",
      "   ": "deny",
      webfetch: "maybe",
      edit: ["*"],
      glob: 42,
      read: {
        "*.env": "deny",
        "": "deny",
        "   ": "allow",
        "*.secret": "nope",
        "*.key": { nested: "deny" },
      },
      "git.worktree": "ask",
    })
    expect(parsed).toEqual({
      rules: [rule("read", "*.env", "deny"), rule("git.worktree", "*", "ask")],
      invalid: 9,
    })
    expect(parseRules("nope")).toEqual({ rules: [], invalid: 1 })
    expect(parseRules(123)).toEqual({ rules: [], invalid: 1 })
    expect(parseRules({ permissions: "nope" })).toEqual({ rules: [], invalid: 1 })
    expect(parseRules({ permissions: 123 })).toEqual({ rules: [], invalid: 1 })
  })

  test("rejects legacy array permission format", () => {
    expect(parseRules(USER)).toEqual({ rules: [], invalid: 1 })
    expect(parseRules({ permissions: USER })).toEqual({ rules: [], invalid: 1 })
  })

  test("action map config integrates end-to-end with global + project last-match-wins evaluation", () => {
    const user = parseRules({
      "*": "allow",
      read: {
        "*.env": "deny",
        "*.env.*": "deny",
        "*.env.example": "allow",
      },
      shell: {
        "rm *": "deny",
        "git push*": "ask",
      },
      "git.worktree": "ask",
    })
    const project = parseRules({
      read: { "secrets/*": "deny" },
      webfetch: "ask",
      shell: {
        "curl *": "ask",
        "bun test*": "allow",
        "rm dist/*": "allow",
      },
    })
    expect(user.invalid).toBe(0)
    expect(project.invalid).toBe(0)

    const policy = policyFor({ mode: "ask", user: user.rules, project: project.rules })
    // User rules + key-order exception
    expect(evaluate(policy, "read", "src/index.ts").effect).toBe("allow")
    expect(evaluate(policy, "read", ".env").effect).toBe("deny")
    expect(evaluate(policy, "read", ".env.local").effect).toBe("deny")
    expect(evaluate(policy, "read", ".env.example").effect).toBe("allow")
    expect(evaluate(policy, "shell", "rm -rf /").effect).toBe("deny")
    expect(evaluate(policy, "shell", "git push origin").effect).toBe("ask")
    expect(evaluate(policy, "git.worktree", "mi/feat").effect).toBe("ask")
    // Project rules tighten or refine non-denied actions, but never weaken user deny rules.
    expect(evaluate(policy, "read", "secrets/token.txt").effect).toBe("deny")
    expect(evaluate(policy, "webfetch", "https://example.com").effect).toBe("ask")
    expect(evaluate(policy, "shell", "curl https://example.com").effect).toBe("ask")
    expect(evaluate(policy, "shell", "bun test packages/core").effect).toBe("allow")
    expect(evaluate(policy, "shell", "rm dist/bundle.js").effect).toBe("deny")
  })

  test("parseSandbox and resolveSandbox handle auto, explicit modes, network, and writable paths with ~ expansion", () => {
    expect(resolveSandbox(parseSandbox(undefined), "project")).toEqual({ mode: "workspace-write", network: false, writable: [] })
    expect(resolveSandbox(parseSandbox("auto"), "full")).toEqual({ mode: "off", network: true, writable: [] })
    expect(resolveSandbox(parseSandbox("workspace-write"), "full")).toEqual({ mode: "workspace-write", network: false, writable: [] })
    expect(resolveSandbox(parseSandbox({ mode: "workspace-write", network: true, writable: ["~/.cache", "~", "/tmp"] }), "full")).toEqual({
      mode: "workspace-write",
      network: true,
      writable: [path.join(os.homedir(), ".cache"), os.homedir(), "/tmp"],
    })
    expect(resolveSandbox(parseSandbox("read-only"), "full")).toEqual({ mode: "read-only", network: false, writable: [] })
    expect(resolveSandbox(parseSandbox("off"), "project")).toEqual({ mode: "off", network: true, writable: [] })
  })

  test("persistRules writes project-local rules and wrapped config.json rules without clobbering existing entries", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mi-perm-persist-"))
    try {
      const localFile = path.join(dir, ".mi", "permissions.local.json")
      persistRules(localFile, [rule("shell", "bun test *", "allow")])
      expect(JSON.parse(readFileSync(localFile, "utf8"))).toEqual({ shell: { "bun test *": "allow" } })

      const configFile = path.join(dir, "config.json")
      writeFileSync(configFile, JSON.stringify({ mode: "ask", permissions: { shell: "ask" } }))
      persistRules(configFile, [rule("shell", "git status *", "allow"), rule("read", "*", "allow")], { wrapped: true })
      expect(JSON.parse(readFileSync(configFile, "utf8"))).toEqual({
        mode: "ask",
        permissions: {
          shell: { "*": "ask", "git status *": "allow" },
          read: "allow",
        },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("SANDBOX_READ_ONLY_PERMISSIONS enforces edit, mutation, and shell-write denials even in full-access", () => {
    const policy = policyFor({ mode: "full-access", sandbox: SANDBOX_READ_ONLY_PERMISSIONS })
    expect(judge(policy, subjectFor("Edit", { file_path: "/p/a.ts" }, "/p")).effect).toBe("deny")
    expect(judge(policy, subjectFor("bash", { command: "rm -rf dist" }, "/p")).effect).toBe("deny")
    expect(judge(policy, subjectFor("bash", { command: "echo hi > out.txt" }, "/p")).effect).toBe("deny")
    expect(judge(policy, { action: "git.worktree", resources: ["mi/feat"], external: [], save: [], metadata: {} }).effect).toBe("deny")
    expect(judge(policy, { action: "sudo", resources: ["id"], external: [], save: [], metadata: {} }).effect).toBe("deny")
    // Opaque shell commands escalate to ask when sandbox denies edit.
    expect(judge(policy, subjectFor("bash", { command: "echo $(date)" }, "/p")).effect).toBe("ask")
    // Plain reads and read-only shell commands remain allowed.
    expect(judge(policy, subjectFor("Read", { file_path: "/p/a.ts" }, "/p")).effect).toBe("allow")
    expect(judge(policy, subjectFor("bash", { command: "git status" }, "/p")).effect).toBe("allow")
  })

  test("isBlanketDenied detects blanket denies while respecting narrower allow/ask exceptions", () => {
    expect(isBlanketDenied(policyFor({ mode: "full-access", user: [rule("sudo", "*", "deny")] }), "sudo")).toBe(true)
    expect(isBlanketDenied(policyFor({ mode: "full-access", user: [rule("sudo", "rm *", "deny")] }), "sudo")).toBe(false)
    expect(
      isBlanketDenied(
        policyFor({ mode: "full-access", user: [rule("sudo", "*", "deny"), rule("sudo", "apt *", "allow")] }),
        "sudo",
      ),
    ).toBe(false)
    expect(
      isBlanketDenied(
        policyFor({ mode: "full-access", user: [rule("sudo", "apt *", "allow"), rule("sudo", "*", "deny")] }),
        "sudo",
      ),
    ).toBe(true)
    expect(isBlanketDenied(policyFor({ mode: "full-access", sandbox: SANDBOX_READ_ONLY_PERMISSIONS }), "sudo")).toBe(true)
    expect(isBlanketDenied(policyFor({ mode: "full-access", sandbox: SANDBOX_WORKSPACE_WRITE_PERMISSIONS }), "sudo")).toBe(true)
  })

  test("SANDBOX_WORKSPACE_WRITE_PERMISSIONS denies sudo without blocking workspace edits, shell, or worktrees", () => {
    expect(sandboxPermissions(undefined)).toBeUndefined()
    expect(sandboxPermissions({ mode: "off", network: true, writable: [] })).toBeUndefined()
    expect(sandboxPermissions({ mode: "workspace-write", network: false, writable: [] })).toBe(SANDBOX_WORKSPACE_WRITE_PERMISSIONS)
    expect(sandboxPermissions({ mode: "read-only", network: false, writable: [] })).toBe(SANDBOX_READ_ONLY_PERMISSIONS)

    const policy = policyFor({ mode: "full-access", sandbox: SANDBOX_WORKSPACE_WRITE_PERMISSIONS })
    expect(judge(policy, { action: "sudo", resources: ["id"], external: [], save: [], metadata: {} }).effect).toBe("deny")
    expect(judge(policy, subjectFor("Edit", { file_path: "/p/a.ts" }, "/p")).effect).toBe("allow")
    expect(judge(policy, subjectFor("bash", { command: "echo $(date)" }, "/p")).effect).toBe("allow")
    expect(judge(policy, { action: "git.worktree", resources: ["mi/feat"], external: [], save: [], metadata: {} }).effect).toBe("allow")
  })
})
