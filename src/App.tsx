import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence } from 'motion/react'

import { generateCombos } from './lib/colourEngine'
import { defaultTuning } from './lib/types'
import type { Combo, EngineTuning, PaletteEntry, Preset } from './lib/types'
import { CURATED_PRESETS, addCapturedPreset } from './lib/presets'
import { useLocalStorage } from './hooks/useLocalStorage'

import { PreviewCard } from './components/PreviewCard'
import { PresetsRow } from './components/PresetsRow'
import { Controls } from './components/Controls'
import { CaptureOverlay } from './components/CaptureOverlay'

const EngineDial = lazy(() => import('./components/EngineDial'))

// ---- Persisted state (versioned) ----

interface PersistedState {
  version: 2
  card: string
  text: string
  capturedPresets: Preset[]
}

const STORAGE_KEY = 'colour-capture-state'

// Signal default: signal card, near-black ink.
const DEFAULT_CARD = '#D0E62C'
const DEFAULT_TEXT = '#151715'

const DEFAULT_PERSISTED: PersistedState = {
  version: 2,
  card: DEFAULT_CARD,
  text: DEFAULT_TEXT,
  capturedPresets: [],
}

const HEX = /^#[0-9a-fA-F]{6}$/

function cleanPresets(raw: unknown): Preset[] {
  return Array.isArray(raw)
    ? raw.filter(
        (p): p is Preset =>
          typeof p === 'object' &&
          p !== null &&
          typeof (p as Preset).id === 'string' &&
          HEX.test(String((p as Preset).card)) &&
          HEX.test(String((p as Preset).text)),
      )
    : []
}

function validatePersisted(raw: unknown): PersistedState | null {
  if (typeof raw !== 'object' || raw === null) return null
  const obj = raw as Record<string, unknown>

  // v2 — current shape.
  if (obj.version === 2) {
    return {
      version: 2,
      card: HEX.test(String(obj.card)) ? (obj.card as string) : DEFAULT_CARD,
      text: HEX.test(String(obj.text)) ? (obj.text as string) : DEFAULT_TEXT,
      capturedPresets: cleanPresets(obj.capturedPresets),
    }
  }

  // v1 — migrate: lift theme.cardColor/textColor, drop font fields.
  if (obj.version === 1) {
    const t = (obj.theme ?? {}) as Record<string, unknown>
    return {
      version: 2,
      card: HEX.test(String(t.cardColor)) ? (t.cardColor as string) : DEFAULT_CARD,
      text: HEX.test(String(t.textColor)) ? (t.textColor as string) : DEFAULT_TEXT,
      capturedPresets: cleanPresets(obj.capturedPresets),
    }
  }

  return null
}

type OverlayState = { mode: 'camera' } | { mode: 'photo'; src: string } | null

