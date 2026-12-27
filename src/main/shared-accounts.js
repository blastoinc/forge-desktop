const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomBytes, createCipheriv, createDecipheriv } = require('node:crypto')

const SCHEMA_VERSION = 1
const TOKEN_FIELDS = ['accessToken', 'refreshToken', 'idToken', 'sessionCookie']
const PREFIX = 'enc:v1:'

function pathFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

function sharedAccountsPath({
  env = process.env, platform = process.platform, homedir = os.homedir()
} = {}) {
  const override = env.BLASTO_SHARED_ACCOUNTS_PATH
  if (typeof override === 'string' && override.trim()) {
    const value = override.trim()
    return value.endsWith('.json') ? value : path.join(value, 'shared-accounts.json')
  }
  const join = pathFor(platform).join
  if (platform === 'darwin') {
    return join(homedir, 'Library', 'Application Support', 'Blasto', 'shared-accounts.json')
  }
  if (platform === 'win32') {
    const root = env.APPDATA || join(homedir, 'AppData', 'Roaming')
    return join(root, 'Blasto', 'shared-accounts.json')
  }
  const root = env.XDG_CONFIG_HOME || join(homedir, '.config')
  return join(root, 'Blasto', 'shared-accounts.json')
}

function sharedDir(file) {
  return path.dirname(file)
}

function keyPath(file) {
  return path.join(sharedDir(file), 'shared-accounts.key')
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dir, 0o700) } catch {}
}

function atomicWrite(file, bytes, mode = 0o600) {
  const tmp = file + '.' + process.pid + '.' + randomBytes(8).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, bytes, { mode })
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, mode) } catch {}
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function withLock(file, action) {
  const lock = file + '.lock'
  ensureDir(sharedDir(file))
  const started = Date.now()
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
      break
    } catch (error) {
      // Windows reports EPERM while another app is removing the lock.
      if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error
      if (Date.now() - started > 8000) throw new Error('Shared accounts are busy')
      // A lock this old belongs to an app that stopped before it finished.
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { force: true }) } catch {}
      pause(25)
    }
  }
  try { return action() }
  finally { try { fs.rmSync(lock, { force: true }) } catch {} }
}

/** Reads the key file. Another Blasto app that starts for the first time may have created it but not filled it yet. */
function finishedKey(file) {
  const until = Math.min(Date.now(), fs.statSync(file).mtimeMs) + 5000
  let key = fs.readFileSync(file)
  while (key.length < 32 && Date.now() < until) {
    pause(20)
    key = fs.readFileSync(file)
  }
  return key
}

function loadKey(file) {
  const dir = sharedDir(file)
  ensureDir(dir)
  const target = keyPath(file)
  try {
    const existing = fs.readFileSync(target)
    if (existing.length === 32) {
      try { fs.chmodSync(target, 0o600) } catch {}
      return existing
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const created = randomBytes(32)
  try {
    fs.writeFileSync(target, created, { flag: 'wx', mode: 0o600 })
    return created
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const existing = finishedKey(target)
    if (existing.length !== 32) throw new Error('Invalid shared account key')
    return existing
  }
}

function encryptSecret(value, key) {
  if (value == null || value === '') return value ?? null
  if (typeof value !== 'string') return null
  if (value.startsWith(PREFIX)) return value
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return PREFIX + iv.toString('base64') + ':' + tag.toString('base64') + ':' + ciphertext.toString('base64')
}

function decryptSecret(value, key) {
  if (value == null || value === '') return value ?? null
  if (typeof value !== 'string') return null
  if (!value.startsWith(PREFIX)) return value
  const parts = value.slice(PREFIX.length).split(':')
  if (parts.length !== 3) return null
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[0], 'base64'))
    decipher.setAuthTag(Buffer.from(parts[1], 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(parts[2], 'base64')), decipher.final()]).toString('utf8')
  } catch { return null }
}

function emptyStore() {
  return { schemaVersion: SCHEMA_VERSION, activeAccountId: null, accounts: [], others: [], otherActiveId: null }
}

function iso(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string' && value && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString()
  return new Date().toISOString()
}

