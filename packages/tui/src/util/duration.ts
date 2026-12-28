/** Compact elapsed time, e.g. `850ms`, `12.4s`, `3m 5s`, `2h 10m` or `1d 4h`. */
export function duration(input: number): string {
  if (input < 1000) return `${input}ms`
  if (input < 60_000) return `${(input / 1000).toFixed(1)}s`
  if (input < 3_600_000) {
    const minutes = Math.floor(input / 60_000)
    const seconds = Math.floor((input % 60_000) / 1000)
    return `${minutes}m ${seconds}s`
  }
  if (input < 86_400_000) {
    const hours = Math.floor(input / 3_600_000)
    const minutes = Math.floor((input % 3_600_000) / 60_000)
    return `${hours}h ${minutes}m`
  }
  const days = Math.floor(input / 86_400_000)
  const hours = Math.floor((input % 86_400_000) / 3_600_000)
  return `${days}d ${hours}h`
}
