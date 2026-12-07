// Open the providers page inside agent settings (click the LAST "Настройки" item).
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

// list every settings-shaped item so we can see the real labels
const labels = await evaluate(`[...document.querySelectorAll('button, [role="menuitem"], a, [role="tab"]')]
  .map(e => (e.textContent || '').trim()).filter(t => /Настройки|Провайд|Ключ/i.test(t)).slice(0, 20)`)
console.log('settings-like items:', JSON.stringify(labels))

// agent settings section first
await evaluate(`(() => {
  const el = [...document.querySelectorAll('button, [role="menuitem"], a')].find(e => (e.textContent || '').trim() === 'Настройки агента');
  if (el) el.click(); return !!el
})()`)
await sleep(2500)

// then the LAST item labelled exactly "Настройки" (the agent sub-page)
console.log('sub settings:', await evaluate(`(() => {
  const els = [...document.querySelectorAll('button, [role="menuitem"], a, [role="tab"]')]
    .filter(e => (e.textContent || '').trim() === 'Настройки');
  if (!els.length) return 'none';
  els[els.length - 1].click(); return els.length;
})()`))
await sleep(3500)

const prov = await evaluate(`(() => {
  const text = document.body.innerText
  return {
    banner: text.includes('Одна подписка и передовые модели'),
    old300: /300\\+/.test(text),
    link: [...document.querySelectorAll('a')].some(a => (a.getAttribute('href') || '').includes('subagent.bond')),
    apiKeysNav: text.includes('API-ключи'),
    intro: (text.match(/Подключите аккаунт[^\\n]*/) || [''])[0].slice(0, 90)
  }
})()`)
console.log('providers:', JSON.stringify(prov))
ws.close()
process.exit(0)
