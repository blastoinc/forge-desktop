const { coreOrigin } = require('./security')
const { discoverCore, idClaims } = require('./sso')
const { encodeQr } = require('../shared/qr')

const CREATE_PATH = '/api/auth/qr/create'
const STATUS_PATH = '/api/auth/qr/status'
const POLL_MS = 1500
const DEFAULT_TTL_MS = 120000
const token = value => typeof value === 'string' && /^[A-Za-z0-9._~+/=-]{8,512}$/.test(value)
const text = value => typeof value === 'string' && /^[!-~]{1,16384}$/.test(value)

function pick(data, names) {
  if (!data || typeof data !== 'object') return undefined
  for (const name of names) if (data[name] != null && data[name] !== '') return data[name]
  if (data.data && typeof data.data === 'object') return pick(data.data, names)
  return undefined
}

function expiresAt(data, fallback = DEFAULT_TTL_MS) {
  const raw = pick(data, ['expiresAt', 'expires_at', 'expires'])
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw < 1e12 ? raw * 1000 : raw
  if (typeof raw === 'string' && raw) {
    const parsed = Date.parse(raw)
    if (!Number.isNaN(parsed)) return parsed
    const numeric = Number(raw)
    if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric
  }
  const ttl = pick(data, ['expiresIn', 'expires_in', 'ttl', 'ttlSeconds', 'ttl_seconds'])
  if (typeof ttl === 'number' && ttl > 0) return Date.now() + ttl * 1000
  return Date.now() + fallback
}

/** Core returns a link code inside its QR address, not as a field of its own. */
function linkCode(data) {
  try {
    const url = new URL(pick(data, ['qrUri', 'qr_uri']))
    if (url.protocol === 'blasto:') return url.searchParams.get('code')
  } catch {}
  return undefined
}

/** Core names the person only inside the access token, and a renewal must return the same subject. */
function subjectOf(access) {
  try {
    const { sub } = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString('utf8'))
    return text(sub) ? sub : undefined
  } catch { return undefined }
}

function payloadFor(origin, mode, created) {
  const params = new URLSearchParams({ v: '1', core: origin, mode })
  if (mode === 'approve') params.set('challenge', created.challengeId)
  else params.set('code', created.code)
  return 'blasto://qr-login?' + params.toString()
}

function publicChallenge(created) {
  const qr = encodeQr(created.payload)
  return {
    mode: created.mode,
    payload: created.payload,
    expiresAt: created.expiresAt,
    size: qr.size,
    rows: qr.rows
  }
}

async function readJson(request, url, options) {
  const response = await request(url, {
    ...options, cache: 'no-store', redirect: 'error', credentials: 'omit',
    signal: options.signal || AbortSignal.timeout(15000)
  })
  const chunks = []
  let size = 0
  for await (const chunk of response.body || []) {
    size += chunk.length
    if (size > 65536) throw new Error('qrFailed')
    chunks.push(chunk)
  }
  let data = null
  try { data = size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null } catch {}
  return { status: response.status, data }
}

function sessionFromApproval(origin, clientId, grant, data) {
  const nested = data?.tokens && typeof data.tokens === 'object' ? data.tokens : data
  const access = pick(nested, ['access_token', 'accessToken', 'access'])
  const refresh = pick(nested, ['refresh_token', 'refreshToken', 'refresh'])
  const idToken = pick(nested, ['id_token', 'idToken'])
  const sessionCookie = pick(nested, ['sessionCookie', 'session_cookie', 'cookie'])
  if (!text(access)) return null
  let sub = pick(data, ['sub', 'subject', 'userId', 'user_id']) || pick(nested, ['sub']) || subjectOf(access)
  let email = pick(data, ['email']) || ''
  let displayName = pick(data, ['displayName', 'display_name', 'name']) || ''
  if (text(idToken)) {
    try {
      const claims = idClaims(idToken, { issuer: origin, clientId, nonce: undefined, sub: text(sub) ? sub : undefined })
      sub = claims.sub
      if (typeof claims.email === 'string') email = claims.email
      if (typeof claims.name === 'string') displayName = claims.name
    } catch { return null }
  }
  if (!text(sub)) sub = typeof email === 'string' && email ? email : ''
  if (!text(sub)) return null
  return {
    issuer: origin, clientId, tokenUrl: grant.tokenUrl, logoutUrl: grant.logoutUrl, sub,
    access, refresh: text(refresh) ? refresh : null, idToken: text(idToken) ? idToken : '',
    expires: expiresAt(nested, 300000),
    email: typeof email === 'string' ? email : '',
    displayName: typeof displayName === 'string' && displayName ? displayName : (email || sub),
    avatarUrl: '',
    sessionCookie: text(sessionCookie) ? sessionCookie : null
  }
}

