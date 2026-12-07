
const PORT = '9610'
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
const hits = await evaluate(`[...document.querySelectorAll('*')]
  .filter(e => e.children.length === 0 && /API-ключи/.test(e.textContent || ''))
  .slice(0, 6)
  .map(e => ({ tag: e.tagName, text: (e.textContent || '').trim().slice(0, 60), cls: (e.className || '').toString().slice(0, 50) }))`)
console.log('API-key elements:', JSON.stringify(hits))
ws.close()
process.exit(0)

