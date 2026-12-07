// Verify the 1.0.28 settings: banner copy, hidden API-key entry, model modes.
const PORT = process.argv[2] || '9610'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find(t => t.type === 'page' && !t.url.startsWith('devtools://'))
if (!page) { console.log('no page'); process.exit(1) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
ws.addEventListener('message', ev => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
})
await new Promise(r => ws.addEventListener('open', r))
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })) })
const evaluate = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  return r.result?.result?.value
}
await send('Runtime.enable')
await sleep(1500)
for (let i = 0; i < 60; i++) {
  if (await evaluate(`!!document.querySelector('button, [role="button"]')`)) break
  await sleep(1000)
}
const click = async expr => evaluate(`(() => { const el = ${expr}; if (!el) return false; el.click(); return true })()`)

// open settings
console.log('settings:', await click(`[...document.querySelectorAll('a[href*="/settings"], [role="menuitem"], button')].find(e => /settings|настрой/i.test((e.getAttribute('href') || '') + ' ' + (e.textContent || '')))`))
await sleep(2000)

// providers view
console.log('providers nav:', await click(`[...document.querySelectorAll('button, [role="menuitem"], a')].find(e => (e.textContent || '').trim() === 'Провайдеры')`))
await sleep(2500)

const providers = await evaluate(`(() => {
  const text = document.body.innerText
  return {
    banner: text.includes('Одна подписка и передовые модели'),
    old300: /300\\+/.test(text),
    link: [...document.querySelectorAll('a')].some(a => a.getAttribute('href') === 'https://subagent.bond'),
    apiKeysNav: text.includes('API-ключи'),
    hasKeyButton: [...document.querySelectorAll('button')].some(b => /API-ключ|есть ключ/i.test(b.textContent || ''))
  }
})()`)
console.log('providers view:', JSON.stringify(providers))

// model view
console.log('model nav:', await click(`[...document.querySelectorAll('button, [role="menuitem"], a')].find(e => /^(Модель|Модели)$/i.test((e.textContent || '').trim()))`))
await sleep(3000)

const modes = await evaluate(`(() => {
  const text = document.body.innerText
  const btns = [...document.querySelectorAll('button')].map(b => (b.textContent || '').trim())
  const cheap = document.querySelector('#savant-cheap-model')
  return {
    auto: btns.some(t => t === 'Авто'),
    manual: btns.some(t => t === 'Ручной'),
    smart: btns.some(t => t === 'Smart'),
    smartSelected: text.includes('Основная и дешёвая модель'),
    cheapField: !!cheap,
    cheapValue: cheap ? cheap.value : null,
    modesSection: text.includes('Режим модели')
  }
})()`)
console.log('model modes:', JSON.stringify(modes))
ws.close()
process.exit(0)