function qrAuth({ settings, request = fetch, sso, restoreSession = () => {}, emit = () => {} }) {
  let current, timer, polling

  function stop() {
    clearTimeout(timer)
    timer = null
    polling = null
    current = null
  }

  function schedule() {
    clearTimeout(timer)
    if (!current) return
    timer = setTimeout(() => { poll().catch(() => {}) }, POLL_MS)
    timer.unref?.()
  }

  async function create(mode, origin, access) {
    const url = origin + CREATE_PATH
    if (coreOrigin(origin) !== origin) throw new Error('invalidBlastoUrl')
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json' }
    if (mode === 'link') {
      if (!text(access)) throw new Error('needAuth')
      headers.Authorization = 'Bearer ' + access
    }
    const { status, data } = await readJson(request, url, {
      method: 'POST', headers, body: JSON.stringify({ mode })
    })
    if (status < 200 || status >= 300 || !data) throw new Error(status === 0 ? 'connectionFailed' : 'qrFailed')
    const challengeId = pick(data, ['challengeId', 'challenge_id', 'challenge'])
    const pollToken = pick(data, ['pollToken', 'poll_token', 'token'])
    const code = pick(data, ['code', 'linkCode', 'link_code']) || linkCode(data)
    if (mode === 'approve' && (!token(challengeId) || !token(pollToken))) throw new Error('qrFailed')
    if (mode === 'link' && !token(code)) throw new Error('qrFailed')
    return {
      mode, origin, challengeId: token(challengeId) ? challengeId : '',
      pollToken: token(pollToken) ? pollToken : '',
      code: token(code) ? code : '',
      expiresAt: expiresAt(data),
      payload: ''
    }
  }

  async function finishApprove(data) {
    const origin = current.origin
    const { clientId } = settings()
    const grant = await discoverCore(origin, async url =>
      readJson(request, url, { method: 'GET', headers: { Accept: 'application/json' } }))
    const session = sessionFromApproval(origin, clientId, grant, data)
    if (!session) throw new Error('qrFailed')
    if (settings().core !== origin) throw new Error('qrFailed')
    sso.adopt(session)
    restoreSession()
    emit({ kind: 'auth', ok: true })
  }

  async function poll() {
    if (!current || polling) return
    const attempt = current
    polling = attempt
    try {
      if (Date.now() >= attempt.expiresAt) {
        emit({ kind: 'qr', status: 'expired', mode: attempt.mode })
        stop()
        return
      }
      if (!attempt.challengeId || !attempt.pollToken) {
        schedule()
        return
      }
      const url = attempt.origin + STATUS_PATH + '?challengeId=' + encodeURIComponent(attempt.challengeId) +
        // Without its own client, Core issues tokens for another Blasto app.
        '&clientId=' + encodeURIComponent(settings().clientId)
      const { status, data } = await readJson(request, url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'X-QR-Poll-Token': attempt.pollToken }
      })
      if (current !== attempt) return
      if (status === 404 || status === 410) {
        emit({ kind: 'qr', status: 'expired', mode: attempt.mode })
        stop()
        return
      }
      if (status < 200 || status >= 300 || !data) {
        schedule()
        return
      }
      const state = String(pick(data, ['status', 'state']) || '').toLowerCase()
      if (state === 'expired' || state === 'denied' || state === 'rejected' || state === 'cancelled') {
        emit({ kind: 'qr', status: state === 'expired' ? 'expired' : 'denied', mode: attempt.mode })
        stop()
        return
      }
      if (state === 'approved' || state === 'linked' || state === 'complete' || state === 'completed') {
        if (attempt.mode === 'approve') await finishApprove(data)
        else emit({ kind: 'qr', status: 'linked', mode: 'link' })
        stop()
        return
      }
      emit({ kind: 'qr', status: 'pending', mode: attempt.mode, expiresAt: attempt.expiresAt })
      schedule()
    } catch (error) {
      if (current !== attempt) return
      if (error.message === 'qrFailed' || error.message === 'authFailed') {
        emit({ kind: 'qr', status: 'failed', mode: attempt.mode })
        stop()
        return
      }
      schedule()
    } finally {
      if (polling === attempt) polling = null
    }
  }

  async function start({ mode, origin, access }) {
    if (mode !== 'approve' && mode !== 'link') throw new Error('invalidInput')
    stop()
    const created = await create(mode, origin, access)
    created.payload = payloadFor(origin, mode, created)
    current = created
    schedule()
    return publicChallenge(created)
  }

  function cancel() {
    const mode = current?.mode
    stop()
    if (mode) emit({ kind: 'qr', status: 'cancelled', mode })
  }

  return { start, cancel, pending: () => !!current }
}

module.exports = { qrAuth, payloadFor, CREATE_PATH, STATUS_PATH }
