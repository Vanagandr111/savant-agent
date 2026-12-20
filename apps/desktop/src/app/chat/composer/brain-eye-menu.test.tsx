import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  EMPTY_GENERATION,
  type GenerationOverrides,
  type VisionMode
} from '@/lib/chat-generation'

const mocks = vi.hoisted(() => ({
  getAuxiliaryModels: vi.fn(),
  requestGateway: vi.fn(),
  requestModelOptions: vi.fn(),
  setModelAssignment: vi.fn()
}))

vi.mock('@/api/models', () => ({
  getAuxiliaryModels: mocks.getAuxiliaryModels,
  setModelAssignment: mocks.setModelAssignment
}))

vi.mock('@/app/gateway/hooks/use-gateway-request', () => ({
  useGatewayRequest: () => ({ requestGateway: mocks.requestGateway })
}))

vi.mock('@/lib/model-options', () => ({
  requestModelOptions: mocks.requestModelOptions
}))

import { type SessionView, SessionViewProvider } from '@/app/chat/session-view'

import { BrainEyeMenu } from './brain-eye-menu'

function makeView({
  generation = EMPTY_GENERATION,
  model = 'gpt-6',
  visionMode = 'native'
}: {
  generation?: GenerationOverrides
  model?: string
  visionMode?: VisionMode
} = {}): SessionView {
  return {
    kind: 'tile',
    $awaitingResponse: atom(false),
    $busy: atom(false),
    $cwd: atom(''),
    $fast: atom(false),
    $generation: atom(generation),
    $lastVisibleIsUser: atom(false),
    $messages: atom([]),
    $messagesEmpty: atom(true),
    $model: atom(model),
    $provider: atom('openai'),
    $reasoningEffort: atom(''),
    $reasoningEffortPending: atom(false),
    $reasoningEffortWire: atom(''),
    $runtimeId: atom('runtime-1'),
    $storedId: atom('stored-1'),
    $transcriptStoredId: atom('stored-1'),
    $turnStartedAt: atom<number | null>(null),
    $visionMode: atom(visionMode)
  }
}

function renderMenu(options: Parameters<typeof makeView>[0] = {}) {
  return render(
    <SessionViewProvider value={makeView(options)}>
      <BrainEyeMenu />
    </SessionViewProvider>
  )
}

async function openMenu() {
  fireEvent.click(screen.getByTestId('brain-eye-trigger'))
  await screen.findByRole('tab', { name: 'Мозг' })
}

function slider(parameter: string): HTMLInputElement {
  return document.querySelector(`[data-slot="brain-eye-slider"][data-parameter="${parameter}"]`) as HTMLInputElement
}

function zone(parameter: string): SVGPathElement {
  return document.querySelector(`[data-slot="brain-zone"][data-parameter="${parameter}"]`) as SVGPathElement
}

function resetButton(parameter: string): HTMLButtonElement {
  return document.querySelector(
    `[data-slot="brain-eye-reset"][data-parameter="${parameter}"]`
  ) as HTMLButtonElement
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.releasePointerCapture = vi.fn()
  mocks.getAuxiliaryModels.mockResolvedValue({
    main: { model: 'gpt-6', provider: 'openai' },
    tasks: [{ task: 'vision', provider: 'auto', model: '', base_url: '' }]
  })
  mocks.requestGateway.mockResolvedValue({})
  mocks.requestModelOptions.mockResolvedValue({ providers: [] })
  mocks.setModelAssignment.mockResolvedValue({})
})

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
  vi.useRealTimers()
})

describe('BrainEyeMenu trigger', () => {
  it('shows no custom dot with default generation and native eyes', () => {
    renderMenu()
    expect(screen.getByTestId('brain-eye-trigger').getAttribute('data-active')).toBe('false')
    expect(screen.queryByTestId('brain-eye-dot')).toBeNull()
  })

  it('marks custom generation (including 0) and non-default eyes mode', () => {
    const { rerender } = renderMenu({ generation: { ...EMPTY_GENERATION, temperature: 0 } })
    expect(screen.getByTestId('brain-eye-dot')).toBeTruthy()

    rerender(
      <SessionViewProvider value={makeView({ visionMode: 'aux_fast' })}>
        <BrainEyeMenu />
      </SessionViewProvider>
    )
    expect(screen.getByTestId('brain-eye-dot')).toBeTruthy()
  })
})

