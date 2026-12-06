import './blackhole-backdrop.css'

import { useEffect, useRef, useState } from 'react'

import { cn } from '@/lib/utils'

/** Which pre-rendered loop plays behind the workspace. Each file is one phase window from
 *  black_hole_phases.py, so the visible part of the animation is a config choice, not code. */
export type BlackHoleLoop = 'appear' | 'disk' | 'full' | 'fullpp' | 'orbit' | 'pulse'

const FILES: Record<BlackHoleLoop, string> = {
  appear: 'blackhole/appear_2s',
  disk: 'blackhole/disk_7s',
  full: 'blackhole/full_20s',
  fullpp: 'blackhole/full_20s_pp',
  orbit: 'blackhole/orbit_loop',
  pulse: 'blackhole/pulse_loop'
}

interface BlackHoleBackdropProps {
  /** Loop to play; defaults to the steady orbit phase. */
  loop?: BlackHoleLoop
  /** Layer opacity, 0..1. Text stays readable at 0.3-0.55. */
  opacity?: number
  /** Pin the video to the viewport instead of the containing pane. */
  fixed?: boolean
  /** Play forward, then the same footage backwards, then forward again. */
  pingPong?: boolean
  /** Playback speed; 0.9 runs 10% slower than the clip. */
  speed?: number
  className?: string
}

/** Video backdrop: a pre-rendered ASCII black hole, decoded by the media pipeline instead of
 *  recomputing the field every frame. With pingPong the reversed copy takes over on 'ended',
 *  so the run plays out and unwinds before it repeats. */
export function BlackHoleBackdrop({
  loop = 'orbit',
  opacity = 0.5,
  fixed,
  pingPong = false,
  speed = 1,
  className
}: BlackHoleBackdropProps) {
  const [dir, setDir] = useState<'fwd' | 'rev'>('fwd')
  const fwd = useRef<HTMLVideoElement>(null)
  const rev = useRef<HTMLVideoElement>(null)
  const base = `${import.meta.env.BASE_URL}${FILES[loop]}`

  useEffect(() => {
    setDir('fwd')
  }, [loop])

  useEffect(() => {
    for (const el of [fwd.current, rev.current]) {
      if (el) {
        el.playbackRate = speed
      }
    }
  }, [speed, dir, loop])

  useEffect(() => {
    if (!pingPong) {
      return
    }
    const el = dir === 'fwd' ? fwd.current : rev.current
    if (!el) {
      return
    }
    el.currentTime = 0
    void el.play().catch(() => {})
  }, [dir, pingPong])

  const layer = cn('blackhole-backdrop', fixed && 'blackhole-backdrop--fixed', className)
  const playing = dir === 'fwd' || !pingPong

  return (
    <>
      <video
        aria-hidden
        autoPlay
        className={layer}
        loop={!pingPong}
        muted
        onEnded={pingPong ? () => setDir('rev') : undefined}
        playsInline
        preload="auto"
        ref={fwd}
        src={`${base}.mp4`}
        style={{ opacity: playing ? opacity : 0 }}
      />
      {pingPong ? (
        <video
          aria-hidden
          className={layer}
          loop={false}
          muted
          onEnded={() => setDir('fwd')}
          playsInline
          preload="auto"
          ref={rev}
          src={`${base}_rev.mp4`}
          style={{ opacity: dir === 'rev' ? opacity : 0 }}
        />
      ) : null}
    </>
  )
}
