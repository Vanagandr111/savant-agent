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

  it('renders the exact brain anatomy, glow filter and gyri geometry', async () => {
    renderMenu()
    await openMenu()

    const svg = document.querySelector('[data-slot="brain-eye-svg"]') as SVGSVGElement
    expect(svg.getAttribute('viewBox')).toBe('0 0 260 156')
    expect(svg.getAttribute('class')).toContain('max-w-[205px]')
    expect(svg.querySelector('filter#brain-lobe-glow feGaussianBlur')?.getAttribute('stdDeviation')).toBe('3.5')
    expect(svg.querySelector('[data-slot="brain-stem"]')?.getAttribute('opacity')).toBe('0.45')

    const frontal = zone('top_p')
    expect(frontal.querySelector('[data-slot="brain-lobe"]')?.getAttribute('d')).toBe(
      'M 78,90 C 66,94 48,94 40,84 C 30,72 34,48 52,34 C 72,20 98,17 122,20 C 117,38 112,56 108,72 C 98,78 88,85 78,90 Z'
    )
    expect(frontal.querySelectorAll('[data-slot="brain-gyri"]')).toHaveLength(4)
    expect(zone('temperature').querySelectorAll('[data-slot="brain-gyri"]')).toHaveLength(5)
    expect(zone('presence_penalty').querySelectorAll('[data-slot="brain-gyri"]')).toHaveLength(3)
    expect(zone('frequency_penalty').querySelectorAll('[data-slot="brain-gyri"]')).toHaveLength(4)
    expect([...document.querySelectorAll('[data-slot="brain-eye-param-name"]')].map(node => node.textContent)).toEqual([
      'top_p',
      'temperature',
      'presence_penalty',
      'frequency_penalty'
    ])
  })

  it('highlights the hovered lobe with glow and focuses its slider on click', async () => {
    renderMenu()
    await openMenu()

    fireEvent.mouseEnter(zone('temperature'))
    const parietal = zone('temperature').querySelector('[data-slot="brain-lobe"]') as SVGPathElement
    expect(zone('temperature').getAttribute('data-active')).toBe('true')
    expect(parietal.getAttribute('filter')).toBe('url(#brain-lobe-glow)')
    expect(parietal.getAttribute('stroke-width')).toBe('1.7')
    expect(zone('top_p').getAttribute('opacity')).toBe('0.65')

    fireEvent.click(zone('temperature'))
    expect(document.activeElement).toBe(slider('temperature'))
  })

  it('marks a custom lobe with the accent state', async () => {
    renderMenu({ generation: { ...EMPTY_GENERATION, top_p: 0.5 } })
    await openMenu()

    expect(zone('top_p').getAttribute('data-custom')).toBe('true')
    const lobe = zone('top_p').querySelector('[data-slot="brain-lobe"]') as SVGPathElement
    expect(lobe.getAttribute('fill')).toBe('var(--dt-primary)')
    expect(lobe.getAttribute('fill-opacity')).toBe('0.12')
    expect(lobe.getAttribute('stroke-opacity')).toBe('0.7')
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

  it('resets one parameter to Auto and has no duplicate reset-all beside max_tokens', async () => {
    renderMenu({ generation: { ...EMPTY_GENERATION, top_p: 0.5, max_tokens: 100 } })
    await openMenu()

    expect(screen.queryByRole('button', { name: 'Сбросить всё' })).toBeNull()
    expect(resetButton('top_p').disabled).toBe(false)
    fireEvent.click(resetButton('top_p'))
    await waitFor(() => expect(mocks.requestGateway).toHaveBeenCalledTimes(1))
    expect(mocks.requestGateway).toHaveBeenLastCalledWith('config.set', {
      key: 'generation',
      session_id: 'runtime-1',
      value: { ...EMPTY_GENERATION, max_tokens: 100 }
    })
  })

  it('restores both brain and eyes defaults', async () => {
    renderMenu({
      generation: { ...EMPTY_GENERATION, temperature: 1.4 },
      visionMode: 'aux_fast'
    })
    await openMenu()

    fireEvent.click(screen.getByRole('button', { name: 'Вернуть стандартные' }))

    await waitFor(() => expect(mocks.setModelAssignment).toHaveBeenCalledTimes(1))
    expect(mocks.requestGateway.mock.calls).toEqual([
      ['config.set', { key: 'generation', session_id: 'runtime-1', value: 'reset' }],
      ['config.set', { key: 'vision_mode', session_id: 'runtime-1', value: 'native' }]
    ])
    expect(mocks.setModelAssignment.mock.calls[0]?.[0]).toEqual({
      scope: 'auxiliary',
      task: 'vision',
      provider: 'auto',
      model: ''
    })
    expect(screen.getByTestId('brain-eye-trigger').getAttribute('data-active')).toBe('false')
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

    const eyeSvg = document.querySelector('[data-slot="brain-eye-eyes-svg"]') as SVGSVGElement
    expect(eyeSvg).toBeTruthy()
    expect(eyeSvg.getAttribute('viewBox')).toBe('0 0 260 112')
    expect(eyeSvg.getAttribute('class')).toContain('max-w-[228px]')
    expect(eyeSvg.querySelector('filter#eye-iris-glow feGaussianBlur')?.getAttribute('stdDeviation')).toBe('3')
    expect(
      eyeSvg.querySelector('clipPath#eye-aperture path')?.getAttribute('d')
    ).toBe('M 36,56 C 72,18 188,18 224,56 C 188,94 72,94 36,56 Z')
    expect(eyeSvg.querySelectorAll('circle')).toHaveLength(5)
    expect(eyeSvg.querySelector('[data-slot="eye-mode-native"]')?.getAttribute('d')).toBe(
      'M 20,56 L 30,56 M 230,56 L 240,56'
    )
    expect(eyeSvg.querySelector('[data-slot="eye-pupil"]')?.getAttribute('r')).toBe('13')
    expect(eyeSvg.querySelector('[data-slot="eye-iris"]')?.getAttribute('filter')).toBe('url(#eye-iris-glow)')

    fireEvent.mouseOver(screen.getByRole('button', { name: 'Детальный VLM' }))
    expect(eyeSvg.querySelector('[data-slot="eye-mode-detailed"]')).toBeTruthy()
    expect(eyeSvg.querySelector('[data-slot="eye-pupil"]')?.getAttribute('r')).toBe('11')
    fireEvent.mouseLeave(screen.getByRole('button', { name: 'Детальный VLM' }))
    expect(eyeSvg.querySelector('[data-slot="eye-mode-native"]')).toBeTruthy()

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
    const iris = document.querySelector('[data-slot="eye-iris"]')
    expect(iris?.getAttribute('opacity')).toBe('0.45')
    expect(iris?.getAttribute('filter')).toBeNull()
    const nativeButton = screen.getByRole('button', { name: 'Нативные' }) as HTMLButtonElement
    expect(nativeButton.disabled).toBe(true)
    fireEvent.click(nativeButton)
    expect(mocks.requestGateway).not.toHaveBeenCalledWith(
      'config.set',
      expect.objectContaining({ key: 'vision_mode', value: 'native' })
    )
  })

  it('turns eyes off with the master switch and restores the previous mode', async () => {
    renderMenu()
    await openMenu()
    const eyesTab = screen.getByRole('tab', { name: 'Глаза' })
    fireEvent.mouseDown(eyesTab, { button: 0 })
    fireEvent.click(eyesTab)
    await screen.findByText('Режим зрения')

    const power = screen.getByRole('switch', { name: 'Глаза' })
    expect(power.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(power)

    await waitFor(() =>
      expect(mocks.requestGateway).toHaveBeenCalledWith('config.set', {
        key: 'vision_mode',
        session_id: 'runtime-1',
        value: 'off'
      })
    )
    await screen.findByText('Просмотр изображений полностью отключён: вложения, инструменты и Computer Use не увидят картинки.')
    expect(screen.queryByRole('button', { name: 'Нативные' })).toBeNull()
    expect(screen.queryByText('Режим зрения')).toBeNull()
    expect(document.querySelector('[data-slot="eye-mode-native"]')).toBeNull()

    fireEvent.click(screen.getByRole('switch', { name: 'Глаза' }))
    await waitFor(() =>
      expect(mocks.requestGateway).toHaveBeenLastCalledWith('config.set', {
        key: 'vision_mode',
        session_id: 'runtime-1',
        value: 'native'
      })
    )
    expect(await screen.findByText('Режим зрения')).toBeTruthy()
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
