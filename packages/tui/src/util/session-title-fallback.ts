const pattern = /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export interface TitleInfo {
  readonly title?: string
  readonly parentID?: string
  readonly time: { readonly created: number }
}

/** Supplies the timestamped title required by compatibility surfaces. */
export function withTimestampedFallback(info: TitleInfo): string {
  return info.title ?? fallback(info)
}

/** Supplies a compact human label and collapses historical timestamped fallbacks. */
export function displayLabel(info: { readonly title?: string; readonly parentID?: string }): string {
  if (!info.title) return info.parentID ? "Child session" : "New session"
  return info.title.match(pattern)?.[1] ?? info.title
}

/** Recognizes missing and historical root or child fallback titles. */
export function isFallbackTitle(title: string | undefined): boolean {
  return title === undefined || pattern.test(title)
}

/** Recognizes a missing title or the exact root fallback for this session. */
export function isExactRootFallback(info: TitleInfo): boolean {
  return info.title === undefined || info.title === fallback({ time: info.time })
}

function fallback(info: { readonly parentID?: string; readonly time: { readonly created: number } }): string {
  return `${info.parentID ? "Child" : "New"} session - ${new Date(info.time.created).toISOString()}`
}
