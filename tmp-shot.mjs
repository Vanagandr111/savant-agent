// CDP screenshot: usage: node tmp-shot.mjs <port> <out.png> [click x,y] [click2 x,y]
import { writeFileSync } from 'node:fs'

const port = process.argv[2] || '9640'
const out = process.argv[3] || 'shot.png'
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
  if (m.id && pending.has(m.id)) { pending.get(m.id).res(m.result); pending.delete(m.id) }
}
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
await send('Page.enable')
const click = async (x, y) => {
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
for (let i = 4; i < process.argv.length; i += 3) {
  const [ax, ay] = [Number(process.argv[i]), Number(process.argv[i + 1])]
  if (!Number.isFinite(ax)) break
  await click(ax, ay)
  await sleep(Number(process.argv[i + 2] || 1500))
}
const shot = await send('Page.captureScreenshot', { format: 'png' })
writeFileSync(out, Buffer.from(shot.data, 'base64'))
console.log('saved', out)
ws.close()
