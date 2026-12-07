// Verify model modes and the providers banner inside agent settings.
const PORT = process.argv[2] || '9610'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find(t => t.type === 'page' && !t.url.startsWith('devtools://'))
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
await sleep(2000)

const click = async labelRe => evaluate(`(() => {
  const el = [...document.querySelectorAll('button, [role="menuitem"], a, [role="tab"]')]
    .find(e => ${labelRe}.test((e.textContent || '').trim()));
  if (!el) return false; el.click(); return true;
})()`)

// ensure the agent settings section is open
await click('/Настройки агента/i')
await sleep(2500)

// --- model page ---
console.log('model page:', await click('/^Модель/i'))
await sleep(3500)
const modes = await evaluate(`(() => {
  const text = document.body.innerText
  const btns = [...document.querySelectorAll('button')].map(b => (b.textContent || '').trim())
  const cheap = document.querySelector('#savant-cheap-model')
  return {
    section: text.includes('Режим модели'),
    auto: btns.includes('Авто'),
    manual: btns.includes('Ручной'),
    smart: btns.includes('Smart'),
    smartDefault: text.includes('Основная и дешёвая модель'),
    cheapField: !!cheap,
    cheapValue: cheap ? cheap.value : null,
    mainModel: text.includes('pulsar-v0.2')
  }
})()`)
console.log('model modes:', JSON.stringify(modes))

// --- providers page (inside agent settings) ---
console.log('agent settings:', await click('/Настройки агента/i'))
await sleep(2500)
console.log('settings sub:', await click(/^Настройки$/i))
await sleep(3500)
const prov = await evaluate(`(() => {
  const text = document.body.innerText
  return {
    banner: text.includes('Одна подписка и передовые модели'),
    old300: /300\\+/.test(text),
    link: [...document.querySelectorAll('a')].some(a => (a.getAttribute('href') || '').includes('subagent.bond')),
    apiKeysNav: text.includes('API-ключи'),
    keySection: text.includes('Ключ доступа'),
    has: text.slice(0, 200)
  }
})()`)
console.log('providers:', JSON.stringify(prov))
ws.close()
process.exit(0)
