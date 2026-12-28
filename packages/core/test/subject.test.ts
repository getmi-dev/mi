// Tool calls in OpenCode's permission terms: shell commands split like OpenCode's scanner, paths and URLs as rules see them.
import { describe, expect, test } from "bun:test"
import { judge, policyFor } from "../src/permissions"
import { parseShell, pathResource, subjectFor } from "../src/subject"

const resources = (command: string) => parseShell(command).commands.map((item) => item.resource)

describe("shell commands", () => {
  test("lists, pipes and background jobs split into simple commands", () => {
    expect(resources("ls -la && rm -rf build; echo done | tee log & wait")).toEqual([
      "ls -la",
      "rm -rf build",
      "echo done",
      "tee log",
      "wait",
    ])
    expect(resources("a || b\nc")).toEqual(["a", "b", "c"])
  })

  test("quotes are removed and keep separators inside them", () => {
    expect(resources(`echo "a && b" 'c;d' e\\ f`)).toEqual(["echo a && b c;d e f"])
  })

  test("Codex's `bash -lc` wrapper is unwrapped", () => {
    expect(resources("/bin/bash -lc 'touch approved.txt'")).toEqual(["touch approved.txt"])
    expect(resources(`bash -c "cd src && rm x"`)).toEqual(["rm x"])
    expect(resources("zsh -lc 'ls'")).toEqual(["ls"])
  })

  test("assignments, `cd`, keywords and redirections", () => {
    expect(resources("FOO=1 BAR=2 rm x")).toEqual(["rm x"])
    expect(resources("cd /tmp && ls")).toEqual(["ls"])
    expect(resources("if test -f x; then rm x; fi")).toEqual(["test -f x", "rm x"])
    expect(resources("make 2>&1 > out.log")).toEqual(["make 2>&1 > out.log"])
    expect(resources("cmd &>/dev/null")).toEqual(["cmd &>/dev/null"])
  })

  test("constructs OpenCode treats as opaque", () => {
    for (const [command, reason] of [
      ["echo $(rm x)", "command substitution"],
      ["echo `rm x`", "command substitution"],
      [`echo "$(rm x)"`, "command substitution"],
      ["(cd x && rm y)", "subshell"],
      ["{ rm x; }", "command group"],
      ["cat > f <<EOF\nhi\nEOF", "heredoc"],
      ["for f in *; do rm $f; done", "compound command"],
      ["eval rm x", "compound command"],
      ["echo 'open", "unterminated quote"],
      ["bash -c 'echo $(id)'", "command substitution"],
    ])
      expect(parseShell(command!).opaque).toBe(reason!)
    expect(parseShell("cat <<< hi").opaque).toBeUndefined()
  })

  test("plain file readers name the files they read", () => {
    const reads = (command: string) => parseShell(command).commands.flatMap((item) => item.reads ?? [])
    expect(reads("cat .env")).toEqual([".env"])
    expect(reads("head -n 5 a.txt b.txt | wc -l")).toEqual(["a.txt", "b.txt"])
    expect(reads("/bin/bash -lc 'tail -c 10 .env.local'")).toEqual([".env.local"])
    expect(reads("cat < .env > out.txt")).toEqual([".env"])
    expect(reads("echo .env")).toEqual([])
  })

  test("Allow always saves OpenCode's command prefixes", () => {
    const save = (command: string) => parseShell(command).commands.map((item) => item.save)
    expect(save("git status -s")).toEqual(["git status *"])
    expect(save("npm run build -- --watch")).toEqual(["npm run build *"])
    expect(save("gh pr view 12")).toEqual(["gh pr view *"])
    expect(save("touch x")).toEqual(["touch *"])
  })
})

