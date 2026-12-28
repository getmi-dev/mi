/**
 * Clip text to a UTF-16 code-unit budget without splitting a surrogate pair at the cut.
 */
export namespace TextBoundary {
  /** The first `limit` code units of `text`, without an orphaned high surrogate at the cut. */
  export function head(text: string, limit: number): string {
    if (text.length <= limit) return text
    const code = text.charCodeAt(limit - 1)
    return text.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit)
  }

  /** The last `limit` code units of `text`, without an orphaned low surrogate at the cut. */
  export function tail(text: string, limit: number): string {
    if (text.length <= limit) return text
    const start = text.length - limit
    const code = text.charCodeAt(start)
    return text.slice(code >= 0xdc00 && code <= 0xdfff ? start + 1 : start)
  }
}
