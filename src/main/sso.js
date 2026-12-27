const { createHash, randomBytes } = require('node:crypto')
const { coreOrigin, external } = require('./security')
const { startLoopbackAuth } = require('./auth')

const flowTimeout = 180000
const random = () => randomBytes(32).toString('base64url')
const text = value => typeof value === 'string' && /^[!-~]{1,16384}$/.test(value)

/** Requests without cookies that report redirects instead of following them. Passing fields sends a form POST. */
function createRequest(net, timeout = 10000) {
  return (url, fields) => new Promise((resolve, reject) => {
    const request = net.request({
      url, method: fields ? 'POST' : 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store'
    })
    const timer = setTimeout(() => request.abort(), timeout)
    const settle = (done, value) => { clearTimeout(timer); done(value) }
    const fail = error => settle(reject, error || new Error('Request ended early'))
    request.on('error', fail)
    request.on('abort', () => fail())
    request.on('redirect', (status, method, location) => settle(resolve, { status, location, data: null }))
    request.on('response', response => {
      const chunks = []
      let size = 0
      response.on('error', fail)
      response.on('aborted', () => fail())
      response.on('data', chunk => {
        size += chunk.length
        if (size > 262144) request.abort()
        else chunks.push(chunk)
      })
      response.on('end', () => {
        let data = null
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
        settle(resolve, { status: response.statusCode, location: null, data })
      })
    })
    request.setHeader('Accept', 'application/json')
    if (!fields) return request.end()
    request.setHeader('Content-Type', 'application/x-www-form-urlencoded')
    request.end(new URLSearchParams(fields).toString())
  })
}

async function discoverCore(issuer, request) {
  if (!issuer || coreOrigin(issuer) !== issuer) throw new Error('Invalid Core origin')
  const { status, data } = await request(issuer + '/.well-known/openid-configuration')
  const methods = data?.code_challenge_methods_supported
  if (status !== 200 || data?.issuer !== issuer || (methods && (!Array.isArray(methods) || !methods.includes('S256'))) ||
      data.authorization_endpoint !== issuer + '/authorize' || data.token_endpoint !== issuer + '/token') {
    throw new Error('Invalid Core configuration')
  }
  return {
    issuer, authorizeUrl: data.authorization_endpoint, tokenUrl: data.token_endpoint,
    logoutUrl: data.end_session_endpoint === issuer + '/logout' ? data.end_session_endpoint : null
  }
}

