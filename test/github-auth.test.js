const test = require('node:test')
const assert = require('node:assert/strict')
const { githubAuthManager, clientIdFrom } = require('../src/main/github-auth')
const { core, clientId: shippedClient } = require('../src/main/store')
const shipped = () => ({ core, clientId: shippedClient })

const access = 'core-session'
const token = 'gho_exampletokenvalue'
const clientId = 'Iv1.exampleclient'
const authorize = 'https://github.com/login/oauth/authorize?client_id=' + clientId + '&scope=repo'
const device = {
  device_code: 'device-code-value', user_code: 'ABCD-EFGH',
  verification_uri: 'https://github.com/login/device',
  verification_uri_complete: 'https://github.com/login/device?user_code=ABCD-EFGH',
  expires_in: 900, interval: 5
}

function headers(map = {}) {
  return { get: name => map[name] || map[name.toLowerCase()] || null }
}

test('GitHub authorize URLs yield a client id and other URLs do not', () => {
  assert.equal(clientIdFrom(authorize), clientId)
  for (const bad of [
    'https://github.com/login/oauth/authorize',
    'http://github.com/login/oauth/authorize?client_id=' + clientId,
    'https://evil.example/login/oauth/authorize?client_id=' + clientId,
    'https://github.com/login/device?client_id=' + clientId,
    'not a url'
  ]) assert.equal(clientIdFrom(bad), null)
})

