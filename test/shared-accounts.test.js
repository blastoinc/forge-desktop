const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  sharedAccountsPath, createSharedAccounts, createAccountVault, encryptSecret, decryptSecret, keyPath
} = require('../src/main/shared-accounts')
const { normalizeBlastoUrl } = require('../src/shared/blasto-url')
const { temp } = require('./fixtures')

test('shared account paths follow the OS Blasto directory and the test override', () => {
  assert.equal(sharedAccountsPath({
    platform: 'darwin', homedir: '/Users/chris', env: {}
  }), path.posix.join('/Users/chris', 'Library', 'Application Support', 'Blasto', 'shared-accounts.json'))
  assert.equal(sharedAccountsPath({
    platform: 'win32', homedir: 'C:\\Users\\chris', env: { APPDATA: 'C:\\Users\\chris\\AppData\\Roaming' }
  }), path.win32.join('C:\\Users\\chris\\AppData\\Roaming', 'Blasto', 'shared-accounts.json'))
  assert.equal(sharedAccountsPath({
    platform: 'win32', homedir: 'C:\\Users\\chris', env: {}
  }), path.win32.join('C:\\Users\\chris', 'AppData', 'Roaming', 'Blasto', 'shared-accounts.json'))
  assert.equal(sharedAccountsPath({
    platform: 'linux', homedir: '/home/chris', env: {}
  }), path.posix.join('/home/chris', '.config', 'Blasto', 'shared-accounts.json'))
  assert.equal(sharedAccountsPath({
    platform: 'linux', homedir: '/home/chris', env: { XDG_CONFIG_HOME: '/tmp/xdg' }
  }), path.posix.join('/tmp/xdg', 'Blasto', 'shared-accounts.json'))
  assert.equal(sharedAccountsPath({
    env: { BLASTO_SHARED_ACCOUNTS_PATH: '/tmp/custom/shared-accounts.json' }
  }), '/tmp/custom/shared-accounts.json')
  assert.equal(sharedAccountsPath({
    env: { BLASTO_SHARED_ACCOUNTS_PATH: path.join('/tmp/custom') }
  }), path.join('/tmp/custom', 'shared-accounts.json'))
})

test('Blasto URLs normalize bare hosts to HTTPS and allow local HTTP', () => {
  assert.equal(normalizeBlastoUrl('core.example'), 'https://core.example')
  assert.equal(normalizeBlastoUrl('https://core.example/'), 'https://core.example')
  assert.equal(normalizeBlastoUrl('http://localhost:8080'), 'http://localhost:8080')
  assert.equal(normalizeBlastoUrl('http://127.0.0.1'), 'http://127.0.0.1')
  assert.equal(normalizeBlastoUrl('core.example:8443'), 'https://core.example:8443')
  assert.equal(normalizeBlastoUrl('localhost:8080'), 'https://localhost:8080')
  assert.equal(normalizeBlastoUrl('127.0.0.1:8080'), 'https://127.0.0.1:8080')
  for (const bad of ['', 'http://core.example', 'https://core.example/path', 'javascript:alert(1)', 'https://user@core.example']) {
    assert.equal(normalizeBlastoUrl(bad), null)
  }
})

test('shared accounts encrypt tokens, keep private modes and restore the active account', t => {
  const dir = temp(t)
  const file = path.join(dir, 'Blasto', 'shared-accounts.json')
  const store = createSharedAccounts(file)
  const access = 'access-token-value'
  const refresh = 'refresh-token-value'
  store.upsert({
    id: 'https://core.example|chris@example.com',
    baseUrl: 'https://core.example',
    coreUrl: 'https://core.example',
    email: 'chris@example.com',
    displayName: 'Chris',
    avatarUrl: '',
    sub: 'chris',
    clientId: 'quick-desktop',
    tokens: { accessToken: access, refreshToken: refresh, idToken: 'id-token-value', expiresAt: '2030-01-01T00:00:00.000Z' }
  })
  const disk = fs.readFileSync(file, 'utf8')
  const parsed = JSON.parse(disk)
  assert.equal(parsed.schemaVersion, 1)
  assert.equal(parsed.activeAccountId, 'https://core.example|chris@example.com')
  assert.equal(parsed.accounts[0].tokens.accessToken.startsWith('enc:v1:'), true)
  assert.ok(!disk.includes(access) && !disk.includes(refresh) && !disk.includes('id-token-value'))
  if (process.platform === 'win32') {
    assert.equal(fs.existsSync(path.dirname(file)), true)
    assert.equal(fs.existsSync(file), true)
    assert.equal(fs.existsSync(keyPath(file)), true)
  } else {
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(fs.statSync(keyPath(file)).mode & 0o777, 0o600)
  }
  const key = fs.readFileSync(keyPath(file))
  assert.equal(key.length, 32)
  const again = createSharedAccounts(file)
  assert.equal(again.active().tokens.accessToken, access)
  const vault = createAccountVault(again, 'quick-desktop')
  assert.equal(vault.read().access, access)
  const encoded = encryptSecret('secret', key)
  assert.match(encoded, /^enc:v1:[^:]+:[^:]+:[^:]+$/)
  assert.equal(decryptSecret(encoded, key), 'secret')
})

