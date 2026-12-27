// Builds the docs site into docs/dist: `bun docs/build.ts`, or `--serve [port]` to rebuild on change and serve it.
import { Glob } from "bun"
import { cp, mkdir, rm, watch } from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import { highlight } from "./highlight"
import { DEFAULT_THEME, loadThemes, themeCss } from "./themes"

const root = import.meta.dir
const out = path.join(root, "dist")
const SITE_URL = "https://getmi.dev"
const REPO_URL = "https://github.com/getmi-dev/mi"

type Page = { slug: string; title: string; section: string; order: number; description: string; body: string }

// Sidebar order.
const SECTIONS = ["Start", "Use", "Configure", "Reference", "More"]

function frontmatter(source: string) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(source)
  const data: Record<string, string> = {}
  if (!match) return { data, body: source }
  for (const line of match[1]!.split("\n")) {
    const at = line.indexOf(":")
    if (at > 0) data[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  return { data, body: source.slice(match[0].length) }
}

function escape(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

function unescape(text: string) {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
}

function render(markdown: string) {
  let html = Bun.markdown.html(markdown, { headings: { ids: true }, autolinks: true })
  // Code blocks: highlight and label.
  html = html.replace(/<pre><code(?: class="language-([\w-]+)")?>([\s\S]*?)<\/code><\/pre>/g, (_, lang = "", code) => {
    const label = lang ? `<span class="lang">${lang}</span>` : ""
    return `<pre data-lang="${lang}">${label}<button class="copy" type="button" aria-label="Copy">copy</button><code>${highlight(unescape(code), lang)}</code></pre>`
  })
  // GitHub-style callouts: > [!NOTE], > [!TIP], > [!WARNING].
  html = html.replace(/<blockquote>\n<p>\[!(NOTE|TIP|WARNING)\]\n?/g, (_, kind: string) => {
    return `<blockquote class="callout ${kind.toLowerCase()}"><p><span class="callout-label">${kind.toLowerCase()}</span> `
  })
  // Heading anchors.
  html = html.replace(/<h([23]) id="([^"]+)">([\s\S]*?)<\/h\1>/g, (_, level, id, text) => {
    return `<h${level} id="${id}"><a class="anchor" href="#${id}">${"#".repeat(Number(level))}</a> ${text}</h${level}>`
  })
  // Pages link to each other as `page.md`; the site serves `page.html`.
  html = html.replace(/href="([\w-]+)\.md(#[^"]*)?"/g, (_, slug, hash = "") => `href="${slug}.html${hash}"`)
  return highlightBrand(html)
}

/** Highlights standalone prose occurrences of "Mi" in the active theme's accent color, skipping code, headings, links, emphasis, and HTML tags. */
function highlightBrand(html: string): string {
  const token = /<(pre|code|script|style|svg|kbd|h[1-6]|a|strong|em)\b[^>]*>[\s\S]*?<\/\1>|<[^>]+>/gi
  let out = ""
  let last = 0
  for (const match of html.matchAll(token)) {
    const start = match.index!
    if (start > last) out += html.slice(last, start).replace(/\bMi\b/g, '<span class="mi-brand">Mi</span>')
    out += match[0]
    last = start + match[0].length
  }
  if (last < html.length) out += html.slice(last).replace(/\bMi\b/g, '<span class="mi-brand">Mi</span>')
  return out
}

async function loadPages(): Promise<Page[]> {
  const pages: Page[] = []
  for await (const file of new Glob("*.md").scan(path.join(root, "pages"))) {
    const { data, body } = frontmatter(await Bun.file(path.join(root, "pages", file)).text())
    pages.push({
      slug: file.replace(/\.md$/, ""),
      title: data.title ?? file,
      section: data.section ?? "More",
      order: Number(data.order ?? 99),
      description: data.description ?? "",
      body,
    })
  }
  return pages.sort(
    (a, b) => SECTIONS.indexOf(a.section) - SECTIONS.indexOf(b.section) || a.order - b.order || a.title.localeCompare(b.title),
  )
}

function nav(pages: Page[], current: string) {
  return SECTIONS.map((section) => {
    const items = pages.filter((page) => page.section === section)
    if (!items.length) return ""
    const links = items
      .map((page) => {
        const active = page.slug === current
        return `<li><a href="${page.slug}.html"${active ? ' aria-current="page"' : ""}>${escape(page.title)}</a></li>`
      })
      .join("")
    return `<div class="nav-section"><p class="nav-title">${section.toLowerCase()}/</p><ul>${links}</ul></div>`
  }).join("")
}

function toc(html: string) {
  const items = [...html.matchAll(/<h2 id="([^"]+)">[\s\S]*?<\/a> ([\s\S]*?)<\/h2>/g)].map(([, id, text]) => ({
    id: id!,
    label: text!.replace(/<[^>]+>/g, ""),
  }))
  if (items.length < 2) items.unshift({ id: "top", label: "Overview" })
  const links = items.map(({ id, label }) => `<li><a href="#${id}">${label}</a></li>`).join("")
  return `<nav class="toc" aria-label="On this page"><p class="nav-title">on this page</p><ul>${links}</ul></nav>`
}

