import { useEffect, useRef, useState } from 'react'

export type CameraStatus = 'idle' | 'starting' | 'live' | 'error'

function formatCameraError(err: unknown): string {
  const e = err as { name?: string; message?: string }
  switch (e?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Camera access denied. Allow camera access or pick a photo below.'
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'No camera found. Pick a photo from your library below.'
    case 'NotReadableError':
    case 'TrackStartError':
      return 'Camera is in use by another app. Pick a photo below.'
    default:
      return `Camera unavailable (${e?.message ?? String(err)}). You can still pick a photo below.`
  }
}

/**
 * getUserMedia lifecycle with strict cleanup:
 * - Guards missing navigator.mediaDevices (insecure context / restricted iframe).
 * - Requests ideal 640×480 environment camera so mobile devices don't spin up 4K
 *   streams for a 480px viewfinder and downscaled palette sampler.
 * - Pauses tracks + video playback while the tab is hidden (`visibilitychange`),
 *   and stops tracks immediately on unmount, mode switch, or `pagehide` — including
 *   streams that resolve after the effect has already been cleaned up.
 */
export function useCamera(active: boolean) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const [status, setStatus] = useState<CameraStatus>('idle')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!active) return

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setError('Camera unavailable in this browser or frame. Pick a photo below.')
      setStatus('error')
      return
    }

    let cancelled = false
    let cleanupTrackListeners: (() => void) | null = null
    setStatus('starting')
    setError(null)

    const stopStream = () => {
      cleanupTrackListeners?.()
      cleanupTrackListeners = null
      streamRef.current?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
      const video = videoRef.current
      if (video) {
        video.pause()
        video.srcObject = null
      }
    }

    const onVisibility = () => {
      const stream = streamRef.current
      if (!stream) return
      const hidden = document.hidden
      stream.getTracks().forEach((t) => {
        t.enabled = !hidden
      })
      const video = videoRef.current
      if (video) {
        if (hidden) video.pause()
        else video.play().catch(() => {})
      }
    }

    const onPageHide = () => {
      stopStream()
    }

    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)

    navigator.mediaDevices
      .getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      })
      .then((stream) => {
        if (cancelled) {
          // Effect already cleaned up (fast close / StrictMode double-run).
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        streamRef.current = stream

        const videoTracks = stream.getVideoTracks()
        const onEnded = () => {
          if (cancelled) return
          setError('Camera disconnected. Reopen or pick a photo below.')
          setStatus('error')
        }
        videoTracks.forEach((t) => t.addEventListener('ended', onEnded))
        cleanupTrackListeners = () => {
          videoTracks.forEach((t) => t.removeEventListener('ended', onEnded))
        }

        const video = videoRef.current
        if (video) {
          video.srcObject = stream
          if (document.hidden) {
            stream.getTracks().forEach((t) => {
              t.enabled = false
            })
          } else {
            video.play().catch(() => {
              // autoplay + muted + playsInline should allow this; ignore races.
            })
          }
        }
        setStatus('live')
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(formatCameraError(err))
        setStatus('error')
      })

    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
      stopStream()
      setStatus('idle')
    }
  }, [active])

  return { videoRef, status, error }
}
