const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash, randomUUID } = require('node:crypto')
const { callback, parseAuthCallback } = require('../src/main/auth')
const { pkce, discoverCore, idClaims, ssoManager } = require('../src/main/sso')
const { controller } = require('../src/main/controller')

const issuer = 'https://core.example'
const clientId = 'quick-desktop'
const metadata = {
  issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
  end_session_endpoint: issuer + '/logout', code_challenge_methods_supported: ['S256']
}
const claims = { iss: issuer, aud: clientId, sub: 'person', exp: Math.floor(Date.now() / 1000) + 300 }
const idToken = values => 'e30.' + Buffer.from(JSON.stringify({ ...claims, ...values })).toString('base64url') + '.test'

test('S256 matches RFC 7636 and callbacks reject tokens, duplicates, malformed encoding and fragments', () => {
  const example = pkce('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')
  assert.equal(example.challenge, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  assert.notEqual(pkce().verifier, pkce().verifier)
  assert.deepEqual(parseAuthCallback(callback + '?code=a&state=b'), { code: 'a', state: 'b' })
  for (const query of ['?token=x', '?code=a', '?code=a&state=b&state=d', '?code=a&state=b#x',
    '?code=a&state=b&token=c', '?code=%&state=c', '?code=x&state=b&redirect=url']) {
    assert.equal(parseAuthCallback(callback + query), null)
  }
})

test('OIDC endpoints and ID claims are bound to issuer, audience, nonce and expiry', async () => {
  for (const patch of [{ issuer: 'http://core.example' }, { authorization_endpoint: issuer + '/unexpected' },
    { token_endpoint: 'https://other.example/token' }, { code_challenge_methods_supported: ['plain'] }]) {
    await assert.rejects(discoverCore(issuer, async () => ({ status: 200, data: { ...metadata, ...patch } })))
  }
  const core = await discoverCore(issuer, async () => ({
    status: 200, data: { ...metadata, end_session_endpoint: 'https://other.example/logout' }
  }))
  assert.equal(core.logoutUrl, null)
  const grant = { issuer, clientId, nonce: randomUUID(), sub: 'person' }
  for (const patch of [{ iss: 'other' }, { sub: 'someone' }, { exp: 0 }, { nonce: 'other' }, { aud: 'other' }, { azp: 'other' }]) {
    assert.throws(() => idClaims(idToken({ nonce: grant.nonce, ...patch }), grant))
  }
})

test('real loopback SSO validates state, redeems a code once, shares refresh, and ends Core session', async t => {
  let params, stored, exchanges = 0, loggedOut = false, resolve
  const finished = new Promise(done => { resolve = done })
  const sso = ssoManager({
    settings: () => ({ core: issuer, clientId }), language: () => 'es', done: resolve,
    open: url => { params = new URL(url).searchParams },
    vault: { read: () => null, save: value => { stored = value } },
    request: async (url, fields) => {
      if (url === issuer + '/.well-known/openid-configuration') return { status: 200, data: metadata }
      if (url === issuer + '/logout') {
        loggedOut = !!fields.id_token_hint && fields.client_id === clientId
        return { status: 302 }
      }
      assert.equal(url, issuer + '/token')
      exchanges++
      if (exchanges === 1) {
        assert.equal(fields.grant_type, 'authorization_code')
        assert.equal(createHash('sha256').update(fields.code_verifier).digest('base64url'), params.get('code_challenge'))
        assert.equal(fields.redirect_uri, params.get('redirect_uri'))
      } else {
        assert.equal(fields.grant_type, 'refresh_token')
        assert.ok(fields.refresh_token === stored.refresh)
      }
      return { status: 200, data: { token_type: 'Bearer', access_token: randomUUID(), refresh_token: randomUUID(),
        expires_in: exchanges === 1 ? 5 : 3600, id_token: idToken({ nonce: params.get('nonce') }) } }
    }
  })
  t.after(sso.cancel)
  assert.ok(await sso.signIn())
  assert.equal(params.get('code_challenge_method'), 'S256')
  assert.equal(params.get('client_id'), clientId)
  assert.ok(params.get('nonce') && params.get('state'))
  const uri = params.get('redirect_uri')
  assert.match(uri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
  assert.equal((await fetch(uri + '?state=invalid&code=a')).status, 400)
  assert.equal(exchanges, 0)
  const response = await fetch(uri + '?code=x&state=' + params.get('state'))
  assert.equal(response.status, 200)
  const page = await response.text()
  assert.match(page, /Vuelva/)
  const nonce = page.match(/<style nonce="([^"]+)">/)[1]
  assert.ok(response.headers.get('content-security-policy').includes("'nonce-" + nonce + "'"))
  assert.ok(await finished)
  const [a, b] = await Promise.all([sso.token(), sso.token()])
  assert.ok(a && a === b && b === stored.access)
  assert.equal(exchanges, 2)
  assert.equal(await sso.signOut(), true)
  assert.ok(loggedOut)
  assert.equal(stored, null)
  assert.equal(await sso.token(), null)
})

test('vault deletion failure still resets the controller and attempts Core logout before reporting the error', async () => {
  const saved = {
    issuer, clientId, sub: 'person', tokenUrl: issuer + '/token', logoutUrl: issuer + '/logout',
    expires: Date.now() + 60000, access: randomUUID(), idToken: idToken({})
  }
  for (const offline of [false, true]) {
    const steps = []
    const sso = ssoManager({
      settings: () => ({ core: issuer, clientId }),
      vault: {
        read: () => saved,
        save(value) {
          if (value === null) steps.push('delete')
          throw new Error('vault file unavailable')
        }
      },
      ended: () => client.reset(),
      request: async (url, fields) => {
        if (url === saved.logoutUrl && fields.client_id === clientId && fields.id_token_hint === saved.idToken) {
          steps.push('logout')
        }
        if (offline) throw new Error('offline')
        return { status: 200 }
      }
    })
    const client = controller({ sso, emit: event => steps.push(event.kind) })
    assert.equal(sso.signedIn(), true)
    assert.deepEqual(await client.invoke('signOut'), { error: 'logoutStorageFailed' })
    assert.deepEqual(steps, ['delete', 'reset', 'logout'])
    assert.equal(sso.signedIn(), false)
    assert.equal(await sso.token(), null)
  }
})

test('a restored session never renews at a different origin or after grant revocation', async () => {
  const saved = {
    issuer, clientId, sub: 'person', tokenUrl: issuer + '/token',
    expires: 0, access: randomUUID(), refresh: randomUUID(), idToken: idToken({})
  }
  let calls = 0, cleared = false
  function from(session) {
    return ssoManager({
      settings: () => ({ core: issuer, clientId }),
      vault: { read: () => session, save: value => { cleared = !value } },
      request: async () => { calls++; return { status: 400, data: { error: 'invalid_grant' } } }
    })
  }
  assert.equal(await from({ ...saved, tokenUrl: 'https://other.example/token' }).token(), null)
  assert.equal(calls, 0)
  assert.equal(await from(saved).token(), null)
  assert.equal(calls, 1)
  assert.ok(cleared)
})

test('a shared session uses tokens renewed by another app and signs out without an ID token', async () => {
  const saved = {
    issuer, clientId: 'bots-desktop', sub: 'person', tokenUrl: issuer + '/token', logoutUrl: issuer + '/logout',
    expires: 0, access: 'old', refresh: 'old-refresh', idToken: ''
  }
  const fresh = { access: 'theirs', refresh: 'their-refresh', expires: Date.now() + 300000 }
  function from({ newer, session = saved, patience, status = 200 }) {
    const calls = [], writes = []
    const sso = ssoManager({
      settings: () => ({ core: issuer, clientId }), patience,
      vault: { read: () => session, save: value => { writes.push(value) }, newer },
      request: async (url, fields) => {
        calls.push([url, fields])
        return url === issuer + '/token' ? { status: 400, data: { error: 'invalid_grant' } } : { status }
      }
    })
    return { sso, calls, writes }
  }
  const early = from({ newer: () => fresh })
  assert.equal(await early.sso.token(), 'theirs')
  assert.equal(early.calls.length, 0)
  let asked = 0
  const late = from({ newer: () => asked++ ? fresh : undefined })
  assert.equal(await late.sso.token(), 'theirs')
  assert.equal(late.calls[0][1].client_id, 'bots-desktop')
  assert.equal(late.writes.includes(null), false)
  const writes = []
  const renewing = ssoManager({
    settings: () => ({ core: issuer, clientId }), vault: { read: () => ({ ...saved, accountId: 'bots|ada' }), save: value => writes.push(value) },
    request: async () => ({ status: 200, data: { access_token: 'new', token_type: 'Bearer', expires_in: 300 } })
  })
  assert.equal(await renewing.token(), 'new')
  assert.equal(writes[0].accountId, 'bots|ada')
  assert.equal(writes[0].clientId, 'bots-desktop')
  const ended = from({ newer: () => null, patience: 60000 })
  assert.equal(await ended.sso.token(), null)
  assert.deepEqual(ended.writes, [null])
  const leaving = from({ session: { ...saved, expires: Date.now() + 300000 } })
  assert.equal(await leaving.sso.signOut(), true)
  assert.deepEqual(leaving.calls, [[issuer + '/revoke', { token: 'old' }]])
  assert.equal(await from({ session: { ...saved, expires: Date.now() + 300000 }, status: 302 }).sso.signOut(), false)
})

test('concurrent requests share one renewal of tokens adopted from another app', async () => {
  const saved = {
    issuer, clientId, sub: 'user-1', tokenUrl: issuer + '/token', logoutUrl: issuer + '/logout',
    expires: 0, access: 'old', refresh: 'old-refresh', idToken: ''
  }
  const used = []
  const sso = ssoManager({
    settings: () => ({ core: issuer, clientId }),
    vault: {
      read: () => saved, save() {},
      // The other app's tokens are newer but also about to expire.
      newer: active => active.refresh === 'old-refresh'
        ? { access: 'theirs', refresh: 'their-refresh', expires: Date.now() + 1000 } : undefined
    },
    request: async (_, fields) => {
      used.push(fields.refresh_token)
      await new Promise(resolve => setImmediate(resolve))
      return { status: 200, data: { access_token: 'new', token_type: 'Bearer', expires_in: 300 } }
    }
  })
  assert.deepEqual(await Promise.all([sso.token(), sso.token()]), ['new', 'new'])
  assert.deepEqual(used, ['their-refresh'])
  assert.equal(await sso.token(), 'new')
})

test('a renewal that finishes after an account switch gives its tokens back to the first account', async () => {
  const saved = {
    issuer, clientId, sub: 'ada', tokenUrl: issuer + '/token', logoutUrl: issuer + '/logout',
    expires: 0, access: 'old', refresh: 'old-refresh', idToken: ''
  }
  let release
  const held = new Promise(resolve => { release = resolve })
  const kept = []
  const sso = ssoManager({
    settings: () => ({ core: issuer, clientId }),
    vault: { read: () => saved, save() {}, keep: (next, spent) => kept.push([spent, next.sub, next.access, next.refresh]) },
    request: async (_, { refresh_token: spent }) => {
      if (spent === 'old-refresh') await held
      return { status: 200, data: { access_token: spent + '-access', refresh_token: spent + '-next', token_type: 'Bearer', expires_in: 300 } }
    }
  })
  const first = sso.token()
  assert.equal(sso.adopt({ ...saved, sub: 'bob', refresh: 'bob-refresh' }), true)
  assert.equal(await sso.token(), 'bob-refresh-access')
  release()
  assert.equal(await first, null)
  assert.deepEqual(kept, [['old-refresh', 'ada', 'old-refresh-access', 'old-refresh-next']])
})

test('returning to an account whose renewal is still running does not spend its token twice', async () => {
  let release
  const held = new Promise(resolve => { release = resolve })
  const spent = []
  const saved = {
    issuer, clientId, sub: 'ada', tokenUrl: issuer + '/token', logoutUrl: issuer + '/logout',
    expires: 0, access: 'old', refresh: 'old-refresh', idToken: ''
  }
  const kept = []
  const sso = ssoManager({
    settings: () => ({ core: issuer, clientId }),
    vault: { read: () => saved, save() {}, keep: (...args) => kept.push(args) },
    request: async (_, { refresh_token: value }) => {
      spent.push(value)
      if (value === 'old-refresh') await held
      return { status: 200, data: { access_token: value + '-access', refresh_token: value + '-next', token_type: 'Bearer', expires_in: 300 } }
    }
  })
  const first = sso.token()
  assert.equal(sso.adopt({ ...saved, sub: 'bob', refresh: 'other-refresh' }), true)
  assert.equal(await sso.token(), 'other-refresh-access')
  assert.equal(sso.adopt({ ...saved }), true)
  const second = sso.token()
  release()
  assert.deepEqual(await Promise.all([first, second]), ['old-refresh-access', 'old-refresh-access'])
  assert.deepEqual(spent, ['old-refresh', 'other-refresh'])
  assert.deepEqual(kept, [])
  assert.equal(sso.session().refresh, 'old-refresh-next')
})