const ICON_SOURCE = await Bun.file(path.join(root, "../assets/icon/mi.svg")).text()
const ICON_PATH = /d="([^"]+)"/.exec(ICON_SOURCE)![1]!.replace(/\s+/g, " ").trim()
const ICON = `<svg class="logo" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" viewBox="80 144 640 512"><title>Mi</title><path fill="currentColor" d="${ICON_PATH}"/></svg>`
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800"><title>Mi</title><path fill="__COLOR__" d="${ICON_PATH}"/></svg>`
const SPLASH = `<div class="splash">
  <h1 class="sr-only">Mi</h1>
  <svg class="splash-logo" xmlns="http://www.w3.org/2000/svg" viewBox="80 144 672 544" role="img" aria-label="Mi">
    <path class="splash-shadow" transform="translate(32 32)" d="${ICON_PATH}"/>
    <path class="splash-face" d="${ICON_PATH}"/>
  </svg>
  <p class="tagline">every harness | one interface</p>
</div>`

function layout(page: Page, pages: Page[], html: string) {
  const index = pages.indexOf(page)
  const prev = pages[index - 1]
  const next = pages[index + 1]
  const pager = [
    prev ? `<a class="prev" href="${prev.slug}.html"><span>← prev</span>${escape(prev.title)}</a>` : "<span></span>",
    next ? `<a class="next" href="${next.slug}.html"><span>next →</span>${escape(next.title)}</a>` : "<span></span>",
  ].join("")
  const title = page.slug === "index" ? "Mi — every harness, one interface" : `${page.title} · Mi`
  const canonical = page.slug === "index" ? `${SITE_URL}/` : `${SITE_URL}/${page.slug}.html`
  return `<!doctype html>
<html lang="en" data-theme="${DEFAULT_THEME}" data-mode="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<meta name="description" content="${escape(page.description)}">
<link rel="canonical" href="${canonical}">
<link rel="icon" href="favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="themes.css">
<link rel="stylesheet" href="site.css">
<script>${PRELOAD}</script>
<script src="site.js" defer></script>
</head>
<body id="top">
<header class="top">
  <div class="top-inner">
    <a class="brand" href="index.html">${ICON}<span class="mi-brand">Mi</span><span class="dim">docs</span></a>
    <div class="actions">
      <button type="button" data-open="search"><kbd>/</kbd> search</button>
      <button type="button" data-open="themes"><kbd>t</kbd> theme <span class="theme-name"></span></button>
      <button type="button" data-cycle-mode><kbd>m</kbd> <span class="mode-name">auto</span></button>
    </div>
  </div>
</header>
<div class="shell">
  <div class="sidebar">
    <button type="button" class="menu" aria-expanded="false">menu</button>
    <nav aria-label="Docs">${nav(pages, page.slug)}</nav>
  </div>
  <main>
    <article>${html}</article>
    <nav class="pager" aria-label="Pages">${pager}</nav>
  </main>
  ${toc(html)}
</div>
<footer class="site-footer">
  <div class="site-footer-inner">
    <div class="site-footer-brand">
      <a class="brand" href="index.html">${ICON}<span class="mi-brand">Mi</span><span class="dim">docs</span></a>
      <p class="dim">every harness | one interface</p>
    </div>
    <div class="site-footer-col">
      <p class="nav-title">start/</p>
      <ul>
        <li><a href="getting-started.html">Getting started</a></li>
        <li><a href="examples.html">Examples</a></li>
        <li><a href="harnesses.html">Harnesses</a></li>
        <li><a href="interface.html">Interface &amp; status bar</a></li>
      </ul>
    </div>
    <div class="site-footer-col">
      <p class="nav-title">reference/</p>
      <ul>
        <li><a href="configuration.html">Configuration</a></li>
        <li><a href="commands.html">Commands</a></li>
        <li><a href="keybindings.html">Keybindings</a></li>
        <li><a href="styling.html">Styling</a></li>
      </ul>
    </div>
    <div class="site-footer-col">
      <p class="nav-title">project/</p>
      <ul>
        <li><a href="${REPO_URL}">GitHub</a></li>
        <li><a href="${REPO_URL}/releases">Releases</a></li>
        <li><a href="privacy.html">Privacy &amp; security</a></li>
        <li><a href="development.html">Development</a></li>
      </ul>
    </div>
    <div class="site-footer-col">
      <p class="nav-title">shortcuts/</p>
      <ul>
        <li><button type="button" data-open="search"><kbd>/</kbd> search</button></li>
        <li><button type="button" data-open="themes"><kbd>t</kbd> theme</button></li>
        <li><button type="button" data-cycle-mode><kbd>m</kbd> dark / light</button></li>
        <li><a href="#top">↑ back to top</a></li>
      </ul>
    </div>
  </div>
</footer>
<div class="status">
  <span><span class="accent">●</span> <span class="mi-brand">Mi</span></span><span class="dim">·</span><span class="theme-name"></span><span class="dim">·</span><span class="mode-name"></span>
  <span class="spacer"></span>
  <a href="${REPO_URL}">github</a>
</div>
<dialog class="palette" aria-label="Palette">
  <form method="dialog">
    <div class="palette-head"><span class="palette-title"></span><kbd>esc</kbd></div>
    <input type="text" autocomplete="off" spellcheck="false" aria-label="Filter">
    <ul role="listbox"></ul>
  </form>
</dialog>
</body>
</html>
`
}

