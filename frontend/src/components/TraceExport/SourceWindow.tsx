import React, { useCallback, useEffect, useRef, useState } from 'react'
import { TraceItem, useTraceExportStore } from '../../stores/traceExportStore'
import { useThemeStore } from '../../stores/themeStore'
import { NumInput } from '../common/NumInput'

interface Props {
  item: TraceItem
}

const HEIGHT = 96
const EDGE_PX = 6
const MIN_ZOOM_SPAN_S = 0.002

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function clamp(v: number, lo: number, hi: number) { return Math.max(lo, Math.min(hi, v)) }

type Range = [number, number]
type DragMode = 'new' | 'move' | 'left' | 'right'

/**
 * Picks which piece of the source sweep a trace item shows.
 *
 * An overview of the sweep with the chosen piece shaded: drag on the
 * trace to mark a piece, drag the piece to slide it, drag an edge to
 * resize it. The wheel zooms the overview so a couple of seconds can
 * be picked out of a long continuous recording; the overview trace
 * is re-fetched for the visible range, so it stays sharp when zoomed.
 * Start / End / Length give exact values, and the arrows step the
 * piece along the sweep by its own length.
 *
 * The overview shows the raw sweep (no filter or baseline) — it is
 * for finding the place, the figure preview shows the processed data.
 */
