const { normalizeBlastoUrl } = require('../shared/blasto-url')

const preferences = Object.freeze({
  contextIsolation: true, nodeIntegration: false, sandbox: true,
  webSecurity: true, spellcheck: true, webviewTag: false, navigateOnDragDrop: false
})

function coreOrigin(value) {
  if (typeof value !== 'string') return null
  const origin = normalizeBlastoUrl(value)
  if (!origin) return null
  const trimmed = value.trim()
  return trimmed === origin || trimmed === origin + '/' ? origin : null
}

function external(value, origin) {
  const pinned = coreOrigin(origin)
  if (!pinned || typeof value !== 'string' || /[\s\\#]/.test(value)) return null
  try {
    const url = new URL(value)
    const localHttp = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
    if (url.origin === pinned && (url.protocol === 'https:' || localHttp) && !url.username && !url.password &&
        url.pathname === '/authorize' && value.startsWith(pinned + '/authorize?')) return url.href
  } catch {}
  return null
}

function githubDevice(value) {
  if (typeof value !== 'string' || /[\s\\#]/.test(value)) return null
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password &&
        url.pathname === '/login/device') return url.href
  } catch {}
  return null
}

function guard(contents) {
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    contents.on(name, event => event.preventDefault())
  }
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
}

function trustedSender(event, contents, page) {
  return !!contents && !contents.isDestroyed() && event.sender === contents &&
    !!event.senderFrame && event.senderFrame === contents.mainFrame && event.senderFrame.url === page
}

module.exports = { preferences, coreOrigin, external, githubDevice, guard, trustedSender, normalizeBlastoUrl }
