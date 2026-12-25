// DEFAULT_THEME, FAVICON, THEMES and SEARCH are prepended by build.ts.
const root = document.documentElement
const store = {
  get: (key, fallback) => {
    try { return localStorage.getItem(key) ?? fallback } catch { return fallback }
  },
  set: (key, value) => {
    try { localStorage.setItem(key, value) } catch {}
  },
}
const light = matchMedia("(prefers-color-scheme: light)")

let theme = store.get("mi-docs-theme", DEFAULT_THEME)
let modePref = store.get("mi-docs-mode", "auto")
let faviconColor = ""
if (!THEMES.some((t) => t.name === theme)) theme = DEFAULT_THEME

function updateFavicon() {
  const color = getComputedStyle(root).getPropertyValue("--accent").trim()
  if (!color || color === faviconColor) return
  faviconColor = color
  let link = document.querySelector('link[rel="icon"]')
  if (!link) {
    link = document.createElement("link")
    link.rel = "icon"
    document.head.append(link)
  }
  link.type = "image/svg+xml"
  link.href = `data:image/svg+xml,${encodeURIComponent(FAVICON.replace("__COLOR__", color))}`
}

function apply(name = theme) {
  root.dataset.theme = name
  root.dataset.modePref = modePref
  root.dataset.mode = modePref === "auto" ? (light.matches ? "light" : "dark") : modePref
  const info = THEMES.find((t) => t.name === name)
  // A single-mode theme looks the same in both modes; say which one it is.
  const shown = info && info.modes.length === 1 ? info.modes[0] : root.dataset.mode
  for (const el of document.querySelectorAll(".theme-name")) el.textContent = name
  for (const el of document.querySelectorAll(".mode-name")) el.textContent = modePref === "auto" ? `auto (${shown})` : shown
  for (const el of document.querySelectorAll(".swatch")) el.classList.toggle("current", el.dataset.setTheme === theme)
  updateFavicon()
}

function setTheme(name) {
  theme = name
  store.set("mi-docs-theme", name)
  apply()
}

function cycleMode() {
  modePref = { auto: "dark", dark: "light", light: "auto" }[modePref] ?? "auto"
  store.set("mi-docs-mode", modePref)
  apply()
}

light.addEventListener("change", () => apply())

// ── palette ────────────────────────────────────────────────

const dialog = document.querySelector(".palette")
const input = dialog.querySelector("input")
const list = dialog.querySelector("ul")
let kind = "search"
let items = []
let selected = 0

function fuzzy(query, text) {
  if (!query) return true
  text = text.toLowerCase()
  let at = 0
  for (const char of query.toLowerCase()) {
    at = text.indexOf(char, at)
    if (at < 0) return false
    at++
  }
  return true
}

function sources(query) {
  if (kind === "themes") {
    return THEMES.filter((t) => fuzzy(query, t.name)).map((t) => ({
      title: t.name,
      meta: t.name === theme ? "● current" : t.modes.join(" "),
      value: t.name,
    }))
  }
  const q = query.trim()
  const matches = SEARCH.filter((entry) => fuzzy(q, entry.title) || (q.length > 2 && entry.page.toLowerCase().includes(q.toLowerCase())))
  // Exact substrings first.
  matches.sort((a, b) => {
    const rank = (e) => (e.title.toLowerCase().includes(q.toLowerCase()) ? 0 : 1)
    return rank(a) - rank(b)
  })
  return matches.slice(0, 60).map((entry) => ({ title: entry.title, meta: entry.page, value: entry.href }))
}

function draw() {
  items = sources(input.value)
  const choices = items.filter((item) => !item.group)
  selected = Math.min(selected, Math.max(choices.length - 1, 0))
  list.replaceChildren()
  if (!choices.length) {
    const li = document.createElement("li")
    li.className = "empty"
    li.textContent = "no results"
    list.append(li)
    return
  }
  let index = 0
  for (const item of items) {
    const li = document.createElement("li")
    if (item.group) {
      li.className = "group"
      li.textContent = item.group
    } else {
      const i = index++
      li.setAttribute("role", "option")
      li.setAttribute("aria-selected", String(i === selected))
      li.innerHTML = `<span></span><span class="dim"></span>`
      li.firstChild.textContent = item.title
      li.lastChild.textContent = item.meta
      li.addEventListener("mousemove", () => {
        if (selected !== i) move(i - selected)
      })
      li.addEventListener("click", () => choose())
    }
    list.append(li)
  }
  list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" })
}

function current() {
  return items.filter((item) => !item.group)[selected]
}

function move(by) {
  const count = items.filter((item) => !item.group).length
  if (!count) return
  selected = (selected + by + count) % count
  draw()
  // Themes preview as you move, like /themes in Mi.
  if (kind === "themes" && current()) apply(current().value)
}

