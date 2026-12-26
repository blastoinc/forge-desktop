const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { parse } = require('yaml')
const { controller } = require('../src/main/controller')
const { createStore } = require('../src/main/store')
const { createSharedAccounts } = require('../src/main/shared-accounts')
const { temp } = require('./fixtures')

test('the signed-out screen asks for a self-hosted Blasto URL and keeps retry hidden until an error', () => {
  const html = fs.readFileSync('src/renderer/index.html', 'utf8')
  const ui = fs.readFileSync('src/renderer/app.js', 'utf8')
  const source = ['src/main/store.js', 'src/renderer/index.html', 'src/renderer/app.js', 'README.md', 'spec/service.blastospec']
    .map(file => fs.readFileSync(file, 'utf8')).join('\n')
  assert.match(html, /id="login"/)
  assert.match(html, /id="blastoUrl"/)
  assert.match(html, /data-text="signInCore"/)
  assert.match(html, /id="loginForm"[^>]*method="post"/)
  assert.match(html, /id="loginSubmit"[^>]*type="submit"/)
  assert.match(html, /data-text="signInQr"/)
  assert.match(html, /id="passwordForm"[^>]*method="post"/)
  assert.match(html, /name="username"[^>]*autocomplete="username"/)
  assert.match(html, /name="password"[^>]*autocomplete="current-password"/)
  assert.match(html, /<button type="submit" id="passwordSubmit"/)
  assert.doesNotMatch(html, /id="(?:username|password)"[^>]*autocomplete="off"/)
  assert.match(html, /data-text="linkDevice"/)
  assert.match(html, /id="loginRetry"[^>]*hidden/)
  assert.match(html, /id="accountMenu"/)
  assert.match(html, /id="addAccount"/)
  assert.match(html, /id="signOutAll"/)
  assert.match(ui, /loginFailed/)
  assert.match(ui, /switchAccount/)
  assert.doesNotMatch(source, /core\.blasto\.dev|forge\.blasto\.dev/)
})

test('sign-in stores the normalized URL and account switching stays in the shared store', async t => {
  const dir = temp(t)
  const store = createStore(path.join(dir, 'settings.json'))
  const accounts = createSharedAccounts(path.join(dir, 'shared-accounts.json'))
  let started
  const sso = {
    signedIn: () => !!accounts.active(),
    signIn: async () => { started = store.get().core; return true },
    signOut: async () => { accounts.clear(); return true },
    cancel() {}, token: async () => accounts.active()?.tokens.accessToken || null
  }
  const client = controller({
    store, accounts, sso, languages: [], emit() {},
    github: { read: () => null, save() {}, secure: () => true },
    restoreSession() {}
  })
  assert.equal((await client.invoke('signIn', { url: 'http://core.example' })).error, 'invalidBlastoUrl')
  assert.equal((await client.invoke('signIn', { url: 'core.example' })).value, true)
  assert.equal(started, 'https://core.example')
  assert.equal(store.get().lastBlastoUrl, 'https://core.example')
  accounts.upsert({
    id: 'https://core.example|one@example.com',
    baseUrl: 'https://core.example', coreUrl: 'https://core.example',
    email: 'one@example.com', displayName: 'One', avatarUrl: '', sub: 'one',
    tokens: { accessToken: 'token-one', expiresAt: Date.now() + 60000 }
  })
  accounts.upsert({
    id: 'https://other.example|two@example.com',
    baseUrl: 'https://other.example', coreUrl: 'https://other.example',
    email: 'two@example.com', displayName: 'Two', avatarUrl: '', sub: 'two',
    tokens: { accessToken: 'token-two', expiresAt: Date.now() + 60000 }
  })
  const switched = await client.invoke('switchAccount', { id: 'https://core.example|one@example.com' })
  assert.equal(switched.value.activeAccount.email, 'one@example.com')
  assert.equal(JSON.stringify(switched).includes('token-one'), false)
  assert.equal((await client.invoke('switchAccount', { id: 'missing' })).error, 'accountMissing')
})

test('packaged icons stay distinct to Blasto Forge and wired for electron-builder', () => {
  const svg = fs.readFileSync('assets/icon.svg', 'utf8')
  const config = parse(fs.readFileSync('electron-builder.yml', 'utf8'))
  assert.match(svg, /id="forge"/)
  assert.match(svg, /fffaf4/)
  assert.doesNotMatch(svg, /M10 4c1.1 6.4/)
  assert.equal(config.icon, 'build/icon.png')
  assert.ok(fs.existsSync('assets/icon-256.png'))
  assert.ok(fs.existsSync('build/icon.png'))
  assert.ok(fs.readFileSync('assets/icon-256.png').length > 100)
  assert.notEqual(
    fs.readFileSync('assets/icon-256.png').toString('hex').slice(0, 64),
    fs.readFileSync('build/icon.png').toString('hex').slice(0, 64)
  )
})
