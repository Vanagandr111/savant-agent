import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Users } from '@/lib/icons'

import { SettingsSection } from '../primitives'
import { SettingsCard, SettingsGroup } from '../settings-card'

type SavantAccount = { email?: null | string; name?: null | string }

/** The signed-in Savant account: name and e-mail come from the account bridge, not from billing,
 *  because the panel may hide them behind the org name. */
function useSavantAccount(): SavantAccount | null {
  const [account, setAccount] = useState<SavantAccount | null>(null)

  useEffect(() => {
    let alive = true
    window.hermesDesktop?.savantAuth
      ?.account()
      .then(result => {
        if (!alive || !result?.ok) {
          return
        }

        // `ok` also covers the offline case: a saved key answers without a
        // name or e-mail. The key controls below must still be reachable.
        setAccount({ email: result.user?.email, name: result.user?.name })
      })
      .catch(() => undefined)

    return () => {
      alive = false
    }
  }, [])

  return account
}

/** One label/value line that keeps both parts on the same row at any panel width. */
function AccountLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-6 py-2.5">
      <span className="shrink-0 text-[length:var(--conversation-text-font-size)] text-(--ui-text-tertiary)">
        {label}
      </span>
      <span className="min-w-0 truncate text-[length:var(--conversation-text-font-size)] font-normal text-foreground">
        {value}
      </span>
    </div>
  )
}

type AccountAction = 'logout' | 'sync'

/** Sign-out / key-resync controls. Both ride the existing account bridge: `logout({ forget: true })`
 *  drops the panel session AND the stored key, `ensureKey()` re-reads (or re-issues) the key and
 *  re-wires the billing token. Nothing new is invented here — the buttons only drive those two. */
function AccountActions({ onSignedOut }: { onSignedOut: () => void }) {
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState<AccountAction | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  // Billing state is what decides signed-in vs the connect card, so every account change
  // must invalidate BOTH queries — otherwise the page keeps the old plan/credits on screen.
  const refreshBilling = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['billing', 'state'] }),
      queryClient.invalidateQueries({ queryKey: ['billing', 'subscription'] })
    ])
  }

  const syncKey = async () => {
    const bridge = window.hermesDesktop?.savantAuth

    if (!bridge) {
      setError('Мост приложения недоступен. Обновите сборку.')

      return
    }

    setBusy('sync')
    setError('')
    setMessage('')

    try {
      const result = await bridge.ensureKey()

      if (!result.ok) {
        setError(result.message || 'Не удалось синхронизировать ключ.')

        return
      }

      // Never echo the key itself: the panel shows it once, the window only confirms the sync.
      setMessage('Ключ синхронизирован.')
      await refreshBilling()
    } catch {
      setError('Не удалось синхронизировать ключ.')
    } finally {
      setBusy(null)
    }
  }

  const signOut = async () => {
    const bridge = window.hermesDesktop?.savantAuth

    if (!bridge) {
      setError('Мост приложения недоступен. Обновите сборку.')

      return
    }

    setBusy('logout')
    setError('')
    setMessage('')

    try {
      const result = await bridge.logout({ forget: true })

      if (!result.ok) {
        setError(result.message || 'Не удалось выйти из аккаунта.')

        return
      }

      setConfirming(false)
      onSignedOut()
      await refreshBilling()
    } catch {
      setError('Не удалось выйти из аккаунта.')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="border-t border-white/5 pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          className="text-[#D4B36A] hover:text-[#D4B36A]"
          disabled={busy !== null}
          onClick={() => void syncKey()}
          size="sm"
          variant="outline"
        >
          {busy === 'sync' ? 'Синхронизация…' : 'Синхронизировать ключ'}
        </Button>

        {confirming ? (
          <>
            <span className="text-[length:var(--conversation-text-font-size)] text-(--ui-text-tertiary)">
              Выйти из аккаунта?
            </span>
            <Button disabled={busy !== null} onClick={() => void signOut()} size="sm" variant="destructiveOutline">
              {busy === 'logout' ? 'Выходим…' : 'Да, выйти'}
            </Button>
            <Button disabled={busy !== null} onClick={() => setConfirming(false)} size="sm" variant="text">
              Отмена
            </Button>
          </>
        ) : (
          <Button disabled={busy !== null} onClick={() => setConfirming(true)} size="sm" variant="ghost">
            Выйти
          </Button>
        )}
      </div>

      {message && (
        <p className="mt-2 text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)" role="status">
          {message}
        </p>
      )}
      {error && (
        <p className="mt-2 text-[length:var(--conversation-caption-font-size)] text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

export function SavantAccountSection({ variant }: { variant: 'classic' | 'redesign' }) {
  const account = useSavantAccount()
  const [signedOut, setSignedOut] = useState(false)

  if (!account || signedOut) {
    return null
  }

  const body = (
    <>
      <div className="divide-y divide-white/5">
        <AccountLine label="Имя" value={account.name || '—'} />
        <AccountLine label="Почта" value={account.email || '—'} />
      </div>
      <AccountActions onSignedOut={() => setSignedOut(true)} />
    </>
  )

  if (variant === 'redesign') {
    return (
      <SettingsGroup title="Аккаунт">
        <SettingsCard>{body}</SettingsCard>
      </SettingsGroup>
    )
  }

  return (
    <SettingsSection icon={Users} title="Аккаунт">
      {body}
    </SettingsSection>
  )
}
