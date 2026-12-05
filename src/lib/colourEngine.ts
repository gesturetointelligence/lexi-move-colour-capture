// Colour Capture engine — pure, deterministic, zero-dependency.
//
// Pipeline: samplePixels (DOM source → RGBA bytes) → extractPalette (MMCQ
// median-cut quantisation, à la color-thief) → generateCombos (card/text pair
// generation + algorithmic scoring). Everything below extractPalette is
// DOM-free and unit-testable in plain Node.

import { defaultTuning } from './types'
import type { RGB, PaletteEntry, Combo, EngineTuning } from './types'

// ---------------------------------------------------------------------------
// Colour helpers
// ---------------------------------------------------------------------------

const clamp255 = (n: number): number => Math.min(255, Math.max(0, Math.round(n)))

// Precomputed sRGB channel linearisation tables for integer 0–255 channels
// (avoids repeated Math.pow calls in WCAG luminance & OKLab hot paths).
const WCAG_LIN_LUT = new Float64Array(256)
const OKLAB_LIN_LUT = new Float64Array(256)
for (let i = 0; i < 256; i++) {
  const s = i / 255
  WCAG_LIN_LUT[i] = s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  OKLAB_LIN_LUT[i] = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

const wcagLin = (c: number): number => {
  const i = c | 0
  if (i === c && i >= 0 && i <= 255) return WCAG_LIN_LUT[i]
  const s = c / 255
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
}

const oklabLin = (c: number): number => {
  const i = c | 0
  if (i === c && i >= 0 && i <= 255) return OKLAB_LIN_LUT[i]
  const n = c / 255
  return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4
}

/** Parses `#RRGGBB` (or shorthand `#RGB`, leading `#` optional) into an RGB tuple. */
export function hexToRgb(hex: string): RGB {
  let h = hex.trim().replace(/^#/, '')
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2]
  const n = parseInt(h, 16)
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
}

/** Formats an RGB tuple as a lowercase `#rrggbb` string. Channels are clamped to 0–255. */
export function rgbToHex(rgb: RGB): string {
  const r = clamp255(rgb[0])
  const g = clamp255(rgb[1])
  const b = clamp255(rgb[2])
  return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)
}

/**
 * WCAG 2.x relative luminance of an sRGB colour (0 = black, 1 = white).
 * Uses the spec's exact linearisation: threshold 0.03928, exponent 2.4.
 */
export function relativeLuminance(rgb: RGB): number {
  return 0.2126 * wcagLin(rgb[0]) + 0.7152 * wcagLin(rgb[1]) + 0.0722 * wcagLin(rgb[2])
}

/** WCAG 2.x contrast ratio between two RGB tuples, in [1, 21]. Order-independent. */
export function contrastRatio(a: RGB, b: RGB): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  return la >= lb ? (la + 0.05) / (lb + 0.05) : (lb + 0.05) / (la + 0.05)
}

/**
 * Linearly mixes `hex` toward `targetHex` by fraction `t` (0 = unchanged,
 * 1 = target) per RGB channel. Returns `#rrggbb`.
 */
export function mixToward(hex: string, targetHex: string, t: number): string {
  const from = hexToRgb(hex)
  const to = hexToRgb(targetHex)
  return rgbToHex([
    from[0] + (to[0] - from[0]) * t,
    from[1] + (to[1] - from[1]) * t,
    from[2] + (to[2] - from[2]) * t,
  ])
}

// Derived "inks": near-black / near-white carrying a whisper of the card hue
// (matches Lexi's curated presets, which never use pure #000/#FFF).
const DARK_INK_T = 0.92 // 8% of the card hue survives → L* ≈ 8 for mid cards
const LIGHT_INK_T = 0.94 // → L* ≈ 96

const darkInk = (cardHex: string): string => mixToward(cardHex, '#000000', DARK_INK_T)
const lightInk = (cardHex: string): string => mixToward(cardHex, '#ffffff', LIGHT_INK_T)

/**
 * The better of the two derived inks (hue-tinted near-black / near-white) for
 * an arbitrary card colour — whichever contrasts more against the card.
 * Used by the UI for preset chips' "Aa" label.
 */
export function bestInk(cardHex: string): string {
  const card = hexToRgb(cardHex)
  const dark = darkInk(cardHex)
  const light = lightInk(cardHex)
  return contrastRatio(card, hexToRgb(dark)) >= contrastRatio(card, hexToRgb(light))
    ? dark
    : light
}