test('GitHub sign-in uses Core, opens only the device page and stores the token', async () => {
  const calls = []
  const opened = []
  const events = []
  let saved = null
  let polls = 0
  const auth = githubAuthManager({
    settings: shipped,
    sso: { signedIn: () => true, token: async () => access },
    vault: { save: value => { saved = value } },
    open: async url => { opened.push(url) },
    emit: event => events.push(event),
    pause: async () => {},
    request: async (url, init) => {
      calls.push([url, init.method || 'GET', init.headers?.Authorization || null])
      if (url === core + '/api/connectors/oauth/github/start') {
        assert.equal(init.method, 'POST')
        assert.equal(init.headers.Authorization, 'Bearer ' + access)
        assert.ok(init.signal)
        return { ok: true, status: 200, headers: headers(), json: async () => ({ authorize_url: authorize, state: 's' }) }
      }
      if (url === 'https://github.com/login/device/code') {
        assert.match(init.body, /client_id=Iv1.exampleclient/)
        assert.match(init.body, /scope=repo/)
        return { ok: true, status: 200, headers: headers(), json: async () => device }
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        polls++
        if (polls === 1) return { ok: true, status: 200, headers: headers(), json: async () => ({ error: 'authorization_pending' }) }
        return { ok: true, status: 200, headers: headers(), json: async () => ({ access_token: token }) }
      }
      assert.fail(url)
    }
  })
  assert.equal(await auth.signIn(), true)
  assert.equal(auth.pending(), true)
  assert.equal(auth.userCode(), 'ABCD-EFGH')
  assert.deepEqual(opened, [device.verification_uri_complete])
  for (let i = 0; i < 20 && !saved; i++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(saved, { token })
  assert.equal(auth.pending(), false)
  assert.deepEqual(events, [{ kind: 'github' }, { kind: 'github', ok: true }])
  assert.ok(!JSON.stringify(events).includes(token))
  assert.ok(calls.some(call => call[0].endsWith('/api/connectors/oauth/github/start')))
})

test('broker GitHub start follows only the pinned OAuth hop', async () => {
  const broker = 'https://oauth.blasto.dev/start/github?state=s'
  const opened = []
  let saved = null
  const auth = githubAuthManager({
    settings: shipped,
    sso: { signedIn: () => true, token: async () => access },
    vault: { save: value => { saved = value } },
    open: async url => { opened.push(url) },
    pause: async () => {},
    request: async (url, init) => {
      if (url === core + '/api/connectors/oauth/github/start') {
        return { ok: true, status: 200, headers: headers(), json: async () => ({ authorize_url: broker }) }
      }
      if (url === broker) {
        assert.equal(init.redirect, 'manual')
        return { ok: false, status: 302, headers: headers({ Location: authorize }), json: async () => { throw new Error('no body') } }
      }
      if (url === 'https://github.com/login/device/code') {
        return { ok: true, status: 200, headers: headers(), json: async () => device }
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        return { ok: true, status: 200, headers: headers(), json: async () => ({ access_token: token }) }
      }
      assert.fail(url)
    }
  })
  assert.equal(await auth.signIn(), true)
  for (let i = 0; i < 20 && !saved; i++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(saved, { token })
  assert.deepEqual(opened, [device.verification_uri_complete])
})

test('GitHub sign-in refuses a missing Core session, a bad device page and cancel', async () => {
  const unsigned = githubAuthManager({
    settings: shipped, sso: { signedIn: () => false, token: async () => null },
    vault: { save() {} }, open: async () => {}, request: async () => assert.fail('No request expected')
  })
  await assert.rejects(unsigned.signIn(), /needAuth/)

  const opened = []
  const bad = githubAuthManager({
    settings: shipped,
    sso: { signedIn: () => true, token: async () => access },
    vault: { save() { assert.fail('No token expected') } },
    open: async url => { opened.push(url) },
    request: async url => {
      if (url.endsWith('/start')) {
        return { ok: true, status: 200, headers: headers(), json: async () => ({ authorize_url: authorize }) }
      }
      return {
        ok: true, status: 200, headers: headers(),
        json: async () => ({ ...device, verification_uri: 'https://evil.example/login/device', verification_uri_complete: null })
      }
    }
  })
  await assert.rejects(bad.signIn(), /githubAuthFailed/)
  assert.deepEqual(opened, [])

  let polls = 0
  const pending = githubAuthManager({
    settings: shipped,
    sso: { signedIn: () => true, token: async () => access },
    vault: { save() { assert.fail('No token expected') } },
    open: async () => {},
    pause: async () => {},
    request: async url => {
      if (url.endsWith('/start')) {
        return { ok: true, status: 200, headers: headers(), json: async () => ({ authorize_url: authorize }) }
      }
      if (url.endsWith('/device/code')) {
        return { ok: true, status: 200, headers: headers(), json: async () => device }
      }
      polls++
      return { ok: true, status: 200, headers: headers(), json: async () => ({ error: 'authorization_pending' }) }
    }
  })
  assert.equal(await pending.signIn(), true)
  pending.cancel()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pending.pending(), false)
  assert.ok(polls <= 1)
})

test('GitHub sign-in times out a stalled request and still honors cancel', async () => {
  const hang = (url, init) => new Promise((_, reject) => {
    const fail = () => {
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    }
    if (init.signal.aborted) fail()
    else init.signal.addEventListener('abort', fail)
  })
  const keep = setTimeout(() => {}, 1000)
  try {
    const stalled = githubAuthManager({
      settings: shipped,
      sso: { signedIn: () => true, token: async () => access },
      vault: { save() { assert.fail('No token expected') } },
      open: async () => {},
      timeout: 20,
      request: hang
    })
    await assert.rejects(stalled.signIn(), /timedOut/)
    assert.equal(stalled.pending(), false)

    const pending = githubAuthManager({
      settings: shipped,
      sso: { signedIn: () => true, token: async () => access },
      vault: { save() { assert.fail('No token expected') } },
      open: async () => {},
      timeout: 5000,
      request: hang
    })
    const started = pending.signIn()
    await new Promise(resolve => setImmediate(resolve))
    pending.cancel()
    await assert.rejects(started, error => error.name === 'AbortError' && error.message === 'cancelled')
    assert.equal(pending.pending(), false)
  } finally {
    clearTimeout(keep)
  }
})
