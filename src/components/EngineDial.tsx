import { useEffect, useRef } from 'react'
import { DialRoot, DialStore } from 'dialkit'
import 'dialkit/styles.css'
import '../styles/dialkit-overrides.css'

import { defaultTuning } from '../lib/types'
import type { EngineTuning } from '../lib/types'

const PANEL_ID = 'colour-capture'

const num = (x: unknown, fallback: number) =>
  typeof x === 'number' && Number.isFinite(x) ? x : fallback

interface Props {
  onTuningChange: (tuning: EngineTuning) => void
  onRecompute: () => void
}

export default function EngineDial({ onTuningChange, onRecompute }: Props) {
  const onTuningChangeRef = useRef(onTuningChange)
  onTuningChangeRef.current = onTuningChange
  const onRecomputeRef = useRef(onRecompute)
  onRecomputeRef.current = onRecompute

  useEffect(() => {
    DialStore.registerPanel(PANEL_ID, 'Engine', {
      engine: {
        colorCount: [defaultTuning.colorCount, 4, 24, 1],
        maxSamples: [defaultTuning.maxSamples, 1000, 100000, 1000],
      },
      scoring: {
        minContrast: [defaultTuning.minContrast, 1, 10, 0.1],
        idealContrast: [defaultTuning.idealContrast, 4.5, 21, 0.5],
        popWeight: [defaultTuning.popWeight, 0, 3, 0.1],
        chromaWeight: [defaultTuning.chromaWeight, 0, 6, 0.1],
        harmonyWeight: [defaultTuning.harmonyWeight, 0, 6, 0.1],
        diversityDistance: [defaultTuning.diversityDistance, 0, 400, 5],
      },
      recompute: { type: 'action', label: 'Recompute combos' },
    })

    const unsubValues = DialStore.subscribe(PANEL_ID, () => {
      const v = DialStore.getValues(PANEL_ID)
      onTuningChangeRef.current({
        colorCount: num(v['engine.colorCount'], defaultTuning.colorCount),
        maxSamples: num(v['engine.maxSamples'], defaultTuning.maxSamples),
        minContrast: num(v['scoring.minContrast'], defaultTuning.minContrast),
        idealContrast: num(v['scoring.idealContrast'], defaultTuning.idealContrast),
        popWeight: num(v['scoring.popWeight'], defaultTuning.popWeight),
        chromaWeight: num(v['scoring.chromaWeight'], defaultTuning.chromaWeight),
        harmonyWeight: num(v['scoring.harmonyWeight'], defaultTuning.harmonyWeight),
        diversityDistance: num(v['scoring.diversityDistance'], defaultTuning.diversityDistance),
      })
    })

    const unsubActions = DialStore.subscribeActions(PANEL_ID, (action) => {
      if (action === 'recompute') onRecomputeRef.current()
    })

    return () => {
      unsubValues()
      unsubActions()
      DialStore.unregisterPanel(PANEL_ID)
    }
  }, [])

  return <DialRoot position="top-right" defaultOpen={false} theme="dark" productionEnabled />
}