/** HSL from RGB: hue in degrees [0, 360), saturation and lightness in [0, 1]. */
function rgbToHsl([r, g, b]: RGB): [number, number, number] {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  const d = max - min
  if (d === 0) return [0, 0, l]
  const s = d / (1 - Math.abs(2 * l - 1))
  let h: number
  if (max === rn) h = ((gn - bn) / d) % 6
  else if (max === gn) h = (bn - rn) / d + 2
  else h = (rn - gn) / d + 4
  h *= 60
  if (h < 0) h += 360
  return [h, s, l]
}

/** Circular hue distance in degrees, in [0, 180]. */
const hueDistance = (h1: number, h2: number): number => {
  const d = Math.abs(h1 - h2) % 360
  return d > 180 ? 360 - d : d
}

/** sRGB → OKLab (Björn Ottosson's reference constants). */
function rgbToOklab([r, g, b]: RGB): [number, number, number] {
  const lr = oklabLin(r)
  const lg = oklabLin(g)
  const lb = oklabLin(b)
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

// ---------------------------------------------------------------------------
// samplePixels — DOM source → packed RGBA bytes
// ---------------------------------------------------------------------------

type SampleSurface = {
  canvas: OffscreenCanvas | HTMLCanvasElement
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D
}

let cachedSurface: SampleSurface | null = null

function getSampleSurface(tw: number, th: number): SampleSurface | null {
  if (cachedSurface) {
    const { canvas } = cachedSurface
    if (canvas.width !== tw || canvas.height !== th) {
      canvas.width = tw
      canvas.height = th
    }
    return cachedSurface
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(tw, th)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    cachedSurface = { canvas, ctx }
    return cachedSurface
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas')
    canvas.width = tw
    canvas.height = th
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    cachedSurface = { canvas, ctx }
    return cachedSurface
  }
  return null
}

/** Releases the reusable offscreen sampling canvas backing store when idle. */
export function releaseSampleCanvas(): void {
  if (!cachedSurface) return
  cachedSurface.canvas.width = 0
  cachedSurface.canvas.height = 0
  cachedSurface = null
}

const EMPTY_PIXELS = new Uint8ClampedArray(0)

/**
 * Draws `source` onto an offscreen canvas downscaled so total pixels ≈
 * `maxSamples`, and returns the packed RGBA data. Pixels with alpha < 125 are
 * skipped; near-white pixels (r, g, b all > 250) are skipped only for
 * HTMLImageElement sources (photo-library white borders — same trade-off as
 * color-thief). Returns an empty array for 0-dimension sources or when no 2D
 * context is available; never throws for those cases.
 */
export function samplePixels(
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement | ImageBitmap,
  maxSamples = 10000,
): Uint8ClampedArray {
  const isVideo = typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement
  const isImage = typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement

  const width = isVideo
    ? (source as HTMLVideoElement).videoWidth
    : isImage
      ? (source as HTMLImageElement).naturalWidth
      : (source as HTMLCanvasElement | ImageBitmap).width
  const height = isVideo
    ? (source as HTMLVideoElement).videoHeight
    : isImage
      ? (source as HTMLImageElement).naturalHeight
      : (source as HTMLCanvasElement | ImageBitmap).height

  if (!width || !height || maxSamples <= 0) return EMPTY_PIXELS

  const scale = Math.min(1, Math.sqrt(maxSamples / (width * height)))
  const tw = Math.max(1, Math.round(width * scale))
  const th = Math.max(1, Math.round(height * scale))

  const surface = getSampleSurface(tw, th)
  if (!surface) return EMPTY_PIXELS
  const { ctx } = surface

  let data: Uint8ClampedArray
  try {
    // Clear reused canvas before drawing so transparent image pixels never blend with prior frames.
    if (!isVideo) ctx.clearRect(0, 0, tw, th)
    ctx.drawImage(source as CanvasImageSource, 0, 0, tw, th)
    data = ctx.getImageData(0, 0, tw, th).data
  } catch {
    return EMPTY_PIXELS // e.g. video with no frame yet, tainted canvas
  }

  // Compact in-place into the freshly allocated ImageData buffer (zero extra copies
  // for opaque camera frames where every pixel passes).
  const len = data.length
  let n = 0
  if (isImage) {
    for (let i = 0; i + 3 < len; i += 4) {
      const r = data[i]
      const g = data[i + 1]
      const b = data[i + 2]
      const a = data[i + 3]
      if (a < 125 || (r > 250 && g > 250 && b > 250)) continue
      if (n !== i) {
        data[n] = r
        data[n + 1] = g
        data[n + 2] = b
        data[n + 3] = a
      }
      n += 4
    }
  } else {
    for (let i = 0; i + 3 < len; i += 4) {
      if (data[i + 3] < 125) continue
      if (n !== i) {
        data[n] = data[i]
        data[n + 1] = data[i + 1]
        data[n + 2] = data[i + 2]
        data[n + 3] = data[i + 3]
      }
      n += 4
    }
  }
  return n === len ? data : data.subarray(0, n)
}

// ---------------------------------------------------------------------------
// extractPalette — MMCQ median-cut quantisation (color-thief style)
// ---------------------------------------------------------------------------

const SIGBITS = 5
const RSHIFT = 8 - SIGBITS
const MULT = 1 << RSHIFT
const MAX_BIN = (1 << SIGBITS) - 1
const HISTO_SIZE = 1 << (SIGBITS * 3)
const FRACT_BY_POPULATION = 0.75 // MMCQ's two-phase split ratio
const MAX_ITERATIONS = 1000

// Reusable scratch buffers (extractPalette is synchronous and never escapes them).
const HISTO_BUF = new Uint32Array(HISTO_SIZE)
const BINS_BUF = new Uint16Array(HISTO_SIZE)
const PARTIAL_BUF = new Uint32Array(1 << SIGBITS)

/**
 * A 3D box in 5-bit-per-channel colour space (MMCQ's vbox), backed by a
 * contiguous slice `[start, end)` of `BINS_BUF` holding only non-zero cells.
 */
class VBox {
  public r1: number
  public r2: number
  public g1: number
  public g2: number
  public b1: number
  public b2: number
  public start: number
  public end: number
  public count: number

  constructor(
    r1: number,
    r2: number,
    g1: number,
    g2: number,
    b1: number,
    b2: number,
    start: number,
    end: number,
    count: number,
  ) {
    this.r1 = r1
    this.r2 = r2
    this.g1 = g1
    this.g2 = g2
    this.b1 = b1
    this.b2 = b2
    this.start = start
    this.end = end
    this.count = count
  }

  get volume(): number {
    return (this.r2 - this.r1 + 1) * (this.g2 - this.g1 + 1) * (this.b2 - this.b1 + 1)
  }

  /** Histogram-weighted average colour of the box, in 8-bit RGB. */
  avg(histo: Uint32Array, bins: Uint16Array): RGB {
    let total = 0
    let rSum = 0
    let gSum = 0
    let bSum = 0
    for (let k = this.start; k < this.end; k++) {
      const idx = bins[k]
      const h = histo[idx]
      total += h
      rSum += h * (((idx >> 10) & 31) * MULT + 4)
      gSum += h * (((idx >> 5) & 31) * MULT + 4)
      bSum += h * ((idx & 31) * MULT + 4)
    }
    if (total === 0) {
      return [
        clamp255((MULT * (this.r1 + this.r2 + 1)) / 2),
        clamp255((MULT * (this.g1 + this.g2 + 1)) / 2),
        clamp255((MULT * (this.b1 + this.b2 + 1)) / 2),
      ]
    }
    return [clamp255(rSum / total), clamp255(gSum / total), clamp255(bSum / total)]
  }
}

/**
 * Splits a vbox at the population median of its longest axis (MMCQ's doCut,
 * including the left/right cut-point adjustment), partitioning its non-zero
 * bin slice in-place and computing tight bounds & counts in a single pass.
 */
function medianCutApply(histo: Uint32Array, bins: Uint16Array, vbox: VBox): VBox[] {
  const total = vbox.count
  if (total === 0) return []

  const rw = vbox.r2 - vbox.r1 + 1
  const gw = vbox.g2 - vbox.g1 + 1
  const bw = vbox.b2 - vbox.b1 + 1
  const maxw = rw >= gw ? (rw >= bw ? rw : bw) : gw >= bw ? gw : bw
  if (maxw === 1) return [vbox] // single cell — cannot split

  const axis = rw === maxw ? 0 : gw === maxw ? 1 : 2
  const shift = axis === 0 ? 10 : axis === 1 ? 5 : 0
  const a1 = axis === 0 ? vbox.r1 : axis === 1 ? vbox.g1 : vbox.b1
  const a2 = axis === 0 ? vbox.r2 : axis === 1 ? vbox.g2 : vbox.b2

  // Population summed per coordinate along the chosen axis, then prefix-summed.
  const partial = PARTIAL_BUF
  for (let i = a1; i <= a2; i++) partial[i] = 0
  for (let k = vbox.start; k < vbox.end; k++) {
    const idx = bins[k]
    partial[(idx >> shift) & 31] += histo[idx]
  }
  let running = 0
  for (let i = a1; i <= a2; i++) {
    running += partial[i]
    partial[i] = running
  }

  const half = total / 2
  for (let i = a1; i <= a2; i++) {
    if (partial[i] <= half) continue
    const left = i - a1
    const right = a2 - i
    let d =
      left <= right
        ? Math.min(a2 - 1, Math.floor(i + right / 2))
        : Math.max(a1, Math.floor(i - 1 - left / 2))
    while (d < a2 && partial[d] === 0) d++
    while (d > a1 && total - partial[d] === 0 && partial[d - 1] > 0) d--

    // Partition bins[start..end) in-place around coord <= d while tightening both children.
    let lo = vbox.start
    let hi = vbox.end - 1
    let r1a = MAX_BIN, g1a = MAX_BIN, b1a = MAX_BIN
    let r2a = 0, g2a = 0, b2a = 0
    let count1 = 0
    let r1b = MAX_BIN, g1b = MAX_BIN, b1b = MAX_BIN
    let r2b = 0, g2b = 0, b2b = 0
    let count2 = 0

    while (lo <= hi) {
      const idx = bins[lo]
      if (((idx >> shift) & 31) <= d) {
        const r = (idx >> 10) & 31
        const g = (idx >> 5) & 31
        const b = idx & 31
        if (r < r1a) r1a = r
        if (r > r2a) r2a = r
        if (g < g1a) g1a = g
        if (g > g2a) g2a = g
        if (b < b1a) b1a = b
        if (b > b2a) b2a = b
        count1 += histo[idx]
        lo++
      } else {
        const r = (idx >> 10) & 31
        const g = (idx >> 5) & 31
        const b = idx & 31
        if (r < r1b) r1b = r
        if (r > r2b) r2b = r
        if (g < g1b) g1b = g
        if (g > g2b) g2b = g
        if (b < b1b) b1b = b
        if (b > b2b) b2b = b
        count2 += histo[idx]
        bins[lo] = bins[hi]
        bins[hi] = idx
        hi--
      }
    }

    const res: VBox[] = []
    if (count1 > 0) res.push(new VBox(r1a, r2a, g1a, g2a, b1a, b2a, vbox.start, lo, count1))
    if (count2 > 0) res.push(new VBox(r1b, r2b, g1b, g2b, b1b, b2b, lo, vbox.end, count2))
    return res
  }
  return [vbox]
}

/**
 * Quantises packed RGBA pixel data into a palette of at most `colorCount`
 * dominant colours using median-cut (MMCQ, color-thief style): a 5-bit-per-
 * channel histogram, then recursive median cuts — the first 75% of splits
 * ranked by population, the remainder by population × volume. Pixels with
 * alpha < 125 are ignored. Result is sorted by population, descending.
 * Returns [] for empty input.
 */
export function extractPalette(pixels: Uint8ClampedArray, colorCount = 12): PaletteEntry[] {
  const len = pixels.length
  if (len < 4 || colorCount < 1) return []

  const histo = HISTO_BUF
  const bins = BINS_BUF
  let binCount = 0

  for (let i = 0; i + 3 < len; i += 4) {
    if (pixels[i + 3] < 125) continue
    const idx = ((pixels[i] >> RSHIFT) << 10) | ((pixels[i + 1] >> RSHIFT) << 5) | (pixels[i + 2] >> RSHIFT)
    if (histo[idx] === 0) bins[binCount++] = idx
    histo[idx]++
  }
  if (binCount === 0) return []

  try {
    let r1 = MAX_BIN
    let g1 = MAX_BIN
    let b1 = MAX_BIN
    let r2 = 0
    let g2 = 0
    let b2 = 0
    let totalCount = 0
    for (let k = 0; k < binCount; k++) {
      const idx = bins[k]
      totalCount += histo[idx]
      const r = (idx >> 10) & 31
      const g = (idx >> 5) & 31
      const b = idx & 31
      if (r < r1) r1 = r
      if (r > r2) r2 = r
      if (g < g1) g1 = g
      if (g > g2) g2 = g
      if (b < b1) b1 = b
      if (b > b2) b2 = b
    }

    const queue: VBox[] = [new VBox(r1, r2, g1, g2, b1, b2, 0, binCount, totalCount)]
    const done: VBox[] = []

    const byCount = (a: VBox, b: VBox) => a.count - b.count
    const byCountTimesVolume = (a: VBox, b: VBox) => a.count * a.volume - b.count * b.volume

    const iterate = (cmp: (a: VBox, b: VBox) => number, target: number): void => {
      let iters = 0
      while (queue.length > 0 && queue.length + done.length < target && iters++ < MAX_ITERATIONS) {
        queue.sort(cmp)
        const vbox = queue.pop()!
        const split = medianCutApply(histo, bins, vbox)
        if (split.length < 2) {
          if (split.length === 1) done.push(split[0])
          continue
        }
        queue.push(split[0], split[1])
      }
    }

    iterate(byCount, Math.ceil(FRACT_BY_POPULATION * colorCount))
    iterate(byCountTimesVolume, colorCount)

    const out: PaletteEntry[] = []
    const boxes = queue.length && done.length ? [...queue, ...done] : queue.length ? queue : done
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i]
      if (box.count <= 0) continue
      const rgb = box.avg(histo, bins)
      out.push({ rgb, hex: rgbToHex(rgb), population: box.count })
    }
    return out.sort((a, b) => b.population - a.population || a.hex.localeCompare(b.hex))
  } finally {
    // Clear only the bins touched during this run so HISTO_BUF stays zeroed for the next call.
    for (let k = 0; k < binCount; k++) histo[bins[k]] = 0
  }
}

