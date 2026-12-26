const fs = require('node:fs')
const { coreOrigin } = require('./security')
const { PREFERENCES } = require('../shared/theme')

const defaults = {
  core: 'https://core.blasto.dev', clientId: 'quick-desktop',
  repo: 'blastoinc/forge-desktop', theme: 'system', language: 'auto'
}

// GitHub renamed the default workflow repository. It answers the old name with a redirect, which
// http.js rejects, so settings and tokens saved under that name must resolve to the new one.
function currentRepo(repo) {
  return typeof repo === 'string' && repo.toLowerCase() === 'blastoinc/app-quick-desktop'
    ? 'blastoinc/forge-desktop' : repo
}

function validRepo(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_][a-z0-9_.-]{0,99}$/i.test(value)
}

function settings(raw) {
  const { core, clientId, repo, language, theme } = raw
  if (!coreOrigin(core) || !validRepo(repo) || typeof clientId !== 'string' || !/^[\w.-]{1,100}$/.test(clientId) ||
      !PREFERENCES.includes(theme) || !['en', 'es', 'auto'].includes(language)) throw new Error('settings')
  return { core: coreOrigin(core), clientId, repo: currentRepo(repo), language, theme }
}

function atomic(file, bytes) {
  fs.writeFileSync(file + '.tmp', bytes, { mode: 0o600 })
  fs.renameSync(file + '.tmp', file)
}

function createStore(file) {
  let state = defaults
  try { state = settings(JSON.parse(fs.readFileSync(file, 'utf8'))) }
  catch (error) {
    if (error.code !== 'ENOENT') fs.renameSync(file, file + '.broken-' + Date.now())
  }
  function save(patch) {
    const next = settings({ ...state, ...patch })
    atomic(file, JSON.stringify(next))
    state = next
  }
  return { get: () => state, save }
}

// Never persist a secret on Linux's unencrypted basic_text backend.
function createVault(file, safeStorage, platform = process.platform) {
  const secure = () => safeStorage.isEncryptionAvailable() &&
    (platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
  let memory
  function read() {
    if (memory !== undefined) return memory
    if (!secure()) return null
    try { return JSON.parse(safeStorage.decryptString(fs.readFileSync(file))) }
    catch { return null }
  }
  function save(value) {
    // Never restore a forgotten credential in this process if deleting the file fails.
    if (value === null) memory = null
    if (value && secure()) atomic(file, safeStorage.encryptString(JSON.stringify(value)))
    else fs.rmSync(file, { force: true })
    memory = value
  }
  return { read, save, secure }
}
module.exports = { defaults, currentRepo, validRepo, settings, createStore, createVault }
