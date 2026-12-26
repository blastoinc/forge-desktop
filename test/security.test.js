const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
const { randomBytes } = require('node:crypto')
const { preferences, coreOrigin, external, githubDevice, guard, trustedSender } = require('../src/main/security')
const { createStore, createVault, settings, defaults } = require('../src/main/store')
const { controller } = require('../src/main/controller')
const { updates } = require('../src/main/updater')

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quick-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('only the configured HTTPS authorize endpoint can open externally', () => {
  const core = 'https://core.example'
  const url = core + '/authorize?response_type=code'
  assert.equal(coreOrigin(core + '/'), core)
  assert.equal(coreOrigin('http://localhost:8080'), 'http://localhost:8080')
  assert.equal(coreOrigin('http://127.0.0.1'), 'http://127.0.0.1')
  assert.equal(external(url, core), url)
  assert.equal(external('http://localhost:8080/authorize?response_type=code', 'http://localhost:8080'),
    'http://localhost:8080/authorize?response_type=code')
  for (const bad of ['http://core.example', 'https://@core.example', 'https://user@core.example',
    core + '/path', core + '?a', core + '#', core + '\\', 'file:///etc', 'javascript:void(0)', null]) {
    assert.equal(coreOrigin(bad), null)
  }
  for (const bad of [url + '#x', core + '/other', 'https://core.example.evil/authorize?x',
    core + '/path/../authorize?x', 'mailto:hello', 'file:///tmp/x']) assert.equal(external(bad, core), null)
  const device = 'https://github.com/login/device'
  assert.equal(githubDevice(device), device)
  assert.equal(githubDevice(device + '?user_code=ABCD-EFGH'), device + '?user_code=ABCD-EFGH')
  for (const bad of [device + '#x', 'http://github.com/login/device', 'https://github.com/login/oauth/authorize',
    'https://github.com.evil/login/device', 'https://github.com/login/device/../oauth', null]) {
    assert.equal(githubDevice(bad), null)
  }
})

test('local renderer is sandboxed, has CSP, denies navigation and requires a trusted main frame', () => {
  assert.ok(preferences.sandbox && preferences.contextIsolation && preferences.webSecurity)
  assert.equal(preferences.nodeIntegration, false)
  assert.equal(preferences.webviewTag, false)
  const html = fs.readFileSync('src/renderer/index.html', 'utf8')
  for (const rule of ["default-src 'none'", "connect-src 'none'", "script-src 'self'", "form-action 'none'"]) assert.ok(html.includes(rule))
  assert.doesNotMatch(html, /unsafe-eval|unsafe-inline|https?:\/\/(?!www.w3.org)/)
  assert.doesNotMatch(fs.readFileSync('src/renderer/app.js', 'utf8'), /innerHTML|eval\(|require\(|fetch\(/)
  const page = 'file:///app/index.html'
  const mainFrame = { url: page }
  const contents = Object.assign(new EventEmitter(), { mainFrame, isDestroyed: () => false, setWindowOpenHandler(fn) { this.open = fn } })
  guard(contents)
  assert.deepEqual(contents.open({ url: page }), { action: 'deny' })
  for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    let denied = false
    contents.emit(event, { preventDefault() { denied = true } })
    assert.equal(denied, true)
  }
  const event = { sender: contents, senderFrame: mainFrame }
  assert.equal(trustedSender(event, contents, page), true)
  assert.equal(trustedSender({ ...event, senderFrame: { url: page } }, contents, page), false)
  assert.equal(trustedSender({ ...event, sender: {} }, contents, page), false)
  assert.equal(trustedSender(event, contents, 'file:///wrong'), false)
})

test('persistence only keeps validated public settings and secrets require OS-backed encryption', t => {
  const root = temp(t)
  const file = path.join(root, 'settings.json')
  const key = randomBytes(24).toString('hex')
  const store = createStore(file)
  store.save({ token: key, language: 'es' })
  assert.deepEqual(createStore(file).get(), { ...defaults, language: 'es' })
  assert.ok(!fs.readFileSync(file, 'utf8').includes(key))
  assert.deepEqual(settings({ ...defaults, core: 'https://evil.example', clientId: 'other' }), defaults)
  assert.equal(settings({ ...defaults, lastBlastoUrl: 'core.example' }).lastBlastoUrl, 'https://core.example')
  assert.equal(settings({ ...defaults, lastBlastoUrl: 'http://localhost:7474' }).core, 'http://localhost:7474')
  assert.equal(settings({ ...defaults, lastBlastoUrl: 'http://core.example' }).lastBlastoUrl, '')
  const { repo, theme, language, lastBlastoUrl } = { ...defaults, theme: 'dark', lastBlastoUrl: 'https://core.example' }
  const kept = { repo, language, theme, lastBlastoUrl }
  for (const old of [{ core: 'https://old.example', clientId: 'other' }, { core: '' }, { clientId: 'other' }]) {
    fs.writeFileSync(file, JSON.stringify({ ...kept, ...old }))
    assert.equal(createStore(file).get().core, 'https://core.example')
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), kept)
  }
  for (const patch of [{ repo: 'x/../a' }, { theme: 'custom' }]) {
    assert.throws(() => settings({ ...defaults, ...patch }))
  }
  let sealed
  const storage = {
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: value => { sealed = value; return Buffer.from('opaque') },
    decryptString: () => sealed
  }
  const vaultFile = path.join(root, 'github.bin')
  const open = () => createVault(vaultFile, storage, 'linux')
  open().save({ key })
  assert.ok(open().read().key === key)
  assert.equal(fs.readFileSync(vaultFile, 'utf8'), 'opaque')
  storage.getSelectedStorageBackend = () => 'basic_text'
  const memory = open()
  memory.save({ key })
  assert.ok(memory.read().key === key)
  assert.equal(fs.existsSync(vaultFile), false)
  assert.equal(open().read(), null)
  storage.isEncryptionAvailable = () => false
  memory.save(null)
  assert.equal(memory.read(), null)
})

