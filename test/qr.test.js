const test = require('node:test')
const assert = require('node:assert/strict')
const { encodeQr } = require('../src/shared/qr')
const { qrAuth, payloadFor } = require('../src/main/qr-auth')
const { controller } = require('../src/main/controller')
const { createStore } = require('../src/main/store')
const { createSharedAccounts, createAccountVault } = require('../src/main/shared-accounts')
const { ssoManager } = require('../src/main/sso')
const { temp } = require('./fixtures')
const path = require('node:path')

const origin = 'https://core.example'
const metadata = {
  issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
  end_session_endpoint: origin + '/logout', code_challenge_methods_supported: ['S256']
}

function jsonResponse(status, data) {
  return new Response(data == null ? null : JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json' }
  })
}

test('QR encoder draws finder patterns and stays within version limits', () => {
  const payload = payloadFor(origin, 'approve', { challengeId: 'challenge-1' })
  assert.equal(payload, 'blasto://qr-login?v=1&core=https%3A%2F%2Fcore.example&mode=approve&challenge=challenge-1')
  const link = payloadFor(origin, 'link', { code: 'link-code-1' })
  assert.equal(link, 'blasto://qr-login?v=1&core=https%3A%2F%2Fcore.example&mode=link&code=link-code-1')
  const qr = encodeQr(payload)
  assert.equal(qr.size, 21 + (qr.version - 1) * 4)
  assert.equal(qr.rows.length, qr.size)
  assert.equal(qr.rows[0].slice(0, 7), '1111111')
  assert.equal(qr.rows[0].slice(-7), '1111111')
  assert.equal(qr.rows[qr.size - 1].slice(0, 7), '1111111')
  assert.equal(qr.rows[1].slice(0, 7), '1000001')
  assert.equal(qr.rows[3].slice(2, 5), '111')
  assert.throws(() => encodeQr('x'.repeat(300)))
})

test('QR approve creates a challenge, polls with the poll token and saves the shared account', async t => {
  const dir = temp(t)
  const store = createStore(path.join(dir, 'settings.json'))
  const accounts = createSharedAccounts(path.join(dir, 'shared-accounts.json'))
  const vault = createAccountVault(accounts, () => store.get().clientId)
  const calls = []
  const request = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', headers: init.headers || {}, body: init.body })
    if (url === origin + '/api/auth/qr/create') {
      assert.equal(init.method, 'POST')
      assert.deepEqual(JSON.parse(init.body), { mode: 'approve' })
      return jsonResponse(200, { challengeId: 'challenge-1', pollToken: 'poll-token-1', expiresIn: 90 })
    }
    if (url.startsWith(origin + '/api/auth/qr/status?')) {
      assert.equal(init.headers['X-QR-Poll-Token'], 'poll-token-1')
      assert.match(url, /challengeId=challenge-1/)
      return jsonResponse(200, {
        status: 'approved', access_token: 'access-qr', refresh_token: 'refresh-qr',
        expires_in: 300, email: 'qr@example.com', sub: 'qr-user', displayName: 'QR User'
      })
    }
    if (url === origin + '/.well-known/openid-configuration') return jsonResponse(200, metadata)
    throw new Error('unexpected ' + url)
  }
  const events = []
  const sso = ssoManager({
    settings: store.get, vault, request: async () => ({ status: 500 }),
    open() {}, done() {}
  })
  const qr = qrAuth({
    settings: store.get, request, sso, emit: event => events.push(event),
    restoreSession() { sso.reload() }
  })
  t.after(() => qr.cancel())
  store.setCore(origin)
  const started = await qr.start({ mode: 'approve', origin })
  assert.equal(started.mode, 'approve')
  assert.match(started.payload, /mode=approve/)
  assert.equal(JSON.stringify(started).includes('poll-token-1'), false)
  assert.ok(started.rows.length)
  await new Promise(resolve => setTimeout(resolve, 1600))
  assert.equal(sso.signedIn(), true)
  assert.equal(accounts.active().email, 'qr@example.com')
  assert.equal(accounts.active().tokens.accessToken, 'access-qr')
  assert.equal(JSON.stringify(accounts.publicActive()).includes('access-qr'), false)
  assert.ok(events.some(event => event.kind === 'auth' && event.ok))
  assert.ok(calls.some(call => call.url === origin + '/api/auth/qr/create'))
})

