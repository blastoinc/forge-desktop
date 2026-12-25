// Keep response bodies and request details out of errors crossing IPC.
class HttpError extends Error {
  constructor(status) {
    super('Request failed')
    this.status = status
  }
}

async function json(url, options = {}, request = fetch, limit = 2 * 1024 * 1024) {
  const response = await request(url, {
    ...options, cache: 'no-store', redirect: 'error', credentials: 'omit',
    signal: options.signal || AbortSignal.timeout(30000)
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new HttpError(response.status)
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body || []) {
    size += chunk.length
    if (size > limit) throw new Error('Response too large')
    chunks.push(chunk)
  }
  return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
}

module.exports = { HttpError, json }