test('account switching updates activeAccountId and sign-out can keep the other account', t => {
  const file = path.join(temp(t), 'shared-accounts.json')
  const store = createSharedAccounts(file)
  const make = (email, used) => ({
    id: 'https://core.example|' + email,
    baseUrl: 'https://core.example', coreUrl: 'https://core.example',
    email, displayName: email, avatarUrl: '', sub: email, clientId: 'quick-desktop',
    tokens: { accessToken: email + '-token', refreshToken: email + '-refresh', expiresAt: used }
  })
  store.upsert(make('one@example.com', '2030-01-01T00:00:00.000Z'))
  store.upsert(make('two@example.com', '2030-01-02T00:00:00.000Z'))
  store.setActive('https://core.example|one@example.com')
  assert.equal(store.snapshot().activeAccountId, 'https://core.example|one@example.com')
  store.remove('https://core.example|one@example.com')
  assert.equal(store.active().email, 'two@example.com')
  store.clear()
  assert.equal(store.snapshot().accounts.length, 0)
  assert.equal(store.snapshot().activeAccountId, null)
})

test('shared account writers merge against the latest disk state', t => {
  const file = path.join(temp(t), 'shared-accounts.json')
  const first = createSharedAccounts(file)
  const second = createSharedAccounts(file)
  const make = email => ({
    id: 'https://core.example|' + email,
    baseUrl: 'https://core.example', coreUrl: 'https://core.example',
    email, displayName: email, avatarUrl: '', sub: email, clientId: 'quick-desktop',
    tokens: { accessToken: email + '-token', sessionCookie: email + '-cookie', expiresAt: Date.now() + 60000 }
  })
  first.upsert(make('one@example.com'))
  second.upsert(make('two@example.com'))
  const merged = createSharedAccounts(file)
  assert.deepEqual(merged.snapshot().accounts.map(account => account.email).sort(), ['one@example.com', 'two@example.com'])
  const vault = createAccountVault(merged, 'quick-desktop')
  const session = vault.read()
  vault.save({ ...session, access: 'rotated-token', expires: Date.now() + 120000 })
  assert.equal(createSharedAccounts(file).active().tokens.sessionCookie, merged.active().email + '-cookie')
})

test('accounts from other Blasto apps survive a change made in Forge', t => {
  const file = path.join(temp(t), 'shared-accounts.json')
  const store = createSharedAccounts(file)
  const vault = createAccountVault(store, 'quick-desktop')
  const core = 'https://core.example'
  const bots = {
    id: 'https://bots.example|ada@example.test', baseUrl: 'https://bots.example', coreUrl: core, email: 'ada@example.test',
    displayName: 'Ada', sub: 'user-1', clientId: 'bots-desktop',
    tokens: { accessToken: 'one', refreshToken: 'refresh-one', expiresAt: new Date(0).toISOString() }
  }
  store.upsert(bots)
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'))
  disk.accounts[0].surface = 'desktop'
  const node = { id: 'node|ada', baseUrl: 'http://core.lan', tokens: { sessionCookie: 'enc:v1:a:b:c' } }
  disk.accounts.push(node)
  fs.writeFileSync(file, JSON.stringify(disk))
  store.load()
  const session = vault.read()
  // Core accepts the refresh token only from the app that received it.
  assert.equal(session.clientId, 'bots-desktop')
  assert.equal(vault.newer(session), undefined)
  vault.save({ ...session, access: 'two', refresh: 'refresh-two', expires: Date.now() + 300000 })
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved.accounts.length, 2)
  assert.deepEqual(saved.accounts.find(account => account.id === node.id), node)
  const kept = saved.accounts.find(account => account.id === bots.id)
  assert.equal(kept.surface, 'desktop')
  assert.equal(kept.baseUrl, bots.baseUrl)
  assert.equal(kept.clientId, 'bots-desktop')
  assert.equal(vault.newer(session).refresh, 'refresh-two')
  store.remove(bots.id)
  assert.equal(vault.newer(session), null)
})