test('a failed vault deletion still discards the in-memory credential', t => {
  const file = path.join(temp(t), 'core.bin')
  const vault = createVault(file, { isEncryptionAvailable: () => false })
  vault.save({ access: randomBytes(24).toString('hex') })
  fs.mkdirSync(file)
  assert.throws(() => vault.save(null))
  assert.equal(vault.read(), null)
})

test('main keeps a repository-bound GitHub credential scoped, filters errors and rejects arbitrary downloads', async t => {
  const store = createStore(path.join(temp(t), 'settings'))
  const token = randomBytes(24).toString('hex')
  let saved = { repo: defaults.repo, token }
  const client = controller({
    store, github: { read: () => saved, save: value => { saved = value }, secure: () => true },
    sso: { signedIn: () => true, token: () => token }, languages: [], emit() {},
    request: () => { throw new Error(token) }
  })
  const result = await client.invoke('save', { repo: defaults.repo })
  assert.equal(result.value.hasToken, true)
  assert.equal(result.value.core, defaults.core)
  assert.equal(result.value.clientId, defaults.clientId)
  assert.ok(!JSON.stringify(result).includes(token))
  assert.equal((await client.invoke('save', { ...defaults, token, remove: false })).error, 'invalidInput')
  assert.equal((await client.invoke('models')).error, 'modelsFailed')
  assert.equal((await client.invoke('download', 'file:///other')).error, 'invalidInput')
  assert.equal((await client.invoke('toString')).error, 'invalidInput')
  const moved = await client.invoke('save', { repo: 'new/other' })
  assert.equal(moved.value.hasToken, false)
  assert.equal(moved.value.hasGitHub, true)
  assert.deepEqual(saved, { repo: defaults.repo, token })
  const cleared = await client.invoke('signOutGitHub')
  assert.equal(cleared.value.hasGitHub, false)
  assert.equal(saved, null)
})

test('a saved former default repository loads as the renamed one and other repositories stay unchanged', t => {
  const file = path.join(temp(t), 'settings.json')
  const { core, clientId, ...saved } = defaults
  const load = repo => {
    fs.writeFileSync(file, JSON.stringify({ ...saved, language: 'es', repo }))
    return createStore(file)
  }
  for (const repo of ['blastoinc/app-quick-desktop', 'BlastoInc/App-Quick-Desktop']) {
    const store = load(repo)
    assert.deepEqual(store.get(), { ...defaults, language: 'es', repo: 'blastoinc/forge-desktop' })
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).repo, repo)
    store.save({ theme: 'dark' })
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).repo, 'blastoinc/forge-desktop')
  }
  for (const repo of ['blastoinc/forge-desktop', 'Someone/App-Quick-Desktop', 'blastoinc/app-quick-desktop-2',
    'blastoinc/app-quick', 'new/other']) assert.equal(load(repo).get().repo, repo)
})