function text(value, max = 2048) {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : ''
}

function publicAccount(account) {
  if (!account) return null
  return {
    id: account.id,
    baseUrl: account.baseUrl,
    coreUrl: account.coreUrl,
    email: account.email,
    displayName: account.displayName,
    avatarUrl: account.avatarUrl || '',
    addedAt: account.addedAt,
    lastUsedAt: account.lastUsedAt
  }
}

function normalizeAccount(raw, key, decrypt) {
  if (!raw || typeof raw !== 'object') return null
  const baseUrl = text(raw.baseUrl, 2048)
  const coreUrl = text(raw.coreUrl, 2048) || baseUrl
  const email = text(raw.email, 320)
  const subject = text(raw.sub, 256) || email
  if (!baseUrl || !subject) return null
  const id = text(raw.id, 2400) || (baseUrl + '|' + subject)
  const tokens = raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {}
  const read = field => {
    const value = tokens[field]
    if (typeof value !== 'string' || !value) return null
    return decrypt ? decryptSecret(value, key) : value
  }
  // Keep the fields that only other Blasto apps know.
  const { tokens: _tokens, ...saved } = raw
  return {
    saved,
    id,
    baseUrl,
    coreUrl,
    email,
    displayName: text(raw.displayName, 200) || email || subject,
    avatarUrl: text(raw.avatarUrl, 2048),
    sub: text(raw.sub, 256) || subject,
    clientId: text(raw.clientId, 120),
    tokens: {
      accessToken: read('accessToken'),
      refreshToken: read('refreshToken'),
      idToken: read('idToken'),
      sessionCookie: read('sessionCookie'),
      expiresAt: tokens.expiresAt ?? null
    },
    addedAt: iso(raw.addedAt),
    lastUsedAt: iso(raw.lastUsedAt)
  }
}

function encodeAccount(account, key) {
  const tokens = {}
  for (const field of TOKEN_FIELDS) {
    if (account.tokens?.[field]) tokens[field] = encryptSecret(account.tokens[field], key)
  }
  if (account.tokens?.expiresAt != null) tokens.expiresAt = account.tokens.expiresAt
  const encoded = {
    ...account.saved,
    id: account.id,
    baseUrl: account.baseUrl,
    coreUrl: account.coreUrl,
    email: account.email,
    displayName: account.displayName,
    avatarUrl: account.avatarUrl || '',
    tokens,
    addedAt: account.addedAt,
    lastUsedAt: account.lastUsedAt
  }
  if (account.sub) encoded.sub = account.sub
  if (account.clientId) encoded.clientId = account.clientId
  return encoded
}

function parseStore(raw, key) {
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== SCHEMA_VERSION || !Array.isArray(raw.accounts)) {
    return emptyStore()
  }
  const accounts = [], others = []
  for (const item of raw.accounts) {
    const account = normalizeAccount(item, key, true)
    if (account?.tokens.accessToken) accounts.push(account)
    // Another Blasto app saved this one in a way that Forge cannot use, so it goes back unchanged.
    else if (text(item?.id, 2400)) others.push(item)
  }
  const chosen = list => list.some(account => account.id === raw.activeAccountId) ? raw.activeAccountId : null
  return { schemaVersion: SCHEMA_VERSION, activeAccountId: chosen(accounts), accounts, others, otherActiveId: chosen(others) }
}

function mostRecent(accounts) {
  return accounts.slice().sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt))[0] || null
}

function expiresAtMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return parsed
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return numeric
  }
  return 0
}

function sessionFromAccount(account, clientId) {
  if (!account?.tokens?.accessToken || !account.coreUrl) return null
  const issuer = account.coreUrl
  return {
    issuer,
    clientId: account.clientId || clientId,
    tokenUrl: issuer + '/token',
    logoutUrl: issuer + '/logout',
    sub: account.sub || account.email,
    access: account.tokens.accessToken,
    refresh: account.tokens.refreshToken || null,
    idToken: account.tokens.idToken || '',
    sessionCookie: account.tokens.sessionCookie || null,
    expires: expiresAtMs(account.tokens.expiresAt),
    email: account.email,
    displayName: account.displayName,
    avatarUrl: account.avatarUrl || '',
    accountId: account.id
  }
}