describe("paths", () => {
  test("relative inside the session's directory, absolute outside with its directory", () => {
    expect(pathResource("/p", "/p/src/a.ts")).toEqual({ resource: "src/a.ts", external: undefined })
    expect(pathResource("/p", "src/.env")).toEqual({ resource: "src/.env", external: undefined })
    expect(pathResource("/p", "/p")).toEqual({ resource: ".", external: undefined })
    expect(pathResource("/p", "/etc/hosts")).toEqual({ resource: "/etc/hosts", external: "/etc/*" })
    expect(pathResource("/p", "../q/x")).toEqual({ resource: "/q/x", external: "/q/*" })
  })
})

const subject = (tool: string, input: Record<string, unknown>) => subjectFor(tool, input, "/p")

describe("tool calls", () => {
  test("Claude Code: Read, Glob, Grep, Edit, Write", () => {
    expect(subject("Read", { file_path: "/p/.env" })).toMatchObject({ action: "read", resources: [".env"], external: [], save: ["*"] })
    expect(subject("Grep", { pattern: "TODO" })).toMatchObject({ action: "grep", resources: ["TODO"] })
    expect(subject("Glob", { pattern: "**/*.ts" })).toMatchObject({ action: "glob" })
    expect(subject("Write", { file_path: "/etc/hosts" })).toMatchObject({ action: "edit", resources: ["/etc/hosts"], external: ["/etc/*"] })
  })

  test("Claude Code: WebFetch, WebSearch, Task, MCP and other tools", () => {
    expect(subject("WebFetch", { url: "https://example.com/a?b" })).toMatchObject({
      action: "webfetch",
      resources: ["https://example.com/a?b"],
      save: ["https://example.com", "https://example.com/*"],
    })
    expect(subject("WebSearch", { query: "bun release notes" })).toMatchObject({ action: "websearch", resources: ["bun release notes"] })
    expect(subject("Task", { subagent_type: "explore", description: "d" })).toMatchObject({ action: "subagent", resources: ["explore"] })
    expect(subject("mcp__github__create_issue", {})).toMatchObject({ action: "github_create_issue", resources: ["*"] })
    expect(subject("TodoWrite", {})).toMatchObject({ action: "todowrite" })
  })

  test("an edit naming several paths covers each", () => {
    expect(subject("edit", { path: "/p/a.ts", paths: ["/p/b.ts", "/p/c.ts"] }).resources).toEqual(["a.ts", "b.ts", "c.ts"])
  })

  test("reads through the shell count as reads; a bash wrapper is unwrapped", () => {
    expect(subject("bash", { command: "/bin/bash -lc 'cat .env /etc/hosts'" })).toMatchObject({
      action: "shell",
      resources: ["cat .env /etc/hosts"],
      reads: { resources: [".env", "/etc/hosts"], external: ["/etc/*"] },
    })
  })

  test("calls Mi can't fully read are marked unverifiable", () => {
    expect(subject("bash", { command: "echo $(id)" }).unverifiable).toBeDefined()
    expect(subject("Edit", {})).toMatchObject({ action: "edit", resources: ["*"] })
    expect(subject("Edit", {}).unverifiable).toBeDefined()
  })

  test("prefix keywords mixed with env assignments cannot hide commands", () => {
    expect(resources("if FOO=1 rm -rf /; then echo ok; fi")).toEqual(["rm -rf /", "echo ok"])
    expect(resources("FOO=1 time BAR=2 rm -rf /")).toEqual(["rm -rf /"])
  })

  test("bash -c unwraps across `--` and caps nesting depth", () => {
    expect(resources("bash -c -- 'rm -rf /'")).toEqual(["rm -rf /"])
    expect(subject("bash", { command: "/bin/bash -lc -- 'cat .env'" }).reads).toEqual({ resources: [".env"], external: [] })
    const deep = "bash -c \"bash -c 'bash -c \\\"bash -c \\\\\\\"bash -c \\\\\\\\\\\\\\\"bash -c ls\\\\\\\\\\\\\\\"\\\\\\\"\\\"'\""
    expect(parseShell(deep).opaque).toBe("nested shell too deep")
  })

  test("cd tracks working directory for reads and marks unresolvable cd conservatively", () => {
    expect(subject("bash", { command: "cd /etc && cat passwd" })).toMatchObject({
      resources: ["cat passwd"],
      reads: { resources: ["/etc/passwd"], external: ["/etc/*"] },
    })
    expect(subject("bash", { command: "cd /etc && cd ssh && cat sshd_config" })).toMatchObject({
      reads: { resources: ["/etc/ssh/sshd_config"], external: ["/etc/ssh/*"] },
    })
    expect(subject("bash", { command: "cd src && cat .env" })).toMatchObject({
      reads: { resources: ["src/.env"], external: [] },
    })
    expect(subject("bash", { command: "pushd /etc && cat passwd && popd && cat local.txt" })).toMatchObject({
      reads: { resources: ["/etc/passwd", "local.txt"], external: ["/etc/*"] },
    })
    expect(subject("bash", { command: "bash -c 'cd /etc && cat passwd' && cat local.txt" })).toMatchObject({
      reads: { resources: ["/etc/passwd", "local.txt"], external: ["/etc/*"] },
    })
    const dynamic = subject("bash", { command: "cd $DIR && cat passwd" })
    expect(dynamic.unverifiable).toBeDefined()
    expect(dynamic.reads).toEqual({ resources: ["passwd"], external: ["*"] })
    const back = subject("bash", { command: "cd - && rm -rf x" })
    expect(back.unverifiable).toBeDefined()
    expect(back.resources).toEqual(["rm -rf x"])
  })

  test("permission sandbox grants always ask with no wildcard save, and multi-path reads cover all paths", () => {
    const grant = subject("permission", { reason: "allow network access" })
    expect(grant).toMatchObject({ action: "permission", save: [], askReason: "allow network access" })
    const read = subject("read", { path: "/p/a.ts", paths: ["/p/.env", "/etc/hosts"] })
    expect(read.resources).toEqual(["a.ts", ".env", "/etc/hosts"])
    expect(read.external).toEqual(["/etc/*"])
  })

  test("skill tool extracts skill name and mcp:server:tool normalizes to server_tool", () => {
    expect(subject("Skill", { skill: "deploy-prod" })).toMatchObject({
      action: "skill",
      resources: ["deploy-prod"],
      save: ["deploy-prod"],
    })
    expect(subject("mcp:github:create_issue", { title: "x" })).toMatchObject({
      action: "github_create_issue",
      resources: ["*"],
    })
  })

  test("shell writes (redirections and mutating commands) check edit and external_directory", () => {
    expect(subject("bash", { command: "echo secret > .env" })).toMatchObject({
      action: "shell",
      writes: { resources: [".env"], external: [] },
    })
    expect(subject("bash", { command: "echo hi > /dev/null 2>&1" }).writes).toBeUndefined()
    expect(subject("bash", { command: "rm -f /etc/hosts" })).toMatchObject({
      action: "shell",
      writes: { resources: ["/etc/hosts"], external: ["/etc/*"] },
    })
    expect(subject("bash", { command: "sed -i 's/a/b/' config/.env.local" })).toMatchObject({
      action: "shell",
      writes: { resources: ["config/.env.local"], external: [] },
    })
    expect(subject("bash", { command: "mv a.txt /tmp/b.txt" })).toMatchObject({
      action: "shell",
      writes: { resources: ["a.txt", "/tmp/b.txt"], external: ["/tmp/*"] },
    })
  })

  test("git global flags normalize to git <subcommand> and check -C outside workspace", () => {
    expect(subject("bash", { command: "git --no-pager -C sub push origin main" })).toMatchObject({
      action: "shell",
      resources: ["git push origin main"],
      external: [],
    })
    expect(subject("bash", { command: "git -C /outside/repo push" })).toMatchObject({
      action: "shell",
      resources: ["git push"],
      external: ["/outside/*"],
    })
  })

  test("normalizes absolute executable paths and unwraps command prefix runners for shell, read, and edit rules", () => {
    const rmPolicy = policyFor({ mode: "full-access", user: [{ action: "shell", resource: "rm *", effect: "deny" }] })
    for (const cmd of [
      "/bin/rm test.txt",
      "env rm test.txt",
      "env FOO=1 rm test.txt",
      "env -i -u HOME FOO=1 /bin/rm test.txt",
      "command rm test.txt",
      "command -p rm test.txt",
      "nohup rm test.txt",
      "nice -n 5 rm test.txt",
      "timeout 10 rm test.txt",
      "timeout -s KILL 5s /bin/rm test.txt",
      "exec rm test.txt",
      "exec -a fake /bin/rm test.txt",
      "stdbuf -oL rm test.txt",
    ]) {
      const sub = subject("bash", { command: cmd })
      expect(sub).toMatchObject({
        action: "shell",
        resources: ["rm test.txt"],
        writes: { resources: ["test.txt"], external: [] },
      })
      expect(judge(rmPolicy, sub).effect).toBe("deny")
    }

    // `command -v rm` queries path without running `rm`.
    expect(resources("command -v rm")).toEqual(["command -v rm"])

    // Prefix runners unwrap plain file readers for `read` rules too.
    const envCat = subject("bash", { command: "env cat .env" })
    expect(envCat).toMatchObject({
      action: "shell",
      resources: ["cat .env"],
      reads: { resources: [".env"], external: [] },
    })
    const readPolicy = policyFor({ mode: "full-access", user: [{ action: "read", resource: "*.env", effect: "deny" }] })
    expect(judge(readPolicy, envCat).effect).toBe("deny")
  })

  test("preserves underscores in <server>_<tool> action names while normalizing built-in tool aliases", () => {
    expect(subject("teststdio_echo_ping", { message: "hi" })).toMatchObject({
      action: "teststdio_echo_ping",
      resources: ["*"],
    })
    expect(subject("Multi_Edit", { file_path: "/p/a.ts" })).toMatchObject({
      action: "edit",
      resources: ["a.ts"],
    })
    expect(subject("web_fetch", { url: "https://example.com" })).toMatchObject({
      action: "webfetch",
      resources: ["https://example.com"],
    })
  })

  test("blocks mutating/executing find and sed invocations under read-only rules while allowing safe inspection", () => {
    const readOnly = policyFor({
      mode: "full-access",
      plan: [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
        { action: "shell", resource: "find *", effect: "allow" },
        { action: "shell", resource: "sed -n *", effect: "allow" },
      ],
    })

    for (const safe of [
      "find . -name '*.ts' -maxdepth 3",
      "sed -n '1,20p' src/app.ts",
      "sed -n '/error/p' src/app.ts",
      "sed -n '/write/,/end/p' src/app.ts",
    ]) {
      expect(judge(readOnly, subject("bash", { command: safe })).effect).toBe("allow")
    }

    for (const mutating of [
      "find . -delete",
      "find src -name '*.tmp' -delete",
      "find . -fprint out.txt",
    ]) {
      expect(judge(readOnly, subject("bash", { command: mutating })).effect).toBe("deny")
    }

    for (const opaque of [
      "find . -maxdepth 0 -exec sh -c 'echo pwn' \\;",
      "find . -execdir rm {} +",
      "find . -ok rm {} \\;",
      "sed -n '1e id' src/app.ts",
      "sed -n 's/.*/id/e' src/app.ts",
      "sed -n '1w out.txt' src/app.ts",
      "sed -n '1W out.txt' src/app.ts",
      "sed -n 's/a/b/w out.txt' src/app.ts",
      "sed -n -f evil.sed src/app.ts",
    ]) {
      const verdict = judge(readOnly, subject("bash", { command: opaque }))
      expect(verdict.effect).toBe("ask")
      expect(verdict.reason).toBeTruthy()
    }
  })
})
