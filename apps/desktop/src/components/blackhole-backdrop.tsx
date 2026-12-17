import './blackhole-backdrop.css'

import { useEffect, useRef } from 'react'

import { cn } from '@/lib/utils'

/**
 * Video backdrop: a pre-rendered ASCII black hole, decoded by the media
 * pipeline instead of recomputing the field every frame. Only the `fullpp`
 * phase window (black_hole_phases.py output, H.264, no audio) is shipped —
 * the other phases had no caller and went with the bundle-size pass; the
 * 20s loop is the one behind the workspace.
 */
const LOOP_SRC = 'blackhole/full_20s_pp.mp4'

interface BlackHoleBackdropProps {
  /** Layer opacity, 0..1. Text stays readable at 0.3-0.55. */
  opacity?: number
  /** Pin the video to the viewport instead of the containing pane. */
  fixed?: boolean
  /** Playback speed; 0.9 runs 10% slower than the clip. */
  speed?: number
  className?: string
}

export function BlackHoleBackdrop({ opacity = 0.5, fixed, speed = 1, className }: BlackHoleBackdropProps) {
  const video = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    if (video.current) {
      video.current.playbackRate = speed
    }
  }, [speed])

  return (
    <video
      aria-hidden
      autoPlay
      className={cn('blackhole-backdrop', fixed && 'blackhole-backdrop--fixed', className)}
      loop
      muted
      playsInline
      preload="auto"
      ref={video}
      src={`${import.meta.env.BASE_URL}${LOOP_SRC}`}
      style={{ opacity }}
    />
  )
}
