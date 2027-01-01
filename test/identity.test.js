const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const path = require('node:path')
const { productName } = require('../package.json')
const { macMenu } = require('../src/main/menu')
const { updates } = require('../src/main/updater')

const legacy = 'Blasto Quick Desktop'

test('the storage identity is pinned before the instance lock and app ready', t => {
  const calls = []
  let name = productName
  const app = {
    getName: () => name,
    setName(value) { name = value; calls.push(['name', value]) },
    getPath: key => path.join('/data', key === 'appData' ? '' : name),
    setPath: (key, value) => calls.push([key, value]),
    requestSingleInstanceLock() { calls.push(['lock', name]); return true },
    whenReady() { calls.push(['ready', name]); return { then() {} } },
    on() {}
  }
  const load = Module._load
  t.after(() => { Module._load = load })
  Module._load = function (id, ...rest) {
    if (id === 'electron') return { app }
    if (id === 'electron-updater') return { autoUpdater: {} }
    return load.call(this, id, ...rest)
  }
  require('../src/main/index')
  assert.deepEqual(calls, [
    ['name', legacy], ['userData', path.join('/data', legacy)], ['lock', legacy], ['ready', legacy]
  ])
})

test('the macOS menu shows the product name and restores the storage identity', () => {
  const app = { name: legacy, getName() { return this.name }, setName(value) { this.name = value } }
  let menu
  const Menu = {
    buildFromTemplate: items => items.map(({ role }) => role + ':' + app.name),
    setApplicationMenu(value) { menu = value }
  }
  macMenu(app, Menu, productName)
  assert.equal(menu[0], 'appMenu:' + productName)
  assert.equal(menu.length, 5)
  assert.equal(app.name, legacy)
  assert.throws(() => macMenu(app, { buildFromTemplate() { throw new Error('menu') } }, productName), /menu/)
  assert.equal(app.name, legacy)
})

test('update dialogs show the product name as their title', async () => {
  const titles = []
  const handlers = {}
  const updater = { on(event, fn) { handlers[event] = fn } }
  const check = enabled => updates(updater, {
    async showMessageBox({ title }) { titles.push(title); return { response: 1 } }
  }, key => key, () => enabled)
  await check(false)(true)
  check(true)
  await handlers['update-downloaded']()
  assert.deepEqual(titles, [productName, productName])
})

test('every installation sends the same update ID, starting with the first check', async () => {
  let sent
  const updater = { on() {}, async checkForUpdates() { sent = this.requestHeaders } }
  await updates(updater, {}, key => key, () => true)()
  // electron-updater writes these over the random ID that it makes up.
  assert.deepEqual(sent, { 'x-user-staging-id': '00000000-0000-0000-0000-000000000000' })
})
