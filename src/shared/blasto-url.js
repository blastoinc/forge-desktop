function normalizeBlastoUrl(value) {
  if (typeof value !== 'string') return null
  let raw = value.trim()
  if (!raw || raw.length > 2048 || /[\s\\]/.test(raw)) return null
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) raw = 'https://' + raw
  try {
    const url = new URL(raw)
    if (url.username || url.password || url.search || url.hash) return null
    if (url.pathname && url.pathname !== '/') return null
    const host = url.hostname.toLowerCase()
    if (!host) return null
    const local = host === 'localhost' || host === '127.0.0.1'
    if (url.protocol === 'https:') return url.origin
    if (url.protocol === 'http:' && local) return url.origin
    return null
  } catch { return null }
}

function hostLabel(value) {
  const origin = normalizeBlastoUrl(value)
  if (!origin) return ''
  try { return new URL(origin).host } catch { return '' }
}

module.exports = { normalizeBlastoUrl, hostLabel }
