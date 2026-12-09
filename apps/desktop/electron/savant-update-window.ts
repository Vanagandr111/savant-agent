// savant-update-window.ts — the single window an update runs behind.
//
// The updater used to work in the background: a silent 165 MB download, a
// PowerShell swap nobody could see, and a dialog that reported the version
// this process booted with instead of the one on disk. One modal window with
// real phases replaces all of it — the user sees what is happening and cannot
// click anything that would race the install.

import { BrowserWindow } from 'electron'

export interface UpdateProgressWindow {
  /** Move the bar to `percent` (0-100) and show `label`. */
  show(label: string, percent?: number): void
  /** Close the window; safe to call more than once. */
  close(): void
}

const PAGE = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:#0A0908;color:#F1EDE4;
    font:14px/1.45 "Segoe UI",system-ui,sans-serif;overflow:hidden;
    -webkit-user-select:none;user-select:none}
  .wrap{height:100%;display:flex;flex-direction:column;justify-content:center;
    padding:0 28px;box-sizing:border-box}
  .brand{color:#D4B36A;font-size:15px;letter-spacing:.14em;text-transform:uppercase;
    margin-bottom:6px}
  .title{font-size:17px;font-weight:600;margin-bottom:16px}
  .bar{height:8px;background:#1A1713;border:1px solid #2A2620;border-radius:99px;
    overflow:hidden}
  .fill{height:100%;width:0;background:linear-gradient(90deg,#8f7433,#D4B36A);
    transition:width .25s ease}
  .label{margin-top:12px;color:#9A9285;font-size:13px;min-height:18px}
  .pct{margin-top:4px;color:#F1EDE4;font-size:13px;font-variant-numeric:tabular-nums}
</style></head><body>
  <div class="wrap">
    <div class="brand">Savant</div>
    <div class="title">Обновление</div>
    <div class="bar"><div class="fill" id="fill"></div></div>
    <div class="label" id="label">Подготовка…</div>
    <div class="pct" id="pct"></div>
  </div>
  <script>
    window.__set = function (label, percent) {
      document.getElementById('label').textContent = label
      var fill = document.getElementById('fill')
      var pct = document.getElementById('pct')
      if (percent === undefined || percent === null || isNaN(percent)) {
        fill.style.width = '100%'
        fill.style.opacity = '.55'
        pct.textContent = ''
      } else {
        fill.style.opacity = '1'
        fill.style.width = Math.max(0, Math.min(100, percent)) + '%'
        pct.textContent = Math.round(percent) + ' %'
      }
    }
    document.title = 'Savant — обновление'
  </script>
</body></html>`

/**
 * Open the update window over the app and return its controls.
 *
 * The window is frame-less, always on top of its parent and has no close
 * button: an update that the user can dismiss mid-flight is an update that
 * leaves a half-written install behind.
 */
export function openUpdateProgressWindow(): UpdateProgressWindow {
  const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? undefined
  const win = new BrowserWindow({
    width: 440,
    height: 240,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    frame: false,
    show: false,
    backgroundColor: '#0A0908',
    ...(parent ? { parent, modal: true } : {}),
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  })
  win.setMenuBarVisibility(false)
  win.setAlwaysOnTop(true)
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`)

  let closed = false
  const push = (label: string, percent?: number): void => {
    if (closed || win.isDestroyed()) return
    const call = `window.__set(${JSON.stringify(label)}, ${
      percent === undefined || Number.isNaN(percent) ? 'null' : String(percent)
    })`
    void win.webContents.executeJavaScript(call).catch(() => {})
  }

  // The window must exist before the first paint, or the first phase lands
  // on a blank page and the user sees nothing until the next one.
  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show()
    push('Подготовка…')
  })

  return {
    show: push,
    close: () => {
      if (closed) return
      closed = true
      if (!win.isDestroyed()) win.close()
    },
  }
}
