// Mulberry32. Keep each server's clock independent from packet jitter and loss,
// so a new network fault does not also change unrelated election timeouts.
export function randomStream(seed: number, stream: number) {
  let state = (seed + Math.imul(stream, 0x9e3779b9)) >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let x = Math.imul(state ^ (state >>> 15), state | 1)
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61)
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}
