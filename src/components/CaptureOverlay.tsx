import { useEffect, useRef, useState } from 'react'
import { motion, useReducedMotion } from 'motion/react'
import { extractPalette, releaseSampleCanvas, samplePixels } from '../lib/colourEngine'
import type { EngineTuning, PaletteEntry } from '../lib/types'
import { useCamera } from '../hooks/useCamera'

const LIVE_SAMPLE_MS = 400
const SPRING = { type: 'spring' as const, visualDuration: 0.3, bounce: 0.2 }

type CaptureSource = HTMLVideoElement | HTMLImageElement

interface CachedPhotoPalette {
  palette: PaletteEntry[]
  maxSamples: number
  colorCount: number
}

function samePaletteHexes(a: PaletteEntry[], b: PaletteEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].hex !== b[i].hex) return false
  }
  return true
}

function PhotosIcon() {
  return (
    <svg
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="#FFFFFF"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="4" y="5" width="16" height="14" rx="3" />
      <circle cx="9.2" cy="10" r="1.6" />
      <path d="m4.5 16.5 4-4 3 3 3.5-3.5 4.5 4.5" />
    </svg>
  )
}

function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        d="M2 2l10 10M12 2 2 12"
        stroke="#FFFFFF"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  )
}

interface Props {
  mode: 'camera' | 'photo'
  /** Object URL (or data URL) of the chosen photo (photo mode only). */
  photoSrc?: string
  tuning: EngineTuning
  onClose: () => void
  onCaptured: (palette: PaletteEntry[]) => void
  /** Camera mode: switch this overlay to a picked photo. */
  onPickPhoto: (url: string) => void
}

