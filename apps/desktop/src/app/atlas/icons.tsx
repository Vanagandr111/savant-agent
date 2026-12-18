/** Small Obsidian-style line icons for the Atlas workspace chrome. */

import type { ReactNode } from 'react'

export type AtlasIconName =
  | 'plus'
  | 'scan'
  | 'collapse'
  | 'expand'
  | 'panelLeft'
  | 'panelRight'
  | 'search'
  | 'sessions'
  | 'librarian'
  | 'trash'
  | 'eye'
  | 'pencil'
  | 'lock'
  | 'dots'
  | 'x'
  | 'restore'
  | 'chevron'
  | 'file'

const PATHS: Record<AtlasIconName, ReactNode> = {
  plus: <path d='M12 5v14M5 12h14' />,
  scan: (
    <>
      <circle cx='11' cy='11' r='7' />
      <path d='m20 20-3.6-3.6' />
    </>
  ),
  collapse: <path d='m7 15 5-5 5 5M7 20l5-5 5 5' />,
  expand: <path d='m7 4 5 5 5-5M7 9l5 5 5-5' />,
  panelLeft: (
    <>
      <rect height='16' rx='2' width='18' x='3' y='4' />
      <path d='M9 4v16' />
    </>
  ),
  panelRight: (
    <>
      <rect height='16' rx='2' width='18' x='3' y='4' />
      <path d='M15 4v16' />
    </>
  ),
  search: (
    <>
      <circle cx='11' cy='11' r='7' />
      <path d='m20 20-3.6-3.6' />
    </>
  ),
  sessions: (
    <>
      <circle cx='12' cy='12' r='9' />
      <path d='M12 7v5l3 2' />
    </>
  ),
  librarian: (
    <>
      <path d='M4 19.5A2.5 2.5 0 0 1 6.5 17H20' />
      <path d='M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z' />
      <path d='M9 7h7M9 11h5' />
    </>
  ),
  trash: (
    <>
      <path d='M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6' />
      <path d='M10 11v5M14 11v5' />
    </>
  ),
  eye: (
    <>
      <path d='M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z' />
      <circle cx='12' cy='12' r='2.5' />
    </>
  ),
  pencil: (
    <>
      <path d='M12 20h9' />
      <path d='M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z' />
    </>
  ),
  lock: (
    <>
      <rect height='10' rx='2' width='14' x='5' y='11' />
      <path d='M8 11V8a4 4 0 0 1 8 0v3' />
    </>
  ),
  dots: (
    <>
      <circle cx='5' cy='12' fill='currentColor' r='1.2' stroke='none' />
      <circle cx='12' cy='12' fill='currentColor' r='1.2' stroke='none' />
      <circle cx='19' cy='12' fill='currentColor' r='1.2' stroke='none' />
    </>
  ),
  x: <path d='M6 6l12 12M18 6 6 18' />,
  restore: (
    <>
      <path d='M3 12a9 9 0 1 0 3-6.7L3 8' />
      <path d='M3 3v5h5' />
    </>
  ),
  chevron: <path d='m6 9 6 6 6-6' />,
  file: (
    <>
      <path d='M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z' />
      <path d='M14 2v6h6' />
    </>
  )
}

export function AtlasIcon({ name, size = 16 }: { name: AtlasIconName; size?: number }) {
  return (
    <svg
      aria-hidden='true'
      className='atlas-icon'
      fill='none'
      height={size}
      stroke='currentColor'
      strokeLinecap='round'
      strokeLinejoin='round'
      strokeWidth='1.7'
      viewBox='0 0 24 24'
      width={size}
    >
      {PATHS[name]}
    </svg>
  )
}
