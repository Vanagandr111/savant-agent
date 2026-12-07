// Open the settings panel the same way the first check did, then dump sub-items.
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

// the settings entry (same expression as the working check)
console.log('settings entry:', await evaluate(`(() => {
  const el = [...document.querySelectorAll('a[href*="/settings"], [role="menuitem"], button')]
    .find(e => /settings|настрой/i.test((e.getAttribute('href') || '') + ' ' + (e.textContent || '')));
  if (!el) return 'missing'; el.click(); return (el.textContent || '').trim().slice(0, 40);
})()`))
await sleep(3000)

let items = await evaluate(`[...document.querySelectorAll('button, [role="menuitem"], a, [role="tab"]')].map(e => (e.textContent || '').trim()).filter(Boolean)`)
console.log('after settings:', JSON.stringify(items.slice(0, 45)))

// try to enter the agent settings section
const agent = await evaluate(`(() => {
  const el = [...document.querySelectorAll('button, [role="menuitem"], a, [role="tab"]')]
    .find(e => /Настройки агента/i.test((e.textContent || '').trim()));
  if (!el) return false; el.click(); return true;
})()`)
console.log('agent section:', agent)
await sleep(3000)

items = await evaluate(`[...document.querySelectorAll('button, [role="menuitem"], a, [role="tab"]')].map(e => (e.textContent || '').trim()).filter(Boolean)`)
console.log('after agent:', JSON.stringify(items.slice(0, 60)))
ws.close()
process.exit(0)
