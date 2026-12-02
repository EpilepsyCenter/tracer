/**
 * Put several traces on one shared x grid for uPlot.
 *
 * uPlot wants every series aligned to a single x array, but each
 * trace in a figure arrives on its own time grid: a different source
 * window, a different x offset, and its own LTTB decimation. The grid
 * here is the union of all of them, so every trace keeps its own
 * sample points and is only linearly interpolated at the points that
 * belong to the others (which lie on the same polyline, so nothing
 * visible changes). Outside its own time span a trace is `null`.
 *
 * The previous approach resampled everything onto the longest
 * trace's grid, so a trace whose time span that grid did not cover
 * was not drawn at all, and a short piece next to a long sweep was
 * reduced to a handful of points.
 */

export type YVal = number | null

/** Above this many grid points the union is thinned, to bound the
 *  work when dozens of long, separately decimated sweeps are overlaid.
 *  Thinning is the only lossy path. */
const MAX_GRID_POINTS = 60000

function sameGrid(a: number[], b: number[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function resample(t: number[], v: YVal[], x: number[]): YVal[] {
  const out: YVal[] = new Array(x.length).fill(null)
  const n = t.length
  if (n === 0) return out
  const tFirst = t[0]
  const tLast = t[n - 1]
  const val = (k: number): YVal => {
    const y = v[k]
    return y != null && Number.isFinite(y) ? y : null
  }
  let j = 0
  for (let i = 0; i < x.length; i++) {
    const xi = x[i]
    if (xi < tFirst) continue
    if (xi > tLast) break
    while (j < n - 1 && t[j + 1] < xi) j++
    if (xi === t[j]) { out[i] = val(j); continue }
    if (j + 1 >= n) continue
    if (xi === t[j + 1]) { out[i] = val(j + 1); continue }
    const y0 = val(j)
    const y1 = val(j + 1)
    if (y0 == null || y1 == null) continue
    out[i] = y0 + (y1 - y0) * ((xi - t[j]) / (t[j + 1] - t[j]))
  }
  return out
}

export function alignToSharedGrid(
  series: { t: number[]; v: YVal[] }[],
): { x: number[]; ys: YVal[][] } {
  if (series.length === 0) return { x: [], ys: [] }
  const first = series[0].t
  if (series.every((s) => sameGrid(s.t, first))) {
    return { x: first, ys: series.map((s) => s.v) }
  }

  // Distinct grids only — sweeps of one series usually share theirs.
  const grids: number[][] = []
  for (const s of series) {
    if (!grids.some((g) => sameGrid(g, s.t))) grids.push(s.t)
  }
  let total = 0
  for (const g of grids) total += g.length
  const merged = new Float64Array(total)
  let at = 0
  for (const g of grids) { merged.set(g, at); at += g.length }
  merged.sort()

  let x: number[] = []
  let last = NaN
  for (let i = 0; i < merged.length; i++) {
    const t = merged[i]
    if (t !== last && Number.isFinite(t)) { x.push(t); last = t }
  }
  if (x.length > MAX_GRID_POINTS) {
    const stride = Math.ceil(x.length / MAX_GRID_POINTS)
    const thin: number[] = []
    for (let i = 0; i < x.length; i += stride) thin.push(x[i])
    if (thin[thin.length - 1] !== x[x.length - 1]) thin.push(x[x.length - 1])
    x = thin
  }
  return { x, ys: series.map((s) => resample(s.t, s.v, x)) }
}

/** Min / max of the finite values in a set of arrays, or null. */
export function finiteExtent(arrays: ArrayLike<YVal>[]): [number, number] | null {
  let lo = Infinity
  let hi = -Infinity
  for (const arr of arrays) {
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i]
      if (v == null || !Number.isFinite(v)) continue
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
  }
  return Number.isFinite(lo) && Number.isFinite(hi) ? [lo, hi] : null
}

/**
 * Forget the saved zoom of every scale whose data extent changed
 * since the last build, so the view re-fits to what is now plotted.
 *
 * The previews keep the user's zoom across rebuilds by saving each
 * scale's range, and they save it even when the user never zoomed
 * (the export needs the numbers). Without this, a trace added later,
 * or a source window moved to another part of the sweep, was drawn
 * under the range fitted to the old data: clipped, or off screen.
 * Extents are taken before the y offset, so dragging a trace up or
 * down, or restyling it, leaves the zoom alone.
 */
export function refitChangedScales(
  prev: Record<string, [number, number]>,
  next: Record<string, [number, number]>,
  saved: Record<string, { min: number; max: number }>,
): void {
  for (const key of Object.keys(next)) {
    const a = prev[key]
    const b = next[key]
    if (a) {
      const tol = 1e-9 * Math.max(1, Math.abs(b[0]), Math.abs(b[1]))
      if (Math.abs(a[0] - b[0]) > tol || Math.abs(a[1] - b[1]) > tol) delete saved[key]
    }
    prev[key] = b
  }
  for (const key of Object.keys(prev)) if (!(key in next)) delete prev[key]
}
