// CDP evaluate: node tmp-eval.mjs <port> <js expression>
const port = process.argv[2] || '9640'
const expr = process.argv[3] || 'document.title'
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
const page = targets.find(t => t.type === 'page' && !t.url.includes('devtools'))
if (!page) { console.log('NO_PAGE'); process.exit(1) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
const send = (method, params = {}) => new Promise((res, rej) => {
  const i = ++id
  pending.set(i, { res, rej })
  ws.send(JSON.stringify({ id: i, method, params }))
})
ws.onmessage = e => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) {
    if (m.error) pending.get(m.id).rej(new Error(m.error.message))
    else pending.get(m.id).res(m.result)
    pending.delete(m.id)
  }
}
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
console.log(JSON.stringify(r.result?.value ?? r.result ?? r, null, 1).slice(0, 3000))
ws.close()