// Applies the saved theme and mode before the first paint.
const PRELOAD = `(()=>{try{const t=localStorage.getItem("mi-docs-theme")||"${DEFAULT_THEME}",m=localStorage.getItem("mi-docs-mode")||"auto",d=document.documentElement;d.dataset.theme=t;d.dataset.modePref=m;d.dataset.mode=m==="auto"?(matchMedia("(prefers-color-scheme: light)").matches?"light":"dark"):m}catch{}})()`

function searchIndex(pages: Page[], rendered: Map<string, string>) {
  const entries: { title: string; page: string; href: string }[] = []
  for (const page of pages) {
    entries.push({ title: page.title, page: page.section, href: `${page.slug}.html` })
    for (const [, level, id, text] of rendered.get(page.slug)!.matchAll(/<h([23]) id="([^"]+)">[\s\S]*?<\/a> ([\s\S]*?)<\/h\1>/g)) {
      entries.push({
        title: unescape(text!.replace(/<[^>]+>/g, "")),
        page: page.title + (level === "3" ? " ›" : ""),
        href: `${page.slug}.html#${id}`,
      })
    }
  }
  return entries
}

export async function build() {
  const started = performance.now()
  const [pages, themes] = await Promise.all([loadPages(), loadThemes()])
  await rm(out, { recursive: true, force: true })
  await mkdir(out, { recursive: true })
  const rendered = new Map(pages.map((page) => [page.slug, render(page.body)]))
  // The themes page gets one preview per theme.
  const gallery = themes
    .map((theme) => {
      const modes = Object.keys(theme.modes)
      return `<button type="button" class="swatch" data-theme="${theme.name}" data-mode="${modes.includes("dark") ? "dark" : modes[0]}" data-set-theme="${theme.name}">
<span class="swatch-bar"><span class="swatch-name">${theme.name}</span><span class="dim">${modes.join(" ")}</span></span>
<span class="swatch-body"><span class="syn-keyword">const</span> <span class="syn-function">mi</span> <span class="syn-operator">=</span> <span class="syn-string">"every harness"</span>
<span class="diff-add">+ allow</span>  <span class="diff-del">- deny</span>  <span class="accent">ask</span></span></button>`
    })
    .join("")
  for (const page of pages) {
    const html = rendered
      .get(page.slug)!
      .replace("<p>{{splash}}</p>", SPLASH)
      .replace("<p>{{themes}}</p>", `<div class="gallery">${gallery}</div>`)
    await Bun.write(path.join(out, `${page.slug}.html`), layout(page, pages, html))
  }
  const list = themes.map((theme) => ({ name: theme.name, modes: Object.keys(theme.modes) }))
  const defaultAccent = themes.find((theme) => theme.name === DEFAULT_THEME)?.modes.dark?.accent ?? "#5c9eff"
  await Bun.write(path.join(out, "themes.css"), themeCss(themes))
  await Bun.write(path.join(out, "site.css"), Bun.file(path.join(root, "site/site.css")))
  await Bun.write(
    path.join(out, "site.js"),
    `const DEFAULT_THEME=${JSON.stringify(DEFAULT_THEME)};\nconst FAVICON=${JSON.stringify(FAVICON_SVG)};\nconst THEMES=${JSON.stringify(list)};\nconst SEARCH=${JSON.stringify(searchIndex(pages, rendered))};\n` +
      (await Bun.file(path.join(root, "site/site.js")).text()),
  )
  await Bun.write(path.join(out, "favicon.svg"), FAVICON_SVG.replace("__COLOR__", defaultAccent))
  await Bun.write(path.join(out, "CNAME"), "getmi.dev\n")
  await Bun.write(path.join(out, "install.sh"), Bun.file(path.join(root, "site/install.sh")))
  const assetsDir = path.join(root, "assets")
  if (existsSync(assetsDir)) await cp(assetsDir, path.join(out, "assets"), { recursive: true })
  console.log(`docs: ${pages.length} pages, ${themes.length} themes in ${Math.round(performance.now() - started)} ms → ${out}`)
}

await build()

if (process.argv.includes("--serve")) {
  const port = Number(process.argv[process.argv.indexOf("--serve") + 1]) || 4321
  Bun.serve({
    port,
    async fetch(request) {
      const pathname = decodeURIComponent(new URL(request.url).pathname)
      const file = Bun.file(path.join(out, pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")))
      if (!path.join(out, pathname).startsWith(out) || !(await file.exists())) return new Response("not found", { status: 404 })
      return new Response(file)
    },
  })
  console.log(`docs: http://localhost:${port}`)
  let pending: Timer | undefined
  for await (const event of watch(root, { recursive: true })) {
    if (event.filename?.startsWith("dist")) continue
    clearTimeout(pending)
    pending = setTimeout(() => build().catch((error) => console.error(error)), 50)
  }
}