export default function App() {
  const [persisted, setPersisted] = useLocalStorage<PersistedState>(
    STORAGE_KEY,
    DEFAULT_PERSISTED,
    validatePersisted,
  )
  const { card, text, capturedPresets } = persisted

  const setColours = useCallback(
    (patch: { card?: string; text?: string }) => {
      setPersisted((p) => ({ ...p, ...patch }))
    },
    [setPersisted],
  )

  // Explore state (in-memory; the chosen colours are what persist).
  const [combos, setCombos] = useState<Combo[] | null>(null)
  const [comboIndex, setComboIndex] = useState(0)
  const [captureCount, setCaptureCount] = useState(0)
  const [newestPresetId, setNewestPresetId] = useState<string | null>(null)
  const [overlay, setOverlay] = useState<OverlayState>(null)

  // Track the active photo Object URL so it can be revoked cleanly after the
  // overlay finishes exiting (or on replacement / unmount).
  const activePhotoUrlRef = useRef<string | null>(null)
  const overlayRef = useRef<OverlayState>(overlay)
  overlayRef.current = overlay

  const revokePhotoUrl = useCallback((url: string | null) => {
    if (url && url.startsWith('blob:')) URL.revokeObjectURL(url)
  }, [])

  useEffect(
    () => () => {
      revokePhotoUrl(activePhotoUrlRef.current)
      activePhotoUrlRef.current = null
    },
    [revokePhotoUrl],
  )

  const paletteRef = useRef<PaletteEntry[] | null>(null)
  const [tuning, setTuning] = useState<EngineTuning>(defaultTuning)
  const tuningRef = useRef(tuning)
  tuningRef.current = tuning

  const applyCombos = useCallback(
    (list: Combo[]) => {
      if (!list.length) return
      setCombos(list)
      setComboIndex(0)
      setColours({ card: list[0].card, text: list[0].text })
    },
    [setColours],
  )

  const handleRecompute = useCallback(() => {
    const palette = paletteRef.current
    if (!palette) return
    applyCombos(generateCombos(palette, 8, tuningRef.current))
  }, [applyCombos])

  // ---- Handlers ----

  const handleCaptured = useCallback(
    (palette: PaletteEntry[]) => {
      setOverlay(null)
      paletteRef.current = palette
      const generated = generateCombos(palette, 8, tuningRef.current)
      if (generated.length) {
        applyCombos(generated)
        setCaptureCount((n) => n + 1) // triggers the one-shot card pulse
      }
    },
    [applyCombos],
  )

  const handleCardTap = useCallback(() => {
    if (!combos || !combos.length) return
    const next = (comboIndex + 1) % combos.length
    setComboIndex(next)
    setColours({ card: combos[next].card, text: combos[next].text })
  }, [combos, comboIndex, setColours])

  const handleSelectPreset = useCallback(
    (preset: Preset) => {
      setColours({ card: preset.card, text: preset.text })
    },
    [setColours],
  )

  const handleAddPreset = useCallback(() => {
    setPersisted((p) => {
      const { list, added } = addCapturedPreset(p.capturedPresets, p.card, p.text)
      if (!added) return p
      setNewestPresetId(added.id)
      return { ...p, capturedPresets: list }
    })
  }, [setPersisted])

  const handleDeletePreset = useCallback(
    (id: string) => {
      setPersisted((p) => ({
        ...p,
        capturedPresets: p.capturedPresets.filter((preset) => preset.id !== id),
      }))
    },
    [setPersisted],
  )

  const handlePhotoPicked = useCallback(
    (url: string) => {
      if (activePhotoUrlRef.current && activePhotoUrlRef.current !== url) {
        revokePhotoUrl(activePhotoUrlRef.current)
      }
      activePhotoUrlRef.current = url
      setOverlay({ mode: 'photo', src: url })
    },
    [revokePhotoUrl],
  )

  const handleCardColor = useCallback((hex: string) => setColours({ card: hex }), [setColours])
  const handleTextColor = useCallback((hex: string) => setColours({ text: hex }), [setColours])
  const handleOpenCapture = useCallback(() => setOverlay({ mode: 'camera' }), [])
  const handleCloseOverlay = useCallback(() => setOverlay(null), [])

  const handleOverlayExitComplete = useCallback(() => {
    const current = overlayRef.current
    if (
      activePhotoUrlRef.current &&
      (current?.mode !== 'photo' || current.src !== activePhotoUrlRef.current)
    ) {
      revokePhotoUrl(activePhotoUrlRef.current)
      activePhotoUrlRef.current = null
    }
  }, [revokePhotoUrl])

  const allPresets = useMemo(
    () => [...capturedPresets, ...CURATED_PRESETS],
    [capturedPresets],
  )

  // ---- Render ----

  return (
    <div className="screen">
      <div className="content">
        <PreviewCard
          cardColor={card}
          textColor={text}
          exploreActive={!!combos && combos.length > 0}
          comboCount={combos?.length ?? 0}
          comboIndex={comboIndex}
          pulseKey={captureCount}
          onTap={handleCardTap}
        />
        <section className="stack">
          <h2 className="section-label">Presets</h2>
          <PresetsRow
            presets={allPresets}
            selectedCard={card}
            selectedText={text}
            newestId={newestPresetId}
            onSelect={handleSelectPreset}
            onAdd={handleAddPreset}
            onDelete={handleDeletePreset}
          />
        </section>
        <section className="stack">
          <h2 className="section-label">Controls</h2>
          <Controls
            cardColor={card}
            textColor={text}
            onCardColor={handleCardColor}
            onTextColor={handleTextColor}
            onOpenCapture={handleOpenCapture}
          />
        </section>
      </div>
      <AnimatePresence onExitComplete={handleOverlayExitComplete}>
        {overlay && (
          <CaptureOverlay
            key={overlay.mode}
            mode={overlay.mode}
            photoSrc={overlay.mode === 'photo' ? overlay.src : undefined}
            tuning={tuning}
            onClose={handleCloseOverlay}
            onCaptured={handleCaptured}
            onPickPhoto={handlePhotoPicked}
          />
        )}
      </AnimatePresence>
      <Suspense fallback={null}>
        <EngineDial onTuningChange={setTuning} onRecompute={handleRecompute} />
      </Suspense>
    </div>
  )
}
