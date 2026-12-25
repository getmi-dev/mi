// A small highlighter for the languages the docs use. Each rule is [class, pattern]; the first match at a position wins.
type Rule = [string, RegExp]

const STRING: Rule = ["syn-string", /"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/y]
const NUMBER: Rule = ["syn-number", /\b-?\d+(?:\.\d+)?\b/y]

const LANGUAGES: Record<string, Rule[]> = {
  sh: [
    ["syn-comment", /#.*/y],
    STRING,
    ["syn-keyword", /(?<![\w-])(?:mi|bun|git|cd|curl|bash|brew|yay|paru|tar|claude|codex|agy|copilot|export|omarchy|cp|mkdir)(?![\w-])/y],
    ["syn-type", /(?<![\w-])--?[\w-]+/y],
    ["syn-operator", /&&|\|\||[|<>]/y],
  ],
  json: [
    ["syn-comment", /\/\/.*/y],
    ["syn-function", /"(?:[^"\\\n]|\\.)*"(?=\s*:)/y],
    STRING,
    NUMBER,
    ["syn-keyword", /\b(?:true|false|null)\b/y],
    ["syn-punct", /[{}[\],:]/y],
  ],
  toml: [
    ["syn-comment", /#.*/y],
    ["syn-type", /^\s*\[[^\]\n]+\]/my],
    ["syn-function", /^\s*[\w.-]+(?=\s*=)/my],
    STRING,
    NUMBER,
    ["syn-keyword", /\b(?:true|false)\b/y],
    ["syn-punct", /[[\],=]/y],
  ],
  ts: [
    ["syn-comment", /\/\/.*|\/\*[\s\S]*?\*\//y],
    STRING,
    ["syn-string", /`(?:[^`\\]|\\.)*`/y],
    [
      "syn-keyword",
      /(?<!\.)\b(?:as|async|await|break|case|catch|class|const|continue|default|else|enum|export|extends|false|finally|for|from|function|if|implements|import|in|instanceof|interface|keyof|let|new|null|of|readonly|return|satisfies|switch|throw|true|try|type(?!\s*:)|typeof|undefined|var|void|while)\b/y,
    ],
    ["syn-function", /\b[A-Za-z_]\w*(?=(?:<[^>\n]*>)?\()/y],
    [
      "syn-type",
      /(?<!\.)\b(?:any|bigint|boolean|never|number|object|string|symbol|unknown)\b|\b[A-Z][A-Za-z0-9_]*[a-z]\w*\b|(?<=<\/?)[A-Za-z][\w-]*(?=[\s/>])/y,
    ],
    NUMBER,
    ["syn-operator", /===|!==|=>|\?\?=?|&&|\|\||\+\+|--|<\/|[=+\-*/<>!]=?/y],
  ],
  markdown: [
    ["syn-punct", /^---$/my],
    ["syn-keyword", /^#{1,6} .*/my],
    ["syn-function", /^\s*(?:"(?:[^"\\\n]|\\.)*"|[\w.-]+)(?=\s*:)/my],
    STRING,
    ["syn-string", /`[^`\n]+`/y],
    ["syn-keyword", /\b(?:true|false)\b/y],
  ],
}
LANGUAGES.bash = LANGUAGES.shell = LANGUAGES.sh!
LANGUAGES.jsonc = LANGUAGES.json!
LANGUAGES.js = LANGUAGES.jsx = LANGUAGES.tsx = LANGUAGES.typescript = LANGUAGES.ts!
LANGUAGES.md = LANGUAGES.markdown!

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

export function highlight(code: string, lang: string) {
  const rules = LANGUAGES[lang]
  if (!rules) return escape(code)
  let html = ""
  let plain = ""
  let at = 0
  outer: while (at < code.length) {
    for (const [name, pattern] of rules) {
      pattern.lastIndex = at
      const match = pattern.exec(code)
      if (match && match[0].length) {
        html += escape(plain) + `<span class="${name}">${escape(match[0])}</span>`
        plain = ""
        at += match[0].length
        continue outer
      }
    }
    plain += code[at]
    at++
  }
  return html + escape(plain)
}
