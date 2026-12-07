// Walk into Settings > Agent settings and dump the subnav.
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
const click = async label => evaluate(`(() => {
  const el = [...document.querySelectorAll('button, [role="menuitem"], a, [role="tab"]')]
    .find(e => (e.textContent || '').trim() === ${JSON.stringify(label)});
  if (!el) return false; el.click(); return true;
})()`)

console.log('settings:', await click('Настройки'))
await sleep(2500)
console.log('agent settings:', await click('Настройки агента'))
await sleep(3000)

const info = await evaluate(`(() => ({
  url: location.href,
  items: [...document.querySelectorAll('button, [role="menuitem"], a, [role="tab"]')]
    .map(e => (e.textContent || '').trim()).filter(Boolean).slice(0, 60)
}))()`)
console.log('url:', info.url)
console.log('items:', JSON.stringify(info.items))
ws.close()
process.exit(0)