function pkce(verifier = random()) {
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

// Only accept ID tokens from the pinned TLS token endpoint. Never accept one from a callback.
function idClaims(token, { issuer, clientId, nonce, sub }) {
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
  if (claims.iss !== issuer || ![claims.aud].flat().includes(clientId) || (claims.azp && claims.azp !== clientId) ||
      !text(claims.sub) || (sub && claims.sub !== sub) || (nonce && claims.nonce !== nonce) ||
      (!Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000)) throw new Error('Invalid Core ID token')
  return claims
}

/** Trades a code or refresh token for a session. An error with refused set means that Core ended the grant. */
async function exchange(request, grant, fields) {
  const { status, data } = await request(grant.tokenUrl, { client_id: grant.clientId, ...fields })
  if (status !== 200) {
    throw Object.assign(new Error('Core refused the token request'), { refused: data?.error === 'invalid_grant' })
  }
  if (!text(data?.access_token) || (!text(data.id_token) && !(grant.sub && data.id_token === undefined)) || !/^bearer$/i.test(data.token_type)) {
    throw new Error('Invalid Core token response')
  }
  const sub = data.id_token ? idClaims(data.id_token, grant).sub : grant.sub
  const { issuer, clientId, tokenUrl, logoutUrl } = grant
  return {
    issuer, clientId, tokenUrl, logoutUrl, sub,
    access: data.access_token, idToken: data.id_token ?? grant.idToken,
    refresh: text(data.refresh_token) ? data.refresh_token : grant.refresh ?? null,
    expires: Date.now() + (data.expires_in > 0 ? data.expires_in : 300) * 1000,
    email: grant.email || '', displayName: grant.displayName || '', avatarUrl: grant.avatarUrl || '',
    sessionCookie: grant.sessionCookie || null,
    // The saved account that this session came from, so its new tokens go back to it.
    ...(grant.accountId && { accountId: grant.accountId })
  }
}

function ssoManager({ settings, language, theme, request, open, vault, done, ended = () => {}, patience = 4000 }) {
  let flow
  let session = vault.read()
  const active = () => session && session.issuer === settings().core
  function usable(value) {
    return value && value.issuer === settings().core && text(value.clientId) &&
      text(value.access) && text(value.sub) && Number.isFinite(value.expires) &&
      value.tokenUrl === value.issuer + '/token' &&
      (!value.idToken || text(value.idToken)) &&
      (!value.logoutUrl || value.logoutUrl === value.issuer + '/logout')
  }
  if (!usable(session)) session = null

  // Core accepts each refresh token once, so its renewal is shared even when the person leaves the account and returns.
  const renewals = new Map()
  const grantOf = value => value.refresh || value
  const isOpen = value => !!session && grantOf(session) === grantOf(value)

  function save(next, renewed = false) {
    const last = next ? null : session
    session = next
    try { vault.save(next, { ended: last, renewed }) }
    finally { if (!next) ended() }
  }
  function cancel() {
    flow?.close()
    flow = null
  }
  function forget() {
    cancel()
    save(null)
  }
  async function signIn() {
    cancel()
    const { core, clientId } = settings()
    const attempt = flow = { close() {} }
    const state = random(), nonce = random()
    const { verifier, challenge } = pkce()
    try {
      const grant = { ...await discoverCore(core, request), clientId, nonce }
      if (flow !== attempt) return false
      const listener = await startLoopbackAuth({ state, language, theme, receive: async data => {
        if (flow !== attempt || data.state !== state) return
        clearTimeout(attempt.timer)
        let ok = false
        try {
          const next = await exchange(request, grant, {
            grant_type: 'authorization_code', code: data.code,
            redirect_uri: listener.redirectUri, code_verifier: verifier
          })
          if (flow !== attempt || settings().core !== core || settings().clientId !== clientId) return
          try {
            const claims = next.idToken ? idClaims(next.idToken, { ...grant, nonce: undefined, sub: next.sub }) : {}
            next.email = typeof claims.email === 'string' ? claims.email : ''
            next.displayName = typeof claims.name === 'string' ? claims.name : next.email
            next.avatarUrl = typeof claims.picture === 'string' ? claims.picture : ''
          } catch {}
          save(next)
          ok = true
        } catch {}
        if (flow === attempt) { flow = null; done(ok) }
      } })
      if (flow !== attempt) { listener.close(); return false }
      attempt.close = () => { clearTimeout(attempt.timer); listener.close() }
      attempt.timer = setTimeout(() => { if (flow === attempt) { cancel(); done(false) } }, flowTimeout)
      attempt.timer.unref()
      const params = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: listener.redirectUri,
        scope: 'openid profile email offline_access', state, nonce,
        code_challenge: challenge, code_challenge_method: 'S256', surface: 'desktop'
      })
      const url = external(grant.authorizeUrl + '?' + params, core)
      if (!url) throw new Error('Invalid Core URL')
      await open(url)
      return true
    } catch {
      if (flow === attempt) cancel()
      return false
    }
  }

  /** Uses tokens that another Blasto app already renewed. Core accepts each refresh token only once. */
  function takeNewer(active) {
    const tokens = vault.newer?.(active)
    if (!tokens) return null
    session = { ...active, ...tokens }
    // A renewal that is already running continues with these tokens, so callers must keep sharing it.
    if (renewals.has(grantOf(active))) renewals.set(grantOf(session), renewals.get(grantOf(active)))
    return session
  }

  /**
   * Core refuses a refresh token that another Blasto app used a moment earlier. That app may still be saving its new
   * tokens, so wait for them before treating the session as ended.
   */
  async function awaitNewer(active) {
    for (let left = patience; isOpen(active); left -= 200) {
      const renewed = takeNewer(active)
      if (renewed) return renewed
      if (left <= 0 || vault.newer?.(active) === null) return null
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    return null
  }

  async function refresh(previous) {
    const taken = takeNewer(previous)
    if (taken && Date.now() < taken.expires - 30000) return taken.access
    previous = taken || previous
    try {
      const next = await exchange(request, previous, { grant_type: 'refresh_token', refresh_token: previous.refresh })
      if (!isOpen(previous) || !active()) {
        // Core has already replaced the old tokens, so the account that was open keeps the new ones.
        vault.keep?.(next, previous.refresh)
        return null
      }
      save(next, true)
      return next.access
    } catch (error) {
      if (!isOpen(previous) || !active()) return null
      const renewed = error.refused && await awaitNewer(previous)
      if (renewed) return Date.now() < renewed.expires ? renewed.access : refresh(renewed)
      if (!isOpen(previous) || !active()) return null
      if (error.refused) save(null)
      return !error.refused && Date.now() < previous.expires ? previous.access : null
    }
  }
  function token() {
    if (!active()) return null
    if (Date.now() < session.expires - 30000) return session.access
    if (!session.refresh) {
      if (Date.now() < session.expires) return session.access
      save(null)
      return null
    }
    // Core refresh tokens are single use. Share one renewal across concurrent requests.
    const key = grantOf(session)
    if (!renewals.has(key)) {
      const renewal = {}
      renewals.set(key, renewal)
      renewal.promise = refresh(session).finally(() => {
        for (const [name, running] of renewals) if (running === renewal) renewals.delete(name)
      })
    }
    return renewals.get(key).promise
  }
  async function logout(previous) {
    if (!previous) return true
    // QR sign-in returns no ID token, and Core ignores a sign-out page visit that does not name the session.
    const named = text(previous.idToken)
    const url = named ? previous.logoutUrl : previous.issuer + '/revoke'
    if (!url) return false
    try {
      const { status } = await request(url, named
        ? { client_id: previous.clientId, id_token_hint: previous.idToken } : { token: previous.access })
      return status >= 200 && status < (named ? 400 : 300)
    } catch { return false }
  }
  async function signOut() {
    const previous = active() && session
    let cleared = true
    try { forget() } catch { cleared = false }
    const confirmed = await logout(previous)
    if (!cleared) throw new Error('logoutStorageFailed')
    return confirmed
  }
  function reload() {
    cancel()
    session = vault.read()
    if (!usable(session)) session = null
    return !!active()
  }
  function adopt(next) {
    cancel()
    if (!usable(next)) throw new Error('authFailed')
    save({
      issuer: next.issuer, clientId: next.clientId, tokenUrl: next.tokenUrl, logoutUrl: next.logoutUrl,
      sub: next.sub, access: next.access, refresh: next.refresh ?? null, idToken: next.idToken || '',
      expires: next.expires, email: next.email || '', displayName: next.displayName || next.email || next.sub,
      avatarUrl: next.avatarUrl || '', sessionCookie: next.sessionCookie || null
    })
    return true
  }
  return {
    signIn, signOut, token, forget, cancel, reload, adopt, endSession: logout,
    signedIn: () => !!active(), session: () => session
  }
}

module.exports = { createRequest, discoverCore, pkce, idClaims, ssoManager }
