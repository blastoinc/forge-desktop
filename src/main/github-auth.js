const { setTimeout: wait } = require('node:timers/promises')
const { coreOrigin, githubDevice } = require('./security')
const { validToken } = require('../shared/repos')

const DEVICE = 'https://github.com/login/device'
const DEVICE_CODE = 'https://github.com/login/device/code'
const TOKEN_URL = 'https://github.com/login/oauth/access_token'
const START = '/api/connectors/oauth/github/start'
const flowTimeout = 600000
const requestTimeout = 30000

function withTimeout(signal, ms = requestTimeout) {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function userCancelled(signal) {
  return !!signal?.aborted
}

function clientIdFrom(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.pathname !== '/login/oauth/authorize') return null
    const id = url.searchParams.get('client_id')
    return id && /^[\w.-]{1,100}$/.test(id) ? id : null
  } catch { return null }
}

function brokerStart(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'oauth.blasto.dev' && url.pathname === '/start/github' &&
      !url.username && !url.password && !url.hash
  } catch { return false }
}

function startPayload(data) {
  if (!data || typeof data !== 'object') return null
  if (typeof data.authorize_url === 'string') return data
  if (data.data && typeof data.data.authorize_url === 'string') return data.data
  return null
}

async function readJson(request, url, options = {}) {
  const response = await request(url, {
    cache: 'no-store', credentials: 'omit', redirect: options.redirect || 'error',
    signal: withTimeout(options.signal, options.timeout),
    method: options.method, headers: options.headers, body: options.body
  })
  const location = response.headers?.get?.('location') || response.headers?.get?.('Location') || null
  let data = null
  try { data = await response.json() } catch {}
  return { ok: response.ok, status: response.status, data, location }
}

async function form(request, url, fields, signal, timeout) {
  return readJson(request, url, {
    method: 'POST', signal, timeout,
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString()
  })
}

function githubAuthManager({ settings, sso, vault, open, emit = () => {}, request = fetch, pause = wait, timeout = requestTimeout }) {
  let flow

  function cancel() {
    flow?.abort.abort()
    flow = null
  }

  async function clientId(signal) {
    const origin = settings().core
    if (!coreOrigin(origin) || origin !== settings().core) throw new Error('githubAuthFailed')
    const access = await sso.token()
    if (!access || !sso.signedIn()) throw new Error('needAuth')
    const started = await readJson(request, origin + START, {
      method: 'POST', signal, timeout,
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: '{}'
    })
    const payload = startPayload(started.data)
    if (!started.ok || !payload) throw new Error('githubAuthFailed')
    let authorize = payload.authorize_url
    let id = clientIdFrom(authorize)
    if (!id && brokerStart(authorize)) {
      const hop = await readJson(request, authorize, { redirect: 'manual', signal, timeout, headers: { Accept: 'application/json' } })
      authorize = hop.location
      id = clientIdFrom(authorize)
    }
    if (!id) throw new Error('githubAuthFailed')
    return id
  }

  async function poll(attempt, device, signal) {
    const deadline = Date.now() + Math.min(flowTimeout, (device.expires_in > 0 ? device.expires_in : 900) * 1000)
    let interval = Math.max(5, Number(device.interval) || 5) * 1000
    while (Date.now() < deadline) {
      await pause(interval, undefined, { signal })
      if (flow !== attempt) return null
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('timedOut')
      let result
      try {
        result = await readJson(request, TOKEN_URL, {
          method: 'POST', signal, timeout: Math.min(timeout, remaining),
          headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: attempt.clientId, device_code: device.device_code,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
          }).toString()
        })
      } catch (error) {
        if (userCancelled(signal)) throw error
        if (error.name === 'AbortError' || error.name === 'TimeoutError') throw new Error('timedOut')
        throw error
      }
      const token = result.data?.access_token
      if (validToken(token)) return token
      const error = result.data?.error
      if (error === 'authorization_pending') continue
      if (error === 'slow_down') {
        interval += 5000
        continue
      }
      throw new Error('githubAuthFailed')
    }
    throw new Error('timedOut')
  }

  async function finish(attempt) {
    try {
      const token = await poll(attempt, attempt.device, attempt.abort.signal)
      if (flow !== attempt || !token) return
      vault.save({ token })
      flow = null
      emit({ kind: 'github', ok: true })
    } catch (error) {
      if (flow !== attempt) return
      flow = null
      emit({ kind: 'github', ok: false })
    }
  }

  async function signIn() {
    cancel()
    if (!sso.signedIn()) throw new Error('needAuth')
    const attempt = flow = { abort: new AbortController(), userCode: null, clientId: null, device: null }
    emit({ kind: 'github' })
    try {
      attempt.clientId = await clientId(attempt.abort.signal)
      if (flow !== attempt) return false
      const started = await form(request, DEVICE_CODE, { client_id: attempt.clientId, scope: 'repo' }, attempt.abort.signal, timeout)
      const device = started.data
      if (!started.ok || typeof device?.device_code !== 'string' || !/^[A-Za-z0-9-]{8,20}$/.test(device.user_code || '')) {
        throw new Error('githubAuthFailed')
      }
      const complete = device.verification_uri_complete
      const basic = device.verification_uri
      const target = complete ? githubDevice(complete) : basic ? githubDevice(basic) : githubDevice(DEVICE)
      if (!target) throw new Error('githubAuthFailed')
      attempt.device = device
      attempt.userCode = device.user_code
      await open(target)
      if (flow !== attempt) return false
      finish(attempt)
      return true
    } catch (error) {
      const cancelled = userCancelled(attempt.abort.signal)
      if (flow === attempt) cancel()
      if (cancelled) throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      if (error.name === 'AbortError' || error.name === 'TimeoutError') throw new Error('timedOut')
      throw error
    }
  }

  function signOut() {
    cancel()
    vault.save(null)
    return true
  }

  return {
    signIn, cancel, signOut,
    pending: () => !!flow,
    userCode: () => flow?.userCode || null
  }
}

module.exports = { githubAuthManager, clientIdFrom }