function choose() {
  const item = current()
  if (!item) return
  if (kind === "themes") setTheme(item.value)
  dialog.close()
  if (kind === "search") location.href = item.value
}

function open(which) {
  kind = which
  dialog.querySelector(".palette-title").textContent = which === "themes" ? "Themes" : "Search"
  input.placeholder = which === "themes" ? "Filter themes" : "Search the docs"
  input.value = ""
  selected = which === "themes" ? Math.max(0, sources("").filter((i) => !i.group).findIndex((i) => i.value === theme)) : 0
  draw()
  dialog.showModal()
  input.focus()
}

input.addEventListener("input", () => {
  selected = 0
  draw()
  if (kind === "themes" && current()) apply(current().value)
})
input.addEventListener("keydown", (event) => {
  const keys = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }
  if (event.key in keys || (event.ctrlKey && (event.key === "n" || event.key === "p"))) {
    event.preventDefault()
    move(keys[event.key] ?? (event.key === "n" ? 1 : -1))
  } else if (event.key === "Enter") {
    event.preventDefault()
    choose()
  }
})
dialog.addEventListener("close", () => apply())
dialog.addEventListener("click", (event) => {
  if (event.target === dialog) dialog.close()
})

// ── wiring ─────────────────────────────────────────────────

for (const button of document.querySelectorAll("[data-open]")) {
  button.addEventListener("click", () => open(button.dataset.open))
}
for (const button of document.querySelectorAll("[data-cycle-mode]")) button.addEventListener("click", cycleMode)
for (const swatch of document.querySelectorAll("[data-set-theme]")) {
  swatch.addEventListener("click", () => setTheme(swatch.dataset.setTheme))
}

document.addEventListener("keydown", (event) => {
  if (dialog.open || event.altKey || event.metaKey) return
  if (event.target.closest("input, textarea, select, [contenteditable]")) return
  if ((event.key === "k" && event.ctrlKey) || (event.key === "/" && !event.ctrlKey)) {
    event.preventDefault()
    open("search")
  } else if (event.ctrlKey) {
    return
  } else if (event.key === "t") {
    event.preventDefault()
    open("themes")
  } else if (event.key === "m") {
    event.preventDefault()
    cycleMode()
  }
})

for (const button of document.querySelectorAll("pre .copy")) {
  button.addEventListener("click", async () => {
    const code = button.parentElement.querySelector("code").innerText.replace(/\n$/, "")
    try {
      await navigator.clipboard.writeText(code)
      button.textContent = "copied"
    } catch {
      button.textContent = "failed"
    }
    setTimeout(() => (button.textContent = "copy"), 1200)
  })
}

// On narrow screens the sidebar is a menu.
const menu = document.querySelector(".sidebar .menu")
menu?.addEventListener("click", () => {
  const open = menu.parentElement.classList.toggle("open")
  menu.setAttribute("aria-expanded", String(open))
})

// Highlight the section in view.
const tocLinks = [...document.querySelectorAll(".toc a")]
if (tocLinks.length) {
  const headings = tocLinks.map((a) => document.getElementById(decodeURIComponent(a.hash.slice(1)))).filter(Boolean)
  const base = 140
  let pinned = null
  const setActive = (id) => {
    for (const a of tocLinks) a.classList.toggle("active", a.hash === `#${id}`)
  }
  const update = () => {
    if (!headings.length) return
    if (pinned) return setActive(pinned)
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
    const last = headings[headings.length - 1]
    // Ramp the activation line down across the final stretch so short bottom sections are always visited.
    const lastAtBottom = last.getBoundingClientRect().top + window.scrollY - maxScroll
    const extra = Math.max(0, lastAtBottom - base + 24)
    let cutoff = base
    if (maxScroll > 0 && extra > 0) {
      const ramp = Math.min(maxScroll, Math.max(320, extra * 1.5))
      const remaining = Math.max(0, maxScroll - window.scrollY)
      const t = Math.max(0, Math.min(1, 1 - remaining / ramp))
      cutoff = base + t * extra
    }
    let active = headings[0]
    for (const heading of headings) if (heading.getBoundingClientRect().top <= cutoff) active = heading
    setActive(active.id)
  }
  for (const a of tocLinks) {
    a.addEventListener("click", () => {
      pinned = decodeURIComponent(a.hash.slice(1))
      setActive(pinned)
    })
  }
  const unpin = () => {
    if (!pinned) return
    pinned = null
    update()
  }
  addEventListener("wheel", unpin, { passive: true })
  addEventListener("touchstart", unpin, { passive: true })
  addEventListener("keydown", (event) => {
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) unpin()
  })
  addEventListener("scroll", update, { passive: true })
  addEventListener("resize", update, { passive: true })
  update()
}

apply()