test('QR link sends the signed-in token and controller never returns secrets', async t => {
  const dir = temp(t)
  const store = createStore(path.join(dir, 'settings.json'))
  store.setCore(origin)
  let created
  const qr = {
    start: async input => {
      created = input
      return { mode: input.mode, payload: 'blasto://qr-login?v=1', expiresAt: Date.now() + 60000, size: 21, rows: ['0'] }
    },
    cancel() {}
  }
  const client = controller({
    store, qr, languages: [], emit() {},
    github: { read: () => null, save() {}, secure: () => true },
    sso: { signedIn: () => true, token: async () => 'access-secret', cancel() {} }
  })
  const linked = await client.invoke('startQrLink')
  assert.equal(created.mode, 'link')
  assert.equal(created.access, 'access-secret')
  assert.equal(JSON.stringify(linked).includes('access-secret'), false)
  assert.equal((await client.invoke('startQrSignIn', { url: 'http://core.example' })).error, 'invalidBlastoUrl')
})

/** Both copies of the format bits, highest bit first. A scanner reads them before anything else. */
function formats(grid) {
  const last = grid.length - 1
  const near = [0, 1, 2, 3, 4, 5, 7, 8].map(row => grid[row][8]).concat([7, 5, 4, 3, 2, 1, 0].map(col => grid[8][col]))
  const far = [0, 1, 2, 3, 4, 5, 6, 7].map(i => grid[8][last - i]).concat([6, 5, 4, 3, 2, 1, 0].map(i => grid[last - i][8]))
  return [near, far].map(bits => bits.map(Number).reverse().join(''))
}

test('QR codes carry the standard format and version numbers, so phones can scan them', () => {
  // ISO/IEC 18004 lists these for error correction M, one for each mask.
  const standard = ['101010000010010', '101000100100101', '101111001111100', '101101101001011',
    '100010111111001', '100000011001110', '100111110010111', '100101010100000']
  for (const length of [14, 40, 62, 84, 106, 122, 152, 180, 213]) {
    const [near, far] = formats(encodeQr('x'.repeat(length)).rows)
    assert.ok(standard.includes(near), length + ' characters: ' + near)
    assert.equal(far, near)
  }
  for (const [length, size, version] of [[122, 45, '000111110010010100'], [152, 49, '001000010110111100']]) {
    const grid = encodeQr('x'.repeat(length)).rows
    assert.equal(grid.length, size)
    const bits = pick => Array.from({ length: 18 }, (_, i) => pick(Math.floor(i / 3), size - 11 + i % 3)).reverse().join('')
    assert.equal(bits((near, far) => grid[near][far]), version)
    assert.equal(bits((near, far) => grid[far][near]), version)
  }
})

test('QR sign-in and linking read exactly what Core sends', async () => {
  const access = ['e30', Buffer.from(JSON.stringify({ sub: 'user-1' })).toString('base64url'), 'x'].join('.')
  const link = {
    challengeId: 'challenge-2', qrUri: payloadFor(origin, 'link', { code: 'link-code-9' }), qrSvg: '<svg/>',
    expiresAt: new Date(Date.now() + 180000).toISOString()
  }
  const approved = {
    status: 'approved', baseUrl: origin, coreUrl: origin, email: 'ada@example.test', displayName: 'Ada', avatarUrl: '',
    tokens: { accessToken: access, refreshToken: 'refresh', expiresAt: '2030-01-01T00:05:00.000Z' }
  }
  let polled, adopted
  const done = new Promise(resolve => { adopted = resolve })
  const qr = qrAuth({
    settings: () => ({ core: origin, clientId: 'quick-desktop' }), emit() {}, restoreSession() {},
    sso: { adopt: session => { adopted(session); return true } },
    request: async (url, init = {}) => {
      if (url.endsWith('/.well-known/openid-configuration')) return jsonResponse(200, metadata)
      if (init.method === 'POST') {
        const { mode } = JSON.parse(init.body)
        return jsonResponse(200, mode === 'link' ? link : { ...link, qrUri: undefined, pollToken: 'poll-token-1' })
      }
      polled = new URL(url).searchParams
      return jsonResponse(200, approved)
    }
  })
  const linked = await qr.start({ mode: 'link', origin, access: 'token' })
  assert.equal(linked.payload, link.qrUri)
  qr.cancel()
  await qr.start({ mode: 'approve', origin })
  // The app's own timer does not keep this test running.
  const waiting = setTimeout(() => {}, 30000)
  const session = await done
  clearTimeout(waiting)
  qr.cancel()
  assert.equal(polled.get('clientId'), 'quick-desktop')
  assert.equal(session.sub, 'user-1')
  assert.equal(session.expires, Date.parse('2030-01-01T00:05:00.000Z'))
  assert.ok(!session.idToken)
  link.qrUri = origin + '/?code=link-code-9'
  await assert.rejects(qr.start({ mode: 'link', origin, access: 'token' }))
})