function accountFromSession(session, previous) {
  if (!session?.issuer || !session.access || !session.sub) return null
  const email = session.email || previous?.email || ''
  const subject = email || session.sub
  // A session restored from a saved account goes back to that account, so the app that added it gets the new tokens.
  const same = !!previous && previous.id === session.accountId
  return {
    id: same ? previous.id : session.issuer + '|' + subject,
    baseUrl: same ? previous.baseUrl : session.issuer,
    coreUrl: session.issuer,
    email,
    displayName: session.displayName || previous?.displayName || email || session.sub,
    avatarUrl: session.avatarUrl || previous?.avatarUrl || '',
    sub: session.sub,
    clientId: session.clientId,
    tokens: {
      accessToken: session.access,
      refreshToken: session.refresh || null,
      idToken: session.idToken || null,
      sessionCookie: session.sessionCookie || previous?.tokens?.sessionCookie || null,
      expiresAt: new Date(session.expires || Date.now()).toISOString()
    },
    addedAt: previous?.addedAt,
    lastUsedAt: new Date().toISOString()
  }
}

/** The saved account that a session came from. A session from a new sign-in has no account ID yet. */
function accountOf(session, list) {
  const known = list.filter(account => account.coreUrl === session.issuer)
  if (session.accountId) return known.find(account => account.id === session.accountId)
  return known.find(account => account.sub === session.sub || (!!session.email && account.email === session.email))
}

function createAccountVault(accounts, clientId) {
  return {
    read() {
      const account = accounts.active()
      // Core ties a refresh token to the app that received it, so keep the client saved with the account.
      return sessionFromAccount(account, typeof clientId === 'function' ? clientId() : clientId)
    },
    /** Tokens saved for this session by another Blasto app, undefined while there are none, null without the account. */
    newer(session) {
      try {
        const account = accountOf(session, accounts.peek().accounts)
        if (!account) return null
        const next = sessionFromAccount(account, session.clientId)
        if (!next?.refresh || next.refresh === session.refresh || !(next.expires > session.expires)) return undefined
        const { access, refresh, idToken, expires, clientId: owner } = next
        return { access, refresh, idToken, expires, clientId: owner }
      } catch { return undefined }
    },
    save(session, { ended, renewed = false } = {}) {
      if (!session) {
        // Another app may have made a different account active, so remove the one that this session used.
        const current = ended ? accountOf(ended, accounts.peek().accounts) : accounts.active()
        if (current) accounts.remove(current.id)
        return
      }
      const known = accounts.snapshot().accounts.filter(account => account.coreUrl === session.issuer)
      const previous = known.find(account => account.id === session.accountId) ||
        known.find(account => account.sub === session.sub || account.email === session.email)
      const next = accountFromSession(session, previous)
      // Renewing in the background must not undo an account switch made in another app.
      if (next) accounts.upsert(next, { activate: !renewed })
    },
    /** Tokens renewed for a session that is no longer open go back to its account, which stays inactive. */
    keep(session, spent) {
      try { accounts.renew(spent, session) } catch {}
    },
    secure: () => true
  }
}

