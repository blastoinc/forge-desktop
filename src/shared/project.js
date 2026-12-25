const TARGETS = Object.freeze({
  'x86_64-pc-windows-msvc': { runner: 'windows-latest', platform: 'win32', asset: 'win32-x64.zip', label: 'windows' },
  'aarch64-apple-darwin': { runner: 'macos-latest', platform: 'darwin', asset: 'darwin-arm64.tar.gz', label: 'mac' },
  'x86_64-unknown-linux-gnu': { runner: 'ubuntu-latest', platform: 'linux', asset: 'linux-x64.tar.gz', label: 'linux' }
})
const VERSION = '0.7.0'
const SIGNER = 'Blasto Inc.'
// Leave space for the other dispatch inputs within the GitHub payload limit.
const MAX_BYTES = 45000
const MAX_FILES = 64
const MAIN = 'src/main.blasto'
const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i
const invalid = () => { throw new Error('invalidProject') }

function slug(value) {
  if (typeof value !== 'string') return 'quick-app'
  const name = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48).replace(/^-|-$/g, '')
  return !name || reserved.test(name) ? 'quick-app' : name
}

function validateOptions({ name, type, targets, version = VERSION, sign }) {
  if (!name || slug(name) !== name || !['cli', 'desktop'].includes(type) || typeof sign !== 'boolean' ||
      typeof version !== 'string' || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ||
      !Array.isArray(targets) || !targets.length || targets.length > 3 || new Set(targets).size !== targets.length ||
      targets.some(t => typeof t !== 'string' || !Object.hasOwn(TARGETS, t))) invalid()
  return { name, type, targets, version, sign }
}

function validatePath(path) {
  if (typeof path !== 'string' || path.length > 160) invalid()
  if (path === 'blasto.toml') return path
  const parts = path.split('/')
  if (parts.length > 8 || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.blasto$/.test(parts.pop()) ||
      parts.some(part => !/^[a-zA-Z0-9_-]+$/.test(part)) || path.split('/').some(p => reserved.test(p))) invalid()
  return path
}

function validateManifest(content) {
  // Only the desktop and the unsigned runner jobs handle project sources.
  const { parse } = require('smol-toml')
  let manifest
  try { manifest = parse(content, { unsafeKeyBehaviour: 'throw' }) }
  catch { invalid() }

  // Dotted keys, inline tables and arrays of tables can all declare entry points.
  const tables = [manifest]
  while (tables.length) {
    for (const [key, value] of Object.entries(tables.pop())) {
      if (/^(entry([-_]?point)?|main)$/i.test(key) && value !== MAIN) invalid()
      if (/^bin$/i.test(key)) {
        const bins = Array.isArray(value) ? value : [value]
        if (!bins.length || bins.some(bin => (typeof bin === 'string' ? bin : bin.path) !== MAIN)) invalid()
      }
      if (typeof value === 'object') tables.push(value)
    }
  }
}

function validateFiles(input) {
  if (!input || typeof input !== 'object' || Object.keys(input).length > MAX_FILES) invalid()
  const entries = Array.isArray(input) ? input : Object.entries(input).map(([path, content]) => ({ path, content }))
  if (entries.length > MAX_FILES || entries.length < 2) invalid()
  const seen = new Set()
  const files = entries.map(item => {
    const path = validatePath(item?.path)
    const { content } = item
    if (seen.has(path.toLowerCase()) || typeof content !== 'string' || content.length > MAX_BYTES ||
        !content.trim() || /[\0\u2014]/u.test(content) || !content.isWellFormed()) invalid()
    seen.add(path.toLowerCase())
    return { path, content }
  })
  const manifest = files.find(f => f.path === 'blasto.toml')
  if (!manifest || !files.some(f => f.path === MAIN) ||
      Buffer.byteLength(JSON.stringify({ files })) > MAX_BYTES) invalid()
  validateManifest(manifest.content)
  return files
}

function encodePayload(files) {
  return Buffer.from(JSON.stringify({ files: validateFiles(files) })).toString('base64')
}

function decodePayload(payload) {
  if (typeof payload !== 'string' || payload.length > MAX_BYTES * 4 / 3) invalid()
  const bytes = Buffer.from(payload, 'base64')
  if (bytes.toString('base64') !== payload) invalid()
  const parsed = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes))
  return validateFiles(parsed?.files)
}

function filename(name, target) {
  return name + (TARGETS[target].platform === 'win32' ? '.exe' : '')
}

module.exports = {
  TARGETS, VERSION, SIGNER, MAX_BYTES, MAX_FILES, slug, validatePath, validateFiles,
  validateOptions, encodePayload, decodePayload, filename
}
