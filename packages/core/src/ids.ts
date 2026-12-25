// OpenCode-style IDs: a type prefix and a time-ordered body, so IDs sort by creation.
let last = 0
let counter = 0

export function newId(prefix: "ses" | "msg" | "per" | "frm" | "evt" | "prt" | "sec" | "pui" | "sud") {
  const now = Date.now()
  counter = now === last ? counter + 1 : 0
  last = now
  const time = (now * 0x1000 + counter).toString(16).padStart(14, "0")
  const random = Array.from(crypto.getRandomValues(new Uint8Array(7)), (byte) => (byte % 36).toString(36)).join("")
  return `${prefix}_${time}${random}`
}
