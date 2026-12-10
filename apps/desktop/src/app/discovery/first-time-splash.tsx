import { useStore } from '@nanostores/react'
import { useCallback, useId, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import {
  $firstTimeSplashPlace,
  clearFirstTimeSplashPlace,
  closeFirstTimeSplash,
  FIRST_TIME_PLACES,
  type FirstTimeSplashClose,
  type FirstTimeSplashPlace,
  noteFirstTimeSplashRow
} from '@/store/first-time-splash'
import { requestFreshSession } from '@/store/profile'
import { $signUpRequired, startSignUp } from '@/store/visitor-access'

import { requestComposerFocus } from '../chat/composer/focus'

import { useFirstTimeCopy } from './first-time-copy'
import { NavSpotlight } from './nav-spotlight'
import { useRenamedNames } from './renamed-names'
import { useSplashFrame } from './splash-surface'
import { WebAppNudge } from './web-app-nudge'

/** Closed by its own controls, focus goes where the person was headed: back to the bell that
 *  reopened it, else into the composer to get to work. A nav click already put focus where it went;
 *  sign up leaves the page. */
function leave(how: Exclude<FirstTimeSplashClose, 'nav'>, reopened: boolean) {
  closeFirstTimeSplash(how)

  if (how === 'signup') {
    startSignUp('splash')

    return
  }

  // Next frame: the chat under the splash is inert until the splash has unmounted.
  requestAnimationFrame(() => {
    if (reopened) {
      document.querySelector<HTMLElement>('[data-nav-spot="notifications"]')?.focus({ preventScroll: true })
    } else {
      requestComposerFocus('active')
    }
  })
}

/** Each place's glyph: the rail's own (Pixelarticons in the redesign), Connections the Capabilities
 *  blocks the rail draws (simplified-global-nav.tsx). */
function PlaceGlyph({ place }: { place: FirstTimeSplashPlace }) {
  const name = { chats: 'comment-discussion', agents: 'robot', connections: 'symbol-misc', routines: 'clock' }[place]

  return <Codicon aria-hidden className="discovery-welcome-glyph" name={name} />
}

interface StepProps {
  titleId: string
  subtitleId: string
}

interface PlacesProps extends StepProps {
  reopened: boolean
}

/**
 * The whole splash (Figma 18924:28709): what each place in the nav is for, one row each in one card,
 * then the way in. Every row shows its line and its example together — always, no swapping, so
 * nothing changes under a reader's eyes — and the place a pointer, focus or tap last reached is lit
 * in the nav where it sits. The card opens at rest (18695:17147) with no row lit and nothing in the
 * nav; a row reached lights its rail button (the dashed connector is off), dims the rest by a fifth,
 * and steps the whole nav back around the place. The chat section keeps its rail button: pointing at
 * it never opens the sidebar (18924:28898). Each row's name stays its place; the line and example
 * are its description.
 *
 * The way in is one button: it closes the splash and opens a fresh chat. Where a sign up is required
 * it is Sign up and Look around instead — the visitor has no chat to start yet.
 */
function Places({ reopened, subtitleId, titleId }: PlacesProps) {
  const copy = useFirstTimeCopy().splash
  const names = useRenamedNames()
  const place = useStore($firstTimeSplashPlace)
  const signUpRequired = useStore($signUpRequired)
  // The rows under the pointer or holding focus: the rest steps back then, the navigation with it.
  const [pointerOver, setPointerOver] = useState(false)
  const [focusWithin, setFocusWithin] = useState(false)
  const activeRowRef = useRef<HTMLButtonElement | null>(null)

  // The active row's button, for the spotlight's anchor.
  const bindActiveRow = useCallback((node: HTMLButtonElement | null) => {
    activeRowRef.current = node
  }, [])

  return (
    <>
      <p className="discovery-welcome-eyebrow">{copy.eyebrow}</p>
      <div className="discovery-welcome-heading">
        <h1 className="discovery-welcome-title" id={titleId}>
          {copy.title}
        </h1>
        <p className="discovery-welcome-subtitle" id={subtitleId}>
          {copy.subtitle}
        </p>
      </div>
      <ul
        aria-label={copy.listLabel}
        className="discovery-welcome-card discovery-welcome-places"
        onBlur={event => {
          const within = event.currentTarget.contains(event.relatedTarget)

          setFocusWithin(within)

          if (!within) {
            clearFirstTimeSplashPlace()
          }
        }}
        // The keyboard's focus only: a click leaves focus behind on its row, with the pointer gone.
        onFocus={event => setFocusWithin(event.target.matches(':focus-visible'))}
        onPointerEnter={() => setPointerOver(true)}
        onPointerLeave={() => {
          setPointerOver(false)

          // A pointer that leaves with the keyboard still inside keeps its row lit; otherwise the
          // card returns to rest (18695:17147).
          if (!focusWithin) {
            clearFirstTimeSplashPlace()
          }
        }}
      >
        {FIRST_TIME_PLACES.map(row => {
          const active = row === place
          const name = row === 'connections' ? copy.placeNames.connections : names[row]
          const { example, line } = copy.lines[row]

          return (
            <li data-active={active || undefined} key={row}>
              <button
                aria-label={`${name}: ${line} ${example}`}
                className="discovery-welcome-place"
                onClick={() => noteFirstTimeSplashRow(row)}
                onFocus={() => noteFirstTimeSplashRow(row)}
                onPointerEnter={event => {
                  // A hovering pointer (mouse or pen) lights at once; touch has no hover and lights
                  // on its tap instead.
                  if (event.pointerType !== 'touch') {
                    noteFirstTimeSplashRow(row)
                  }
                }}
                ref={active ? bindActiveRow : undefined}
                type="button"
              >
                <PlaceGlyph place={row} />
                <span aria-hidden className="discovery-welcome-place-text">
                  <span className="discovery-welcome-place-name">{name}</span>
                  <span className="discovery-welcome-place-line">
                    {line} {example}
                  </span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      <div className="discovery-welcome-actions">
        {signUpRequired ? (
          <>
            <Button className="discovery-welcome-action" onClick={() => leave('signup', reopened)}>
              {copy.signUp}
            </Button>
            <Button className="discovery-welcome-action" onClick={() => leave('close', reopened)} variant="secondary">
              {copy.lookAround}
            </Button>
          </>
        ) : (
          <Button
            className="discovery-welcome-action"
            onClick={() => {
              // A fresh draft first, then the splash's own close: the composer focus it schedules
              // next frame lands in the chat this just opened.
              requestFreshSession()
              leave('close', reopened)
            }}
          >
            {copy.startChat}
          </Button>
        )}
      </div>
      <WebAppNudge />
      {place && (
        <NavSpotlight
          anchor={activeRowRef}
          connector={false}
          dim={pointerOver || focusWithin}
          key={place}
          railOnly
          spot={place}
        />
      )}
    </>
  )
}

interface FirstTimeSplashProps {
  /** Opened from the tray: it takes focus at once. */
  reopened: boolean
}

/** "Welcome to Savant" (Figma Onboarding 18695:17147): the places in the nav and the way in (sign up
 *  where it is required). Its own controls, Escape and any click in the nav close it; it has no ×. */
export function FirstTimeSplash({ reopened }: FirstTimeSplashProps) {
  const place = useStore($firstTimeSplashPlace)
  const onEscape = useCallback(() => leave('escape', reopened), [reopened])
  const surfaceRef = useSplashFrame(reopened, onEscape)
  const id = useId()

  const ids = { subtitleId: `${id}-subtitle`, titleId: `${id}-title` }

  return (
    <section
      aria-describedby={ids.subtitleId}
      aria-labelledby={ids.titleId}
      className="discovery-splash"
      data-place={place ?? undefined}
      data-slot="discovery-splash"
      data-splash="first-time"
      ref={surfaceRef}
      tabIndex={-1}
    >
      <div className="discovery-welcome">
        <Places reopened={reopened} {...ids} />
      </div>
    </section>
  )
}