export function CaptureOverlay({ mode, photoSrc, tuning, onClose, onCaptured, onPickPhoto }: Props) {
  const reduced = useReducedMotion()
  const fileRef = useRef<HTMLInputElement | null>(null)
  const { videoRef, status, error } = useCamera(mode === 'camera')
  const imgRef = useRef<HTMLImageElement | null>(null)
  const photoCacheRef = useRef<CachedPhotoPalette | null>(null)
  const [palette, setPalette] = useState<PaletteEntry[]>([])
  const [photoReady, setPhotoReady] = useState(false)
  const [photoError, setPhotoError] = useState<string | null>(null)

  const tuningRef = useRef(tuning)
  tuningRef.current = tuning

  // Free the offscreen sampling canvas backing store when the overlay closes.
  useEffect(() => () => releaseSampleCanvas(), [])

  // Live palette: sample the current camera frame every ~400ms while visible,
  // firing immediately on the first decoded frame and pausing when tab is hidden.
  useEffect(() => {
    if (mode !== 'camera' || status !== 'live') return

    let timerId: number | null = null

    const sampleNow = () => {
      if (document.hidden) return
      const video = videoRef.current
      if (!video || video.readyState < 2 || !video.videoWidth) return
      try {
        const t = tuningRef.current
        const next = extractPalette(samplePixels(video, t.maxSamples), t.colorCount)
        setPalette((prev) => (samePaletteHexes(prev, next) ? prev : next))
      } catch {
        // Frame not decodable yet — try again next tick.
      }
    }

    const startPolling = () => {
      if (timerId != null || document.hidden) return
      sampleNow()
      timerId = window.setInterval(sampleNow, LIVE_SAMPLE_MS)
    }

    const stopPolling = () => {
      if (timerId != null) {
        window.clearInterval(timerId)
        timerId = null
      }
    }

    const onVisibility = () => {
      if (document.hidden) stopPolling()
      else startPolling()
    }

    const video = videoRef.current
    video?.addEventListener('loadeddata', sampleNow)
    document.addEventListener('visibilitychange', onVisibility)
    startPolling()

    return () => {
      stopPolling()
      video?.removeEventListener('loadeddata', sampleNow)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [mode, status, videoRef])

  // Photo mode: compute and cache the palette once the image has decoded.
  const handlePhotoLoad = () => {
    const img = imgRef.current
    if (!img) return
    try {
      const t = tuningRef.current
      const extracted = extractPalette(samplePixels(img, t.maxSamples), t.colorCount)
      photoCacheRef.current = {
        palette: extracted,
        maxSamples: t.maxSamples,
        colorCount: t.colorCount,
      }
      setPalette(extracted)
      setPhotoError(null)
      setPhotoReady(true)
    } catch {
      photoCacheRef.current = null
      setPhotoError('Could not read colours from this image.')
      setPhotoReady(false)
    }
  }

  const handlePhotoError = () => {
    photoCacheRef.current = null
    setPhotoError('Could not load this image. Try another photo.')
    setPhotoReady(false)
  }

  // Escape closes (camera cleanup happens via useCamera unmount).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const handleConfirm = () => {
    const t = tuningRef.current
    if (mode === 'photo') {
      const cached = photoCacheRef.current
      if (
        cached &&
        cached.maxSamples === t.maxSamples &&
        cached.colorCount === t.colorCount
      ) {
        onCaptured(cached.palette)
        return
      }
    }
    const source: CaptureSource | null =
      mode === 'camera' ? videoRef.current : imgRef.current
    if (!source) return
    if (source instanceof HTMLVideoElement) {
      if (!source.videoWidth) return
      source.pause() // freeze the frame while we compute
    }
    try {
      const captured = extractPalette(samplePixels(source, t.maxSamples), t.colorCount)
      onCaptured(captured)
    } catch {
      onClose()
    }
  }

  const ready = mode === 'camera' ? status === 'live' && !error : photoReady

  // Unique keys for the animated strip even if the engine repeats a hex.
  const seen = new Map<string, number>()
  const keyed = palette.map((entry) => {
    const n = seen.get(entry.hex) ?? 0
    seen.set(entry.hex, n + 1)
    return { entry, key: n === 0 ? entry.hex : `${entry.hex}-${n}` }
  })

  return (
    <motion.div
      className="capture-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'camera' ? 'Capture colours with the camera' : 'Capture colours from a photo'}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduced ? 0.01 : 0.2, ease: 'easeOut' }}
    >
      <motion.div
        className="capture-sheet"
        initial={reduced ? false : { y: 24, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        exit={reduced ? { opacity: 0 } : { y: 24, opacity: 0 }}
        transition={reduced ? { duration: 0.01 } : SPRING}
      >
        <div className="capture-top">
          <span className="capture-title">
            {mode === 'camera' ? 'Camera' : 'Photo'}
          </span>
          <button
            type="button"
            className="capture-close"
            aria-label="Close"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>
        <div className="viewfinder">
          {mode === 'camera' ? (
            error ? (
              <p className="capture-error">{error}</p>
            ) : (
              <video ref={videoRef} playsInline muted autoPlay />
            )
          ) : photoError ? (
            <p className="capture-error">{photoError}</p>
          ) : (
            <img
              ref={imgRef}
              src={photoSrc}
              alt="Chosen photo"
              decoding="async"
              onLoad={handlePhotoLoad}
              onError={handlePhotoError}
            />
          )}
        </div>
        <div className="palette-strip" aria-label="Detected palette">
          {keyed.map(({ entry, key }, i) => (
            <motion.span
              key={key}
              className="palette-swatch"
              style={{ backgroundColor: entry.hex }}
              title={entry.hex}
              layout={!reduced}
              initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={
                reduced ? { duration: 0.01 } : { ...SPRING, delay: i * 0.02 }
              }
            />
          ))}
        </div>
        <div className="capture-actions">
          <button
            type="button"
            className="capture-shutter"
            disabled={!ready}
            onClick={handleConfirm}
          >
            {mode === 'camera' ? 'Capture' : 'Use photo'}
          </button>
          {mode === 'camera' && (
            <>
              <button
                type="button"
                className="icon-btn-44"
                aria-label="Pick a photo from the library instead"
                onClick={() => fileRef.current?.click()}
              >
                <PhotosIcon />
              </button>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (!file) return
                  onPickPhoto(URL.createObjectURL(file))
                }}
              />
            </>
          )}
        </div>
      </motion.div>
    </motion.div>
  )
}
