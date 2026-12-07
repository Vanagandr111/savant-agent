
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
console.log('providers nav:', await evaluate(`(() => {
  const el = [...document.querySelectorAll('button, [role="menuitem"], a, [role="tab"]')]
    .find(e => (e.textContent || '').trim() === 'Провайдеры и ключи');
  if (!el) return false; el.click(); return true
})()`))
await sleep(3500)
const prov = await evaluate(`(() => {
  const text = document.body.innerText
  return {
    banner: text.includes('Одна подписка и передовые модели'),
    old300: /300\+/.test(text),
    link: [...document.querySelectorAll('a')].some(a => (a.getAttribute('href') || '').includes('subagent.bond')),
    apiKeysNav: text.includes('API-ключи'),
    subagentMentions: (text.match(/subagent\.bond/g) || []).length
  }
})()`)
console.log('providers view:', JSON.stringify(prov))
ws.close()
process.exit(0)