describe('Brain tab', () => {
  it('renders the four interactive brain zones and highlights both ways', async () => {
    renderMenu()
    await openMenu()

    expect(screen.getByText('Наведите на зону мозга или параметр')).toBeTruthy()
    expect(document.querySelectorAll('[data-slot="brain-zone"]')).toHaveLength(4)

    fireEvent.mouseEnter(zone('top_p'))
    expect(zone('top_p').getAttribute('data-active')).toBe('true')
    expect(screen.getByText('Отбор токенов по вероятности: ниже — ответ сфокусированнее, выше — разнообразнее.')).toBeTruthy()
    const row = document.querySelector('[data-slot="brain-eye-row"][data-parameter="top_p"]') as HTMLElement
    expect(row.getAttribute('data-highlighted')).toBe('true')

    fireEvent.mouseLeave(zone('top_p'))
    expect(screen.getByText('Наведите на зону мозга или параметр')).toBeTruthy()

    fireEvent.focus(slider('temperature'))
    expect(zone('temperature').getAttribute('data-active')).toBe('true')
    expect(screen.getByText('Смелость формулировок: ниже — стабильнее и точнее, выше — креативнее.')).toBeTruthy()
  })

  it('commits a slider only on release and sends all five generation fields', async () => {
    renderMenu()
    await openMenu()

    const temperature = slider('temperature')
    fireEvent.change(temperature, { target: { value: '0.75' } })
    expect(mocks.requestGateway).not.toHaveBeenCalled()
    expect(screen.getByText('0.75')).toBeTruthy()

    fireEvent.pointerUp(temperature)
    await waitFor(() => expect(mocks.requestGateway).toHaveBeenCalledTimes(1))
    expect(mocks.requestGateway).toHaveBeenCalledWith('config.set', {
      key: 'generation',
      session_id: 'runtime-1',
      value: {
        temperature: 0.75,
        top_p: null,
        frequency_penalty: null,
        presence_penalty: null,
        max_tokens: null
      }
    })
  })

  it('resets one parameter to Auto and resets everything with "reset"', async () => {
    renderMenu({ generation: { ...EMPTY_GENERATION, top_p: 0.5, max_tokens: 100 } })
    await openMenu()

    expect(resetButton('top_p').disabled).toBe(false)
    fireEvent.click(resetButton('top_p'))
    await waitFor(() => expect(mocks.requestGateway).toHaveBeenCalledTimes(1))
    expect(mocks.requestGateway).toHaveBeenLastCalledWith('config.set', {
      key: 'generation',
      session_id: 'runtime-1',
      value: { ...EMPTY_GENERATION, max_tokens: 100 }
    })

    fireEvent.click(screen.getByRole('button', { name: 'Сбросить всё' }))
    await waitFor(() => expect(mocks.requestGateway).toHaveBeenCalledTimes(2))
    expect(mocks.requestGateway).toHaveBeenLastCalledWith('config.set', {
      key: 'generation',
      session_id: 'runtime-1',
      value: 'reset'
    })
  })

  it('validates max_tokens and commits on blur', async () => {
    renderMenu()
    await openMenu()

    const input = document.querySelector('[data-slot="brain-eye-max-tokens"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '-5' } })
    expect(input.getAttribute('aria-invalid')).toBe('true')
    fireEvent.blur(input)
    expect(mocks.requestGateway).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '256' } })
    expect(input.getAttribute('aria-invalid')).toBe('false')
    fireEvent.blur(input)
    await waitFor(() => expect(mocks.requestGateway).toHaveBeenCalledTimes(1))
    expect(mocks.requestGateway).toHaveBeenLastCalledWith(
      'config.set',
      expect.objectContaining({
        key: 'generation',
        value: expect.objectContaining({ max_tokens: 256 })
      })
    )
  })

  it('debounces max_tokens by 400ms', async () => {
    renderMenu()
    await openMenu()
    vi.useFakeTimers()

    const input = document.querySelector('[data-slot="brain-eye-max-tokens"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '128' } })
    act(() => {
      vi.advanceTimersByTime(399)
    })
    expect(mocks.requestGateway).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(mocks.requestGateway).toHaveBeenCalledWith(
      'config.set',
      expect.objectContaining({
        key: 'generation',
        value: expect.objectContaining({ max_tokens: 128 })
      })
    )
  })
})

