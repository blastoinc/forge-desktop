const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { pipeline } = require('node:stream/promises')
const { openPromise } = require('yauzl')
const { HttpError } = require('./http')

const MAX_BINARY = 128 * 1024 * 1024

async function archiveResponse({ url, token, request = fetch, signal }) {
  if (!/^https:\/\/api\.github\.com\/repos\/[\w-]+\/[\w.-]+\/actions\/artifacts\/\d+\/zip$/.test(url)) {
    throw new Error('invalidArchive')
  }
  const timeout = AbortSignal.timeout(180000)
  const options = { redirect: 'manual', credentials: 'omit', signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
  let response = await request(url, { ...options, headers: {
    Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json'
  } })
  if (response.status === 302) {
    await response.body?.cancel()
    const location = new URL(response.headers.get('location'))
    if (location.protocol !== 'https:' || location.username || location.password || location.port ||
        !['.blob.core.windows.net', '.githubusercontent.com'].some(suffix => location.hostname.endsWith(suffix))) {
      throw new Error('invalidArchive')
    }
    // GitHub redirects to a temporary signed URL. Never forward the Authorization header.
    response = await request(location, options)
  }
  if (response.status !== 200 || !response.body) throw new HttpError(response.status)
  return response
}

// Only stream the exact requested entry. Archive names never become filesystem paths.
async function withEntry(source, directory, name, limit, consume, progress = () => {}) {
  const response = await archiveResponse(source)
  const archive = path.join(directory, 'artifact.zip')
  const total = Number(response.headers.get('content-length'))
  const maxArchive = limit + 1024 * 1024
  let received = 0, last = -1
  await pipeline(response.body, async function* (chunks) {
    for await (const chunk of chunks) {
      received += chunk.length
      if (received > maxArchive) throw new Error('invalidArchive')
      const percent = Math.min(99, Math.floor(received * 100 / (total || limit)))
      if (percent !== last) progress(percent)
      last = percent
      yield chunk
    }
  }, fs.createWriteStream(archive, { flags: 'wx', mode: 0o600 }))
  const zip = await openPromise(archive, { strictFileNames: true, autoClose: false })
  try {
    let result, found = false
    if (zip.entryCount > 16) throw new Error('invalidArchive')
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName !== name) continue
      if (found || entry.isEncrypted() || entry.uncompressedSize > limit ||
          ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000) throw new Error('invalidArchive')
      found = true
      result = await consume(await zip.openReadStreamPromise(entry))
    }
    if (!found) throw new Error('invalidArchive')
    return result
  } finally { zip.close() }
}

async function readManifest(source) {
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'quick-manifest-'))
  try {
    return await withEntry(source, temp, 'build-manifest.json', 16384, async stream => {
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    })
  } finally { await fs.promises.rm(temp, { recursive: true, force: true }) }
}

async function verifyToFile(stream, destination, { sha256, size }) {
  const hash = createHash('sha256')
  let written = 0
  await pipeline(stream, async function* (chunks) {
    for await (const chunk of chunks) {
      written += chunk.length
      if (written > size) throw new Error('checksumFailed')
      hash.update(chunk)
      yield chunk
    }
  }, fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 }))
  if (written !== size || hash.digest('hex') !== sha256) throw new Error('checksumFailed')
}

async function download(source, directory, progress = () => {}) {
  const { filename, size } = source.manifest
  if (!/^[a-z0-9-]{1,48}(\.exe)?$/.test(filename) || !Number.isSafeInteger(size) || size < 1 || size > MAX_BINARY) {
    throw new Error('invalidArchive')
  }
  await fs.promises.mkdir(directory, { recursive: true })
  const temp = await fs.promises.mkdtemp(path.join(directory, '.blasto-'))
  const partial = path.join(temp, 'download.part')
  try {
    await withEntry(source, temp, filename, size, stream => verifyToFile(stream, partial, source.manifest), progress)
    source.signal?.throwIfAborted()
    await fs.promises.chmod(partial, 0o700)
    const { name, ext } = path.parse(filename)
    for (let i = 0; i < 1000; i++) {
      const dest = path.join(directory, name + (i ? ` (${i})` : '') + ext)
      try {
        // Publish verified bytes atomically without overwriting an existing download.
        await fs.promises.link(partial, dest)
        progress(100)
        return dest
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    throw new Error('downloadFailed')
  } finally { await fs.promises.rm(temp, { recursive: true, force: true }) }
}

module.exports = { MAX_BINARY, readManifest, download }
