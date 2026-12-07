// Dump the settings sidebar items and the current view.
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
await sleep(2500)
const info = await evaluate(`(() => ({
  url: location.href,
  nav: [...document.querySelectorAll('[role="menuitem"], nav button, aside button, [data-slot="settings-nav"] button, a[href*="pview"]')]
    .map(e => (e.textContent || '').trim()).filter(Boolean).slice(0, 40),
  heads: [...document.querySelectorAll('h1,h2,h3')].map(e => (e.textContent || '').trim()).filter(Boolean).slice(0, 12),
  text: (document.body.innerText || '').slice(0, 600)
}))()`)
console.log('url:', info.url)
console.log('nav:', JSON.stringify(info.nav))
console.log('heads:', JSON.stringify(info.heads))
console.log('--- text ---')
console.log(info.text)
ws.close()
process.exit(0)