describe('Eyes tab', () => {
  it('switches vision modes through config.set and reveals the model selector for aux', async () => {
    renderMenu()
    await openMenu()

    const eyesTab = screen.getByRole('tab', { name: 'Глаза' })
    fireEvent.mouseDown(eyesTab, { button: 0 })
    fireEvent.click(eyesTab)
    await screen.findByText('Режим зрения')

    expect(screen.queryByRole('combobox', { name: 'Модель зрения' })).toBeNull()
    expect(screen.getByText('Смотрит основная модель чата: gpt-6')).toBeTruthy()
    expect(screen.getByText('Режим также применяется к вложениям и скриншотам Computer Use.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Быстрый VLM' }))
    await waitFor(() =>
      expect(mocks.requestGateway).toHaveBeenCalledWith('config.set', {
        key: 'vision_mode',
        session_id: 'runtime-1',
        value: 'aux_fast'
      })
    )
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Модель зрения' })).toBeTruthy()
    )
    expect(screen.getByText('Отдельный vision-вызов: короткий ответ строго на вопрос.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Детальный VLM' }))
    await waitFor(() =>
      expect(mocks.requestGateway).toHaveBeenLastCalledWith('config.set', {
        key: 'vision_mode',
        session_id: 'runtime-1',
        value: 'aux_detailed'
      })
    )
    expect(screen.getByText('Отдельный vision-вызов: сначала описание всего на изображении, затем ответ.')).toBeTruthy()
  })

  it('warns in native mode when the main model is text-only', async () => {
    mocks.requestModelOptions.mockResolvedValue({
      model: 'gpt-6',
      provider: 'openai',
      providers: [
        {
          slug: 'openai',
          name: 'OpenAI',
          models: ['gpt-6'],
          capabilities: { 'gpt-6': { fast: false, reasoning: false, supports_vision: false } }
        }
      ]
    })

    renderMenu()
    await openMenu()
    const eyesTab = screen.getByRole('tab', { name: 'Глаза' })
    fireEvent.mouseDown(eyesTab, { button: 0 })
    fireEvent.click(eyesTab)

    const warning = await screen.findByText('Модель текстовая и не поддерживает изображения — сработает текстовый fallback.')
    expect(warning.closest('[data-slot="brain-eye-native-warning"]')).toBeTruthy()
    expect(warning.closest('[data-variant="warn"]')).toBeTruthy()
  })

  it('does not warn in native mode when the model supports vision', async () => {
    mocks.requestModelOptions.mockResolvedValue({
      model: 'gpt-6',
      provider: 'openai',
      providers: [
        {
          slug: 'openai',
          name: 'OpenAI',
          models: ['gpt-6'],
          capabilities: { 'gpt-6': { fast: false, reasoning: false, supports_vision: true } }
        }
      ]
    })

    renderMenu()
    await openMenu()
    const eyesTab = screen.getByRole('tab', { name: 'Глаза' })
    fireEvent.mouseDown(eyesTab, { button: 0 })
    fireEvent.click(eyesTab)
    await screen.findByText('Смотрит основная модель чата: gpt-6')

    expect(screen.queryByText('Модель текстовая и не поддерживает изображения — сработает текстовый fallback.')).toBeNull()
  })

  it('shows Auto first and applies an explicit vision model with its endpoint', async () => {
    mocks.getAuxiliaryModels
      .mockResolvedValueOnce({
        main: { model: 'gpt-6', provider: 'openai' },
        tasks: [{ task: 'vision', provider: 'auto', model: '', base_url: '' }]
      })
      .mockResolvedValueOnce({
        main: { model: 'gpt-6', provider: 'openai' },
        tasks: [{ task: 'vision', provider: 'custom', model: 'llava:latest', base_url: 'http://127.0.0.1:11434/v1' }]
      })
    mocks.requestModelOptions.mockResolvedValue({
      providers: [
        {
          slug: 'custom',
          name: 'Custom',
          models: ['llava:latest', 'text-only:1b'],
          capabilities: {
            'llava:latest': { fast: false, reasoning: false, supports_vision: true },
            'text-only:1b': { fast: false, reasoning: false, supports_vision: false }
          },
          api_url: 'http://127.0.0.1:11434/v1'
        }
      ]
    })

    renderMenu({ visionMode: 'aux_fast' })
    await openMenu()
    const eyesTab = screen.getByRole('tab', { name: 'Глаза' })
    fireEvent.mouseDown(eyesTab, { button: 0 })
    fireEvent.click(eyesTab)
    await screen.findByText('Режим зрения')

    const combobox = await screen.findByRole('combobox', { name: 'Модель зрения' })
    fireEvent.keyDown(combobox, { key: 'Enter' })
    await screen.findByRole('option', { name: 'Авто (чат / автоподбор)' })
    const option = await screen.findByRole('option', { name: 'llava:latest' })
    expect(option.getAttribute('data-vision')).toBe('true')
    expect(option.querySelector('[data-slot="vision-capable-icon"]')).toBeTruthy()
    fireEvent.pointerUp(option)
    fireEvent.click(option)

    await waitFor(() =>
      expect(mocks.setModelAssignment.mock.calls[0]?.[0]).toEqual({
        scope: 'auxiliary',
        task: 'vision',
        provider: 'custom',
        model: 'llava:latest',
        base_url: 'http://127.0.0.1:11434/v1'
      })
    )
    expect(mocks.getAuxiliaryModels).toHaveBeenCalledTimes(2)
  })
})
