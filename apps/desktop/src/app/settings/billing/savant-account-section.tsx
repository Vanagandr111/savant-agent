import { useEffect, useState } from 'react'

import { Users } from '@/lib/icons'

import { SettingsSection } from '../primitives'
import { SettingsCard, SettingsGroup } from '../settings-card'

type SavantAccount = { email?: string; name?: string }

/** The signed-in Savant account: name and e-mail come from the account bridge, not from billing,
 *  because the panel may hide them behind the org name. */
function useSavantAccount(): SavantAccount | null {
  const [account, setAccount] = useState<SavantAccount | null>(null)

  useEffect(() => {
    let alive = true
    window.hermesDesktop?.savantAuth
      ?.account()
      .then(result => {
        if (!alive || !result?.ok) return
        const email = result.user?.email
        const name = result.user?.name
        if (email || name) setAccount({ email, name })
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

export function SavantAccountSection({ variant }: { variant: 'classic' | 'redesign' }) {
  const account = useSavantAccount()

  if (!account) return null

  const rows = (
    <div className="divide-y divide-white/5">
      <AccountLine label="Имя" value={account.name || '—'} />
      <AccountLine label="Почта" value={account.email || '—'} />
    </div>
  )

  if (variant === 'redesign') {
    return (
      <SettingsGroup title="Аккаунт">
        <SettingsCard>{rows}</SettingsCard>
      </SettingsGroup>
    )
  }

  return (
    <SettingsSection icon={Users} title="Аккаунт">
      {rows}
    </SettingsSection>
  )
}