// ---------------------------------------------------------------------------
// generateCombos — candidate pairs, scoring, diversity, guaranteed count
// ---------------------------------------------------------------------------

interface ColourInfo {
  hex: string
  lum: number
  h: number
  s: number
  chroma: number
  okL: number
  okA: number
  okB: number
}

interface Candidate extends Combo {
  cardInfo: ColourInfo
  textInfo: ColourInfo
  contrast: number
  minDist: number
}

const pairKey = (card: string, text: string): string => `${card}|${text}`

const oklabDist = (a: ColourInfo, b: ColourInfo): number => {
  const dl = a.okL - b.okL
  const da = a.okA - b.okA
  const db = a.okB - b.okB
  return 400 * Math.sqrt(dl * dl + da * da + db * db)
}

/** Contrast score: peaks at idealContrast, mild penalty toward both extremes. */
const contrastScore = (contrast: number, ideal: number): number => {
  // Asymmetric bell around the ideal: falling short of it costs legibility,
  // so it drops ~2.5× faster than overshooting (which is merely bland).
  const d = (contrast - ideal) / ideal
  const shaped = d < 0 ? d * 2.5 : d
  return 1 / (1 + shaped * shaped)
}

function scorePair(
  cardInfo: ColourInfo,
  textInfo: ColourInfo,
  contrast: number,
  cardPopulation: number,
  totalPopulation: number,
  bothPalette: boolean,
  tuning: EngineTuning,
): number {
  let score = contrastScore(contrast, tuning.idealContrast)
  score += tuning.popWeight * Math.sqrt(totalPopulation > 0 ? cardPopulation / totalPopulation : 0)
  score += tuning.chromaWeight * cardInfo.chroma
  if (bothPalette && cardInfo.s >= 0.15 && textInfo.s >= 0.15) {
    const d = hueDistance(cardInfo.h, textInfo.h)
    if (d < 40 || d >= 150) score += tuning.harmonyWeight // analogous / complementary
  }
  return score
}

