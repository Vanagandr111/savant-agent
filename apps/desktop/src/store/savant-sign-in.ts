// Savant account sign-in requested from inside the app (Settings › Accounts and
// tariff). The setup overlay owns the actual form; this store only says whether
// the user asked for it, so the overlay can open on top of an already-configured
// install without touching the first-run flow.

import { atom } from 'nanostores'

const $savantSignInOpen = atom<boolean>(false)

export { $savantSignInOpen }

export function openSavantSignIn(): void {
  $savantSignInOpen.set(true)
}

export function closeSavantSignIn(): void {
  $savantSignInOpen.set(false)
}
