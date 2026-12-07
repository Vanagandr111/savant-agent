// Savant provisioning gate.
//
// Replaces the stock provider picker: the gateway address is baked into the
// build, the user signs in with the Savant account or pastes the access key
// from the web account. The key is written through the same onboarding path the
// stock wizard uses for a "Local / custom endpoint" (provider=custom + base_url
// + model + key), so runtime resolution, reload and readiness checks stay untouched.

import { useStore } from '@nanostores/react'
import { useMemo, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { $gateway, activeGatewayConnectionId } from '@/store/gateway'
import { $desktopOnboarding, saveOnboardingApiKey, type OnboardingContext } from '@/store/onboarding'
import { captureOnboardingScope, requestOnboardingGateway } from '@/store/onboarding-scope'

/** Baked gateway. Never surfaced as an editable field. */
const GATEWAY_BASE_URL = 'https://client.subagent.bond/v1'
const PRODUCT = 'Savant'

interface SavantSetupProps {
  enabled: boolean
  /** Set when the form was opened from inside the app (Accounts and tariff). */
  onRequestClose?: () => void
  onCompleted?: () => void
  profile: string
  requestGateway: OnboardingContext['requestGateway']
}

export function SavantSetup({ enabled, onRequestClose, onCompleted, profile, requestGateway }: SavantSetupProps) {
  const onboarding = useStore($desktopOnboarding)
  useStore($gateway)
  const connectionId = activeGatewayConnectionId()

  const [apiKey, setApiKey] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [accountUser, setAccountUser] = useState('')
  const [accountBusy, setAccountBusy] = useState(false)
  const [connected, setConnected] = useState('')
  const [manualKey, setManualKey] = useState(false)
  const [model, setModel] = useState('')
  const [needsModel, setNeedsModel] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const completedRef = useRef(onCompleted)
  completedRef.current = onCompleted

  const scope = useMemo(
    () => captureOnboardingScope({ connectionId, profile }),
    [connectionId, profile]
  )

  const ctx = useMemo<OnboardingContext>(
    () => ({
      scope,
      profile: scope.profile ?? undefined,
      requestGateway: scope.connectionId
        ? (method, params) => requestOnboardingGateway(scope, method, params)
        : requestGateway,
      onCompleted: () => completedRef.current?.()
    }),
    [scope, requestGateway]
  )

  if (!enabled) {
    return null
  }

  // A configured install hides the first-run gate, but never the form the user
  // just asked for from Accounts and tariff.
  if (onboarding.configured && !connected && !onRequestClose) {
    return null
  }

  const submit = async (override?: string) => {
    const key = (override ?? apiKey).trim()

    if (!key || busy) {
      return
    }

    setBusy(true)
    setError('')

    try {
      const result = await saveOnboardingApiKey(
        'OPENAI_BASE_URL',
        GATEWAY_BASE_URL,
        PRODUCT,
        ctx,
        key,
        needsModel ? model.trim() : undefined
      )

      if (!result.ok) {
        if ('needsModelInput' in result && result.needsModelInput) {
          setNeedsModel(true)
        }

        setError(result.message ?? 'Не удалось подключиться к шлюзу.')
        return
      }

      setConnected(accountUser || email.trim() || 'аккаунт')
      setApiKey('')
      window.setTimeout(() => setConnected(''), 2500)
      if (onRequestClose) {
        window.setTimeout(onRequestClose, 2500)
      }
    } finally {
      setBusy(false)
    }
  }

  const signIn = async () => {
    const bridge = window.hermesDesktop?.savantAuth

    if (!bridge) {
      setError('Мост приложения недоступен. Обновите сборку.')
      return
    }

    if (!email.trim() || !password) {
      setError('Введите почту и пароль.')
      return
    }

    setAccountBusy(true)
    setError('')

    try {
      const login = await bridge.login({ email: email.trim(), password })

      if (!login.ok) {
        setError(login.message ?? 'Не удалось войти.')
        return
      }

      setAccountUser(login.user?.email ?? email.trim())
      setPassword('')

      const provision = await bridge.ensureKey()

      if (!provision.ok) {
        setError(provision.message ?? 'Не удалось получить ключ доступа.')
        return
      }

      if (provision.key) {
        await submit(provision.key)
        return
      }

      setManualKey(true)
      setError(`Ключ для аккаунта уже создан. Вставьте его в поле ниже: ${provision.hint ?? ''}`)
    } finally {
      setAccountBusy(false)
    }
  }

  const openPanel = async () => {
    const bridge = window.hermesDesktop?.savantAuth

    if (!bridge) {
      setError('Мост приложения недоступен. Обновите сборку.')
      return
    }

    const opened = await bridge.openPanel().catch(() => ({ message: 'Не удалось открыть браузер.', ok: false }))

    if (!opened.ok) {
      setError(opened.message ?? 'Не удалось открыть браузер.')
      return
    }

    setManualKey(true)
    setError('Создайте ключ в панели: Ключи → Создать, затем вставьте его ниже.')
  }

  if (connected) {
    return (
      <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/55 p-6 backdrop-blur-2xl">
        <div className="w-full max-w-md rounded-lg border border-border bg-card p-6 text-center shadow-xl">
          <h1 className="text-base font-semibold">Подключено</h1>
          <p className="mt-1 text-xs text-muted-foreground">{connected}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/55 p-6 backdrop-blur-2xl">
      <div className="w-full max-w-md rounded-lg border border-border bg-card p-6 shadow-xl">
        <h1 className="text-base font-semibold">Подключение {PRODUCT}</h1>
        <p className="mt-1 text-xs text-muted-foreground">
          Войдите в аккаунт {PRODUCT} — ключ подключится сам. Адрес шлюза уже настроен.
        </p>

        <label className="mt-4 block text-xs font-medium" htmlFor="savant-email">
          Почта
        </label>
        <Input
          autoFocus
          className="mt-1 w-full"
          id="savant-email"
          onChange={event => setEmail(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              void signIn()
            }
          }}
          placeholder="почта аккаунта"
          type="email"
          value={email}
        />

        <label className="mt-3 block text-xs font-medium" htmlFor="savant-password">
          Пароль
        </label>
        <Input
          className="mt-1 w-full"
          id="savant-password"
          onChange={event => setPassword(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              void signIn()
            }
          }}
          placeholder="пароль аккаунта"
          type="password"
          value={password}
        />

        <Button
          className="mt-4 w-full"
          disabled={!email.trim() || !password || accountBusy || busy}
          onClick={() => void signIn()}
        >
          {accountBusy ? 'Вхожу…' : busy ? 'Подключаю…' : 'Войти и подключить'}
        </Button>

        {accountUser ? (
          <p className="mt-2 text-[11px] text-muted-foreground">Аккаунт: {accountUser}</p>
        ) : null}

        <Button className="mt-2 w-full" onClick={() => void openPanel()} variant="outline">
          Открыть в браузере
        </Button>

        {error ? <p className="mt-3 text-xs text-destructive">{error}</p> : null}

        {/* A signed-in account receives its key from the panel, so the manual key
            entry disappears after a successful sign-in. It stays available when
            the panel could not hand a key over, or when the user chose the
            browser path instead of the account form. */}
        {accountUser && !manualKey ? null : (
          <>
            <div className="my-4 flex items-center gap-2">
              <span className="h-px flex-1 bg-border" />
              <span className="text-[11px] text-muted-foreground">или ключ из личного кабинета</span>
              <span className="h-px flex-1 bg-border" />
            </div>

            <label className="block text-xs font-medium" htmlFor="savant-key">
              Ключ доступа
            </label>
            <Input
              className="mt-1 w-full"
              id="savant-key"
              onChange={event => setApiKey(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  void submit()
                }
              }}
              placeholder="sk-…"
              value={apiKey}
            />

            {needsModel ? (
              <>
                <label className="mt-3 block text-xs font-medium" htmlFor="savant-model">
                  Модель
                </label>
                <Input
                  className="mt-1 w-full"
                  id="savant-model"
                  onChange={event => setModel(event.target.value)}
                  placeholder="имя модели"
                  value={model}
                />
              </>
            ) : null}

            <Button className="mt-4 w-full" disabled={!apiKey.trim() || busy} onClick={() => void submit()}>
              {busy ? 'Подключаю…' : 'Подключить по ключу'}
            </Button>
          </>
        )}

        <p className="mt-3 text-[11px] text-muted-foreground">Шлюз: {GATEWAY_BASE_URL}</p>
      </div>
    </div>
  )
}