test('a session keeps to its own account after another app switches accounts', t => {
  const file = path.join(temp(t), 'shared-accounts.json')
  const forge = createSharedAccounts(file)
  const other = createSharedAccounts(file)
  const vault = createAccountVault(forge, 'quick-desktop')
  const make = name => ({
    id: 'https://core.example|' + name, baseUrl: 'https://core.example', coreUrl: 'https://core.example',
    email: name, displayName: name, sub: name, clientId: 'quick-desktop',
    tokens: { accessToken: name + '-one', refreshToken: name + '-refresh', expiresAt: new Date(0).toISOString() }
  })
  const ada = make('ada@example.test'), bob = make('bob@example.test')
  forge.upsert(bob)
  forge.upsert(ada)
  const session = vault.read()
  assert.equal(session.accountId, ada.id)
  other.load()
  other.setActive(bob.id)
  assert.equal(vault.newer(session), undefined)
  vault.save({ ...session, access: 'two', refresh: 'refresh-two', expires: Date.now() + 300000 }, { renewed: true })
  assert.equal(createSharedAccounts(file).snapshot().activeAccountId, bob.id)
  // Forge still notices the switch, once.
  assert.equal(forge.changed(), true)
  assert.equal(forge.changed(), false)
  vault.save(null, { ended: session })
  assert.deepEqual(createSharedAccounts(file).snapshot().accounts.map(account => account.id), [bob.id])
})

test('Forge clears a shared account lock left by a stopped app', t => {
  const file = path.join(temp(t), 'shared-accounts.json')
  const store = createSharedAccounts(file)
  fs.writeFileSync(file + '.lock', '')
  const old = new Date(Date.now() - 60000)
  fs.utimesSync(file + '.lock', old, old)
  store.clear()
  assert.equal(fs.existsSync(file + '.lock'), false)
})

test('a key file that another app is still writing is waited for, but not one it abandoned', t => {
  const dir = temp(t)
  const file = path.join(dir, 'shared-accounts.json'), keyFile = path.join(dir, 'shared-accounts.key')
  const account = {
    baseUrl: 'https://one.example.test', coreUrl: 'https://core.example.test', email: 'ada@example.test', sub: 'ada',
    subject: 'ada', id: 'https://one.example.test|ada@example.test', tokens: { accessToken: 'one', refreshToken: 'two', expiresAt: Date.now() }
  }
  const key = require('node:crypto').randomBytes(32)
  fs.writeFileSync(keyFile, '')
  const writer = require('node:child_process').spawn(process.execPath,
    ['-e', "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], Buffer.from(process.argv[2], 'hex')), 100)",
      keyFile, key.toString('hex')])
  t.after(() => writer.kill())
  createSharedAccounts(file).upsert(account)
  assert.deepEqual(fs.readFileSync(keyFile), key)
  assert.equal(createSharedAccounts(file).active().tokens.accessToken, 'one')
  fs.writeFileSync(keyFile, '')
  const old = new Date(Date.now() - 60000)
  fs.utimesSync(keyFile, old, old)
  const started = Date.now()
  assert.throws(() => createSharedAccounts(file).upsert(account))
  assert.ok(Date.now() - started < 4000)
})

test('tokens renewed for an account that is no longer open are saved without opening it', t => {
  const file = path.join(temp(t), 'shared-accounts.json')
  const store = createSharedAccounts(file)
  const make = name => ({
    id: 'https://one.example.test|' + name, baseUrl: 'https://one.example.test', coreUrl: 'https://core.example.test', email: name,
    displayName: name, avatarUrl: '', sub: name, subject: name, clientId: 'first-app',
    tokens: { accessToken: name + '-access', refreshToken: name + '-refresh', expiresAt: new Date(1000).toISOString() }
  })
  store.upsert(make('ada@example.test'))
  store.upsert(make('bob@example.test'))
  const read = () => {
    const fresh = createSharedAccounts(file)
    return [fresh.active().email, fresh.snapshot().accounts.find(account => account.email === 'ada@example.test')]
  }
  const renewed = { access: 'new', refresh: 'next', idToken: 'id', expires: Date.now() + 300000, clientId: 'second-app' }
  store.renew('unknown', renewed)
  store.renew(null, renewed)
  assert.equal(read()[1].tokens.accessToken, 'ada@example.test-access')
  store.renew('ada@example.test-refresh', renewed)
  const [active, ada] = read()
  assert.equal(active, 'bob@example.test')
  assert.deepEqual([ada.tokens.accessToken, ada.tokens.refreshToken, ada.tokens.idToken, ada.clientId], ['new', 'next', 'id', 'second-app'])
  // Newer tokens and a removed account both stay as they are.
  store.renew('ada@example.test-refresh', { ...renewed, access: 'late' })
  assert.equal(read()[1].tokens.accessToken, 'new')
  store.remove(ada.id)
  store.renew('next', renewed)
  assert.equal(read()[1], undefined)
})