function createSharedAccounts(file = sharedAccountsPath()) {
  let cache = emptyStore()
  let stamp = ''

  function readDisk() {
    const key = loadKey(file)
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      cache = parseStore(raw, key)
    } catch (error) {
      if (error.code !== 'ENOENT') cache = emptyStore()
      else cache = emptyStore()
    }
    stamp = JSON.stringify({
      activeAccountId: cache.activeAccountId,
      accounts: cache.accounts.map(account => account.id + ':' + account.lastUsedAt)
    })
    return cache
  }

  function writeDisk(next, { others = cache.others, otherActiveId = cache.otherActiveId } = {}) {
    const key = loadKey(file)
    const payload = {
      schemaVersion: SCHEMA_VERSION,
      activeAccountId: next.activeAccountId || otherActiveId,
      accounts: [
        ...next.accounts.map(account => encodeAccount(account, key)),
        ...others.filter(item => !next.accounts.some(account => account.id === item.id))
      ]
    }
    atomicWrite(file, JSON.stringify(payload, null, 2) + '\n')
    cache = parseStore(payload, key)
    stamp = JSON.stringify({
      activeAccountId: cache.activeAccountId,
      accounts: cache.accounts.map(account => account.id + ':' + account.lastUsedAt)
    })
    return cache
  }

  function snapshot() {
    return {
      schemaVersion: SCHEMA_VERSION,
      activeAccountId: cache.activeAccountId,
      accounts: cache.accounts.map(account => ({ ...account, tokens: { ...account.tokens } }))
    }
  }

  function load() {
    return readDisk()
  }

  function active() {
    const current = cache.accounts.find(account => account.id === cache.activeAccountId)
    return current || mostRecent(cache.accounts)
  }

  /** Reads the saved accounts without marking a change made by another app as seen. */
  function peek() {
    try { return parseStore(JSON.parse(fs.readFileSync(file, 'utf8')), loadKey(file)) }
    catch (error) {
      if (error.code === 'ENOENT') return emptyStore()
      throw error
    }
  }

  function mutate(action) {
    return withLock(file, () => {
      const before = stamp
      readDisk()
      const missed = stamp !== before
      const result = action()
      // This write also picked up a change from another app, so changed() still has to report it.
      if (missed) stamp = ''
      return result
    })
  }

  function upsert(account, { activate = true } = {}) {
    return mutate(() => {
      const now = new Date().toISOString()
      const nextAccount = {
        ...account,
        addedAt: account.addedAt || now,
        lastUsedAt: now,
        tokens: { ...account.tokens }
      }
      const accounts = cache.accounts.filter(item => item.id !== nextAccount.id)
      const previous = cache.accounts.find(item => item.id === nextAccount.id)
      if (previous) {
        nextAccount.addedAt = previous.addedAt
        nextAccount.saved = previous.saved
      }
      accounts.push(nextAccount)
      return writeDisk({
        schemaVersion: SCHEMA_VERSION,
        activeAccountId: activate ? nextAccount.id : cache.activeAccountId || (cache.otherActiveId ? null : nextAccount.id),
        accounts
      })
    })
  }

  /** Saves tokens renewed for an account that is no longer open. Skips one that was removed or already has other tokens. */
  function renew(spent, session) {
    return mutate(() => {
      const account = cache.accounts.find(item => spent && item.tokens.refreshToken === spent)
      if (!account) return null
      Object.assign(account.tokens, {
        accessToken: session.access, refreshToken: session.refresh, expiresAt: new Date(session.expires).toISOString(),
        ...(session.idToken && { idToken: session.idToken })
      })
      account.clientId = session.clientId
      return writeDisk(cache)
    })
  }

  function setActive(id) {
    return mutate(() => {
      const account = cache.accounts.find(item => item.id === id)
      if (!account) return snapshot()
      account.lastUsedAt = new Date().toISOString()
      return writeDisk({
        schemaVersion: SCHEMA_VERSION,
        activeAccountId: id,
        accounts: cache.accounts
      })
    })
  }

  function remove(id) {
    return mutate(() => {
      const accounts = cache.accounts.filter(item => item.id !== id)
      const nextActive = cache.activeAccountId === id ? (mostRecent(accounts)?.id || null) : cache.activeAccountId
      return writeDisk({ schemaVersion: SCHEMA_VERSION, activeAccountId: nextActive, accounts })
    })
  }

  function clear() {
    return mutate(() => writeDisk(emptyStore(), emptyStore()))
  }

  function changed() {
    const previous = stamp
    readDisk()
    return stamp !== previous
  }

  load()
  return {
    file, load, peek, snapshot, active, upsert, renew, setActive, remove, clear, changed,
    publicAccounts: () => cache.accounts.map(publicAccount),
    publicActive: () => publicAccount(active())
  }
}

module.exports = {
  SCHEMA_VERSION, TOKEN_FIELDS, sharedAccountsPath, sharedDir, keyPath,
  encryptSecret, decryptSecret, createSharedAccounts, createAccountVault,
  sessionFromAccount, accountFromSession, publicAccount
}