/** Deterministic best-first ordering: score desc, then hex strings as tiebreak. */
const byScoreDesc = (a: Candidate, b: Candidate): number =>
  b.score - a.score || a.card.localeCompare(b.card) || a.text.localeCompare(b.text)

/**
 * Generates exactly `count` scored card/text colour combos from a palette,
 * sorted best-first.
 *
 * Candidates are every ordered palette pair plus, per palette colour, two
 * derived hue-tinted inks (near-black and near-white). Scoring combines a
 * WCAG contrast gate/curve, card-population dominance, chroma reward, and
 * hue harmony — all weights come from `tuning`. A greedy max-min diversity
 * pass keeps the selection visually distinct: each pick maximises score plus
 * `tuning.diversityDistance`-weighted perceptual (OKLab) distance to the
 * combos already picked, and no card colour repeats while avoidable.
 *
 * The count is guaranteed: selection never rejects candidates outright, and
 * monochrome input is padded with derived-ink pairs
 * (lowering the contrast gate for padding only if even those cannot clear
 * it). Returns [] only for an empty palette.
 */
export function generateCombos(
  palette: PaletteEntry[],
  count = 8,
  tuning: EngineTuning = defaultTuning,
): Combo[] {
  if (palette.length === 0 || count < 1) return []

  let totalPopulation = 0
  for (let i = 0; i < palette.length; i++) totalPopulation += palette[i].population

  // Cache derived colour metrics (luminance, HSL/chroma, OKLab) once per unique hex.
  const infoCache = new Map<string, ColourInfo>()
  const getInfo = (hex: string): ColourInfo => {
    let info = infoCache.get(hex)
    if (info) return info
    const rgb = hexToRgb(hex)
    const lum = relativeLuminance(rgb)
    const [h, s, l] = rgbToHsl(rgb)
    const rawChroma = (1 - Math.abs(2 * l - 1)) * s
    const mud = rawChroma < 0.08 && l > 0.2 && l < 0.8 ? 0.15 : 0
    const [okL, okA, okB] = rgbToOklab(rgb)
    info = { hex, lum, h, s, chroma: rawChroma - mud, okL, okA, okB }
    infoCache.set(hex, info)
    return info
  }

  const makeCandidate = (
    cardHex: string,
    textHex: string,
    cardPopulation: number,
    bothPalette: boolean,
  ): Candidate => {
    const cardInfo = getInfo(cardHex)
    const textInfo = getInfo(textHex)
    const contrast =
      cardInfo.lum >= textInfo.lum
        ? (cardInfo.lum + 0.05) / (textInfo.lum + 0.05)
        : (textInfo.lum + 0.05) / (cardInfo.lum + 0.05)
    return {
      card: cardHex,
      text: textHex,
      score: scorePair(
        cardInfo,
        textInfo,
        contrast,
        cardPopulation,
        totalPopulation,
        bothPalette,
        tuning,
      ),
      cardInfo,
      textInfo,
      contrast,
      minDist: Infinity,
    }
  }

  // --- Candidate pool: ordered palette pairs + derived inks per colour. ---
  const seen = new Set<string>()
  const candidates: Candidate[] = []
  const addCandidate = (
    cardHex: string,
    textHex: string,
    cardPopulation: number,
    bothPalette: boolean,
  ): void => {
    if (cardHex === textHex) return
    const key = pairKey(cardHex, textHex)
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(makeCandidate(cardHex, textHex, cardPopulation, bothPalette))
  }

  for (let i = 0; i < palette.length; i++) {
    const a = palette[i]
    for (let j = 0; j < palette.length; j++) {
      if (i === j) continue
      addCandidate(a.hex, palette[j].hex, a.population, true)
    }
    addCandidate(a.hex, darkInk(a.hex), a.population, false)
    addCandidate(a.hex, lightInk(a.hex), a.population, false)
  }

  // Legibility criterion, independent of the user's aesthetic contrast gate:
  // WCAG contrast underestimates chromatic legibility, so a pair passes when
  // EITHER its luminance contrast or its perceptual colour difference is
  // sufficient. Applied here so the diversity selection never has to pick an
  // unreadable pair (which the harmony bonus would otherwise happily score up
  // on same-hue tone-on-tone pairs).
  const LEGIBLE_CONTRAST = 1.8
  const LEGIBLE_DELTA = 100
  const pool = candidates
    .filter(
      (c) =>
        c.contrast >= tuning.minContrast &&
        (c.contrast >= LEGIBLE_CONTRAST || oklabDist(c.cardInfo, c.textInfo) >= LEGIBLE_DELTA),
    )
    .sort(byScoreDesc)

  // --- Greedy max-min diversity selection (farthest-point style). ---
  // Two combos read alike when the WHOLE pairing does: perceptual (OKLab)
  // distance over card + text combined. Each pick maximises
  // score + λ·(min distance to the picks so far), where λ comes from the
  // diversityDistance dial (0 = pure score order). Unlike a hard threshold
  // this never collapses — it trades score for spread continuously. The card
  // dominates the visual, so a card hex is never reused while candidates with
  // unused cards remain.
  //
  // Distances beyond the cap stop paying: diversity means "distinct enough",
  // not "maximally distant" — past this, score decides again.
  const DIST_CAP = 220
  // Repeating a text colour flattens the set even when the cards differ —
  // each prior use of the same text costs a fixed score penalty.
  const TEXT_REUSE_PENALTY = 1.2
  const lambda = tuning.diversityDistance / 100
  const selected: Candidate[] = []
  const usedCards = new Set<string>()
  const textUse = new Map<string, number>()

  while (selected.length < count && pool.length > 0) {
    let useFreshOnly = false
    if (usedCards.size > 0) {
      for (let i = 0; i < pool.length; i++) {
        if (!usedCards.has(pool[i].card)) {
          useFreshOnly = true
          break
        }
      }
    }

    const hasSelected = selected.length > 0
    let bestIdx = 0
    let bestVal = -Infinity
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i]
      if (useFreshOnly && usedCards.has(c.card)) continue
      const minDist = hasSelected ? c.minDist : 0
      const capped = minDist < DIST_CAP ? minDist : DIST_CAP
      const val =
        c.score +
        (lambda * capped) / 100 -
        TEXT_REUSE_PENALTY * (textUse.get(c.text) ?? 0)
      if (val > bestVal) {
        bestVal = val
        bestIdx = i
      }
    }

    const best = pool.splice(bestIdx, 1)[0]
    selected.push(best)
    usedCards.add(best.card)
    textUse.set(best.text, (textUse.get(best.text) ?? 0) + 1)

    // Maintain incremental min distance to `selected` so each round is O(|pool|).
    if (selected.length < count) {
      const bc = best.cardInfo
      const bt = best.textInfo
      for (let i = 0; i < pool.length; i++) {
        const c = pool[i]
        const d = oklabDist(bc, c.cardInfo) + 0.4 * oklabDist(bt, c.textInfo)
        if (d < c.minDist) c.minDist = d
      }
    }
  }

  // --- Padding: derived-ink pairs guarantee the count on monochrome input. ---
  if (selected.length < count) {
    const selectedKeys = new Set(selected.map((c) => pairKey(c.card, c.text)))
    const mixes = [DARK_INK_T, 1, 0.85, 0.78, 0.7, 0.6, 0.5]
    // Progressively lower the gate for padding only; ratio 1 always passes.
    for (const gate of [tuning.minContrast, tuning.minContrast * 0.75, tuning.minContrast * 0.5, 1]) {
      for (const entry of palette) {
        for (const t of mixes) {
          const dark = mixToward(entry.hex, '#000000', t)
          const light = mixToward(entry.hex, '#ffffff', t)
          const pairs: Array<[string, string]> = [
            [entry.hex, dark],
            [entry.hex, light],
            [dark, light],
            [light, dark],
            [dark, entry.hex],
            [light, entry.hex],
          ]
          for (const [card, text] of pairs) {
            if (selected.length >= count) break
            if (card === text || selectedKeys.has(pairKey(card, text))) continue
            const c = makeCandidate(card, text, card === entry.hex ? entry.population : 0, false)
            if (c.contrast < gate) continue
            selectedKeys.add(pairKey(card, text))
            selected.push(c)
          }
        }
      }
      if (selected.length >= count) break
    }
    // Absolute last resort (pathological counts): synthesised grey-ramp pairs.
    for (let k = 0; selected.length < count && k < count * 4; k++) {
      const card = mixToward('#000000', '#ffffff', (k + 1) / (count * 4 + 1))
      const text = k % 2 === 0 ? '#ffffff' : '#000000'
      if (selectedKeys.has(pairKey(card, text))) continue
      selectedKeys.add(pairKey(card, text))
      selected.push(makeCandidate(card, text, 0, false))
    }
  }

  return selected
    .sort(byScoreDesc)
    .slice(0, count)
    .map(({ card, text, score }) => ({ card, text, score }))
}