test('a GitHub token saved under the former default repository works only for the renamed one', async t => {
  const file = path.join(temp(t), 'settings.json')
  const token = randomBytes(24).toString('hex')
  const former = 'blastoinc/app-quick-desktop'
  const open = (repo, secretRepo) => {
    fs.writeFileSync(file, JSON.stringify({ ...defaults, repo }))
    let saved = { repo: secretRepo, token }
    const client = controller({
      store: createStore(file), github: { read: () => saved, save: value => { saved = value }, secure: () => true },
      sso: { signedIn: () => false }, languages: [], emit() {}
    })
    return { client, saved: () => saved, hasToken: async () => (await client.invoke('state')).value.hasToken }
  }
  for (const [repo, secretRepo, expected] of [
    [former, former, true], [defaults.repo, former, true], [former, defaults.repo, true],
    ['new/other', former, false], [former, 'new/other', false], [defaults.repo, 'someone/app-quick-desktop', false],
    [defaults.repo, undefined, true]
  ]) assert.equal(await open(repo, secretRepo).hasToken(), expected, repo + ' with ' + secretRepo)

  const upgraded = open(former, former)
  assert.equal((await upgraded.client.invoke('save', { repo: defaults.repo })).value.hasToken, true)
  assert.equal(upgraded.saved().token, token)
  const typed = await upgraded.client.invoke('save', { repo: former })
  assert.equal(typed.value.repo, defaults.repo)
  assert.equal(typed.value.hasToken, true)
  assert.deepEqual(upgraded.saved(), { repo: former, token })
  const moved = await upgraded.client.invoke('save', { repo: 'new/other' })
  assert.equal(moved.value.hasToken, false)
  assert.equal(moved.value.hasGitHub, true)
  assert.deepEqual(upgraded.saved(), { repo: former, token })
})

test('a GitHub sign-in without a bound repository works after the selected repository changes', async t => {
  const store = createStore(path.join(temp(t), 'settings.json'))
  const token = randomBytes(24).toString('hex')
  let saved = { token }
  const client = controller({
    store, github: { read: () => saved, save: value => { saved = value }, secure: () => true },
    sso: { signedIn: () => true }, languages: [], emit() {}
  })
  assert.equal((await client.invoke('state')).value.hasToken, true)
  await client.invoke('save', { repo: 'new/other' })
  assert.equal((await client.invoke('state')).value.hasToken, true)
  assert.deepEqual(saved, { token })
})

test('the separate updater download rejection is handled once, with or without an error event', async () => {
  const messages = []
  let rejectDownload
  const updater = Object.assign(new EventEmitter(), {
    checkForUpdates: async () => ({
      downloadPromise: new Promise((resolve, reject) => { rejectDownload = reject })
    })
  })
  const check = updates(updater, {
    showMessageBox: async ({ message }) => { messages.push(message) }
  }, key => key, () => true)
  for (const emitError of [false, true]) {
    await check(true)
    const failure = new Error('download failed')
    if (emitError) updater.emit('error', failure)
    rejectDownload(failure)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(messages.splice(0), ['unavailable'])
  }
  await check(false)
  rejectDownload(new Error('checksum failed'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(messages, [])
})

test('updater rejects downgrades and installs only on explicit acceptance', async () => {
  let response = 1, installs = 0
  const updater = Object.assign(new EventEmitter(), { quitAndInstall() { installs++ } })
  updates(updater, { showMessageBox: async () => ({ response }) }, key => key, () => true)
  assert.equal(updater.autoInstallOnAppQuit, false)
  assert.equal(updater.allowDowngrade, false)
  assert.equal(updater.allowPrerelease, false)
  updater.emit('update-downloaded')
  await Promise.resolve()
  assert.equal(installs, 0)
  response = 0
  updater.emit('update-downloaded')
  await Promise.resolve()
  assert.equal(installs, 1)
})