export function SourceWindow({ item }: Props) {
  const backendUrl = useTraceExportStore((s) => s.backendUrl)
  const updateItem = useTraceExportStore((s) => s.updateItem)
  const theme = useThemeStore((s) => s.theme)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)

  /** Sweep length in seconds, known after the first whole-sweep fetch. */
  const [duration, setDuration] = useState<number | null>(null)
  /** Visible range of the overview; null = whole sweep. */
  const [view, setView] = useState<Range | null>(null)
  const [overview, setOverview] = useState<{ t: number[]; v: number[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Piece being dragged, before it is committed to the store. */
  const [draft, setDraft] = useState<Range | null>(null)
  const [hoverCursor, setHoverCursor] = useState('crosshair')

  const sweep = item.sweeps[0]
  const sourceKey = `${item.file_path}|${item.group}|${item.series}|${item.trace}|${sweep}`

  // A different source means a different sweep length and overview.
  useEffect(() => {
    setDuration(null); setView(null); setOverview(null); setDraft(null); setError(null)
  }, [sourceKey])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const e = entries[0]
      if (e) setWidth(Math.floor(e.contentRect.width))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // ----- Overview data ----------------------------------------------------
  const viewA = view ? view[0] : null
  const viewB = view ? view[1] : null
  useEffect(() => {
    if (!backendUrl || sweep == null) return
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const resp = await fetch(`${backendUrl}/api/trace_export/render_data`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: [{
              id: 'overview',
              file_path: item.file_path,
              group: item.group,
              series: item.series,
              trace: item.trace,
              sweeps: [sweep],
              show_individuals: false,
              show_mean: true,
              x_range: viewA != null && viewB != null ? [viewA, viewB] : null,
            }],
            series_cfgs: {},
            decim_max_points: 1500,
          }),
        })
        if (cancelled) return
        if (!resp.ok) { setError(`Could not load the sweep (${resp.status})`); return }
        const json = await resp.json()
        if (cancelled) return
        const s = json.items?.[0]?.series?.[0]
        if (!s || !s.time?.length) { setError('The sweep is empty.'); return }
        setError(null)
        setOverview({ t: s.time, v: s.values })
        if (viewA == null) setDuration(s.time[s.time.length - 1])
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      }
    }, viewA == null ? 0 : 120)
    return () => { cancelled = true; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backendUrl, sourceKey, viewA, viewB])

  // ----- Geometry ---------------------------------------------------------
  const dur = duration ?? 0
  const vis: Range = view ?? [0, dur]
  const visSpan = Math.max(vis[1] - vis[0], 1e-12)
  const tToPx = useCallback(
    (t: number) => ((t - vis[0]) / visSpan) * width,
    [vis[0], visSpan, width], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const pxToT = useCallback(
    (px: number) => vis[0] + (px / Math.max(1, width)) * visSpan,
    [vis[0], visSpan, width], // eslint-disable-line react-hooks/exhaustive-deps
  )

  const committed: Range | null = item.x_range
  const shown: Range | null = draft ?? committed

  // ----- Draw -------------------------------------------------------------
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || width <= 0) return
    const dpr = window.devicePixelRatio || 1
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(HEIGHT * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, HEIGHT)
    if (!overview || duration == null) return

    const labelH = 14
    const plotH = HEIGHT - labelH
    let lo = Infinity, hi = -Infinity
    for (let i = 0; i < overview.t.length; i++) {
      const t = overview.t[i]
      if (t < vis[0] || t > vis[1]) continue
      const v = overview.v[i]
      if (v == null || !Number.isFinite(v)) continue
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0; hi = 1 }
    if (hi === lo) { hi += 1; lo -= 1 }
    const pad = (hi - lo) * 0.06
    lo -= pad; hi += pad
    const yPx = (v: number) => plotH - ((v - lo) / (hi - lo)) * plotH

    const accent = cssVar('--accent')
    if (shown) {
      const x0 = clamp(tToPx(shown[0]), 0, width)
      const x1 = clamp(tToPx(shown[1]), 0, width)
      ctx.globalAlpha = 0.2
      ctx.fillStyle = accent
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), plotH)
      ctx.globalAlpha = 1
    }

    ctx.beginPath()
    let pen = false
    for (let i = 0; i < overview.t.length; i++) {
      const v = overview.v[i]
      if (v == null || !Number.isFinite(v)) { pen = false; continue }
      const x = tToPx(overview.t[i])
      const y = yPx(v)
      if (pen) ctx.lineTo(x, y)
      else { ctx.moveTo(x, y); pen = true }
    }
    ctx.strokeStyle = cssVar('--text-primary')
    ctx.lineWidth = 1
    ctx.stroke()

    if (shown) {
      ctx.strokeStyle = accent
      ctx.lineWidth = 2
      for (const t of shown) {
        const x = tToPx(t)
        if (x < -1 || x > width + 1) continue
        const xx = clamp(x, 1, width - 1)
        ctx.beginPath(); ctx.moveTo(xx, 0); ctx.lineTo(xx, plotH); ctx.stroke()
      }
    }

    ctx.fillStyle = cssVar('--text-muted')
    ctx.font = `10px ${cssVar('--font-mono') || 'monospace'}`
    ctx.textBaseline = 'bottom'
    ctx.textAlign = 'left'
    ctx.fillText(`${fmtTime(vis[0])} s`, 2, HEIGHT - 1)
    ctx.textAlign = 'right'
    ctx.fillText(`${fmtTime(vis[1])} s`, width - 2, HEIGHT - 1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overview, duration, width, vis[0], vis[1], shown?.[0], shown?.[1], theme])

  // ----- Wheel: zoom the overview (horizontal scroll pans) ----------------
  const wheelStateRef = useRef({ vis, dur, width })
  wheelStateRef.current = { vis, dur, width }
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = (ev: WheelEvent) => {
      const { vis: cur, dur: total, width: w } = wheelStateRef.current
      if (total <= 0 || w <= 0) return
      ev.preventDefault()
      const span = cur[1] - cur[0]
      let a: number, b: number
      if (Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
        const shift = (ev.deltaX / w) * span
        a = cur[0] + shift; b = cur[1] + shift
      } else {
        const rect = canvas.getBoundingClientRect()
        const anchor = cur[0] + ((ev.clientX - rect.left) / w) * span
        const factor = ev.deltaY > 0 ? 1.25 : 0.8
        const next = clamp(span * factor, Math.min(MIN_ZOOM_SPAN_S, total), total)
        a = anchor - (anchor - cur[0]) * (next / span)
        b = a + next
      }
      if (a < 0) { b -= a; a = 0 }
      if (b > total) { a -= b - total; b = total }
      a = Math.max(0, a)
      setView(b - a >= total * 0.999 ? null : [a, b])
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [])

  // ----- Pointer: mark / slide / resize the piece -------------------------
  const hitTest = (px: number): DragMode => {
    if (!committed) return 'new'
    const x0 = tToPx(committed[0])
    const x1 = tToPx(committed[1])
    // The edge grab zones reach EDGE_PX outwards but only a quarter
    // of the piece inwards, so a narrow piece can still be grabbed by
    // its middle and slid.
    const inner = Math.min(EDGE_PX, (x1 - x0) / 4)
    if (px >= x0 - EDGE_PX && px <= x0 + inner) return 'left'
    if (px <= x1 + EDGE_PX && px >= x1 - inner) return 'right'
    if (px > x0 && px < x1) return 'move'
    return 'new'
  }

  function onPointerDown(ev: React.PointerEvent<HTMLCanvasElement>) {
    if (ev.button !== 0 || duration == null) return
    ev.preventDefault()
    const canvas = ev.currentTarget
    const rect = canvas.getBoundingClientRect()
    const startPx = ev.clientX - rect.left
    const startT = clamp(pxToT(startPx), 0, duration)
    const mode = hitTest(startPx)
    const base: Range = committed ?? [0, duration]
    let latest: Range | null = null
    let moved = false

    const onMove = (mv: PointerEvent) => {
      const px = mv.clientX - rect.left
      if (Math.abs(px - startPx) > 2) moved = true
      if (!moved) return
      const t = clamp(pxToT(px), 0, duration)
      let next: Range
      if (mode === 'new') {
        next = [Math.min(startT, t), Math.max(startT, t)]
      } else if (mode === 'left') {
        next = [Math.min(t, base[1]), Math.max(t, base[1])]
      } else if (mode === 'right') {
        next = [Math.min(t, base[0]), Math.max(t, base[0])]
      } else {
        const len = base[1] - base[0]
        const a = clamp(base[0] + (pxToT(px) - pxToT(startPx)), 0, Math.max(0, duration - len))
        next = [a, a + len]
      }
      latest = next
      setDraft(next)
    }
    const onUp = (up: PointerEvent) => {
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerup', onUp)
      canvas.removeEventListener('pointercancel', onUp)
      try { canvas.releasePointerCapture(up.pointerId) } catch { /* ignore */ }
      setDraft(null)
      if (latest && latest[1] > latest[0]) updateItem(item.id, { x_range: latest })
    }
    canvas.setPointerCapture(ev.pointerId)
    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerup', onUp)
    canvas.addEventListener('pointercancel', onUp)
  }

  function onHover(ev: React.PointerEvent<HTMLCanvasElement>) {
    if (ev.buttons !== 0) return
    const rect = ev.currentTarget.getBoundingClientRect()
    const mode = hitTest(ev.clientX - rect.left)
    setHoverCursor(mode === 'move' ? 'grab' : mode === 'new' ? 'crosshair' : 'ew-resize')
  }

  // ----- Numeric fields + stepping ---------------------------------------
  const cur: Range = shown ?? [0, dur]
  const length = cur[1] - cur[0]
  const ready = duration != null

  const commitRange = (a: number, b: number) => {
    if (!ready) return
    const lo = clamp(Math.min(a, b), 0, dur)
    const hi = clamp(Math.max(a, b), 0, dur)
    if (hi <= lo) return
    updateItem(item.id, { x_range: [lo, hi] })
    // Keep the piece in sight when the overview is zoomed elsewhere.
    if (view && (lo < view[0] || hi > view[1])) {
      const span = Math.max(view[1] - view[0], (hi - lo) * 1.5)
      const mid = (lo + hi) / 2
      const va = clamp(mid - span / 2, 0, Math.max(0, dur - span))
      setView(span >= dur ? null : [va, Math.min(dur, va + span)])
    }
  }
  /** Keeps the start where it is unless the piece would run past the
   *  end of the sweep, in which case it is pulled back to fit. */
  const setLength = (len: number) => {
    if (!(len > 0)) return
    const a = Math.min(cur[0], Math.max(0, dur - len))
    commitRange(a, a + len)
  }
  const step = (dir: -1 | 1) => {
    if (!committed) return
    const len = committed[1] - committed[0]
    const a = clamp(committed[0] + dir * len, 0, Math.max(0, dur - len))
    commitRange(a, a + len)
  }
  const zoomToPiece = () => {
    if (!committed || !ready) return
    const len = committed[1] - committed[0]
    const a = Math.max(0, committed[0] - len)
    const b = Math.min(dur, committed[1] + len)
    setView(b - a >= dur ? null : [a, b])
  }

  const fieldStyle: React.CSSProperties = { width: 64 }
  const labelStyle: React.CSSProperties = { color: 'var(--text-muted)' }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div
        ref={wrapRef}
        style={{
          position: 'relative',
          height: HEIGHT,
          background: 'var(--bg-primary)',
          border: '1px solid var(--border-control)',
          borderRadius: 'var(--radius-sm)',
          overflow: 'hidden',
        }}
      >
        <canvas
          ref={canvasRef}
          onPointerDown={onPointerDown}
          onPointerMove={onHover}
          onDoubleClick={() => updateItem(item.id, { x_range: null })}
          title="Drag to mark a piece · drag the piece to slide it · drag an edge to resize · wheel to zoom · double-click for the whole sweep"
          style={{
            display: 'block', width: '100%', height: HEIGHT,
            cursor: ready ? hoverCursor : 'default',
            touchAction: 'none',
          }}
        />
        {(!overview || error) && (
          <div style={{
            position: 'absolute', inset: 0, display: 'flex',
            alignItems: 'center', justifyContent: 'center',
            color: 'var(--text-muted)', fontSize: 'var(--font-size-xs)',
            pointerEvents: 'none', padding: 6, textAlign: 'center',
          }}>{error ?? 'Loading sweep…'}</div>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <button
          className="btn btn-sm" onClick={() => step(-1)} disabled={!committed}
          title="Move the piece back by its own length"
        >◀</button>
        <button
          className="btn btn-sm" onClick={() => step(1)} disabled={!committed}
          title="Move the piece forward by its own length"
        >▶</button>
        <span style={{ flex: 1 }} />
        <button
          className="btn btn-sm" onClick={zoomToPiece} disabled={!committed}
          title="Zoom the overview to the piece"
        >Zoom to piece</button>
        <button
          className="btn btn-sm" onClick={() => setView(null)} disabled={!view}
          title="Show the whole sweep in the overview"
        >Show all</button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={labelStyle}>Start</span>
        <NumInput
          className="num" style={fieldStyle} decimals={4} disabled={!ready}
          value={cur[0]} onChange={(v) => commitRange(v, v < cur[1] ? cur[1] : v + length)}
        />
        <span style={labelStyle}>End</span>
        <NumInput
          className="num" style={fieldStyle} decimals={4} disabled={!ready}
          value={cur[1]} onChange={(v) => commitRange(v > cur[0] ? cur[0] : v - length, v)}
        />
        <span style={labelStyle}>s</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={labelStyle}>Length</span>
        <NumInput
          className="num" style={fieldStyle} decimals={4} disabled={!ready} min={0}
          value={length}
          onChange={setLength}
        />
        <span style={labelStyle}>s</span>
        <span style={{ flex: 1 }} />
        <button
          className="btn btn-sm" onClick={() => updateItem(item.id, { x_range: null })}
          disabled={!committed}
          title="Show the whole sweep again"
        >Whole sweep</button>
      </div>

      <label title="Places the start of the piece at time zero, so pieces taken from different places line up. Turn it off to keep the recording's own time. X offset then moves the piece from there.">
        <input
          type="checkbox"
          checked={!!item.x_align_start}
          onChange={(e) => updateItem(item.id, { x_align_start: e.target.checked })}
        /> Start the piece at t = 0
      </label>

      <div style={{ color: 'var(--text-muted)', fontSize: 'var(--font-size-xs)' }}>
        {committed
          ? 'Drag the shaded piece to slide it, or an edge to resize it.'
          : 'Whole sweep shown. Drag on the trace to pick a piece.'}
        {item.sweeps.length > 1 && ` Overview shows sweep ${sweep + 1}; the piece applies to all ${item.sweeps.length}.`}
      </div>
    </div>
  )
}

function fmtTime(t: number): string {
  const a = Math.abs(t)
  const s = a >= 100 ? t.toFixed(1) : a >= 1 ? t.toFixed(2) : t.toFixed(3)
  return s.replace(/\.?0+$/, '') || '0'
}
