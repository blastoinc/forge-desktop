'use strict'

const $ = id => document.getElementById(id)
const api = window.quick
const results = new Map()
let state, project, activity, toastTimer, loggingIn = false, addingAccount = false, loginFailed = false
let qrChallenge = null, qrMode = null, qrTick = null, qrBusy = false
let repos = [], repoSource = 'none', repoRequest = 0, repoIndex = -1
let settingsSession = 0, creatingRepo = false
const selected = () => [...$('targets').querySelectorAll('input:checked')].map(el => el.value)
const type = () => $('composer').elements.type.value
const t = (key, values = {}) => state.messages[key].replace(/{{(\w+)}}/g, (_, name) => values[name])
const node = (tag, text) => {
  const el = document.createElement(tag)
  if (text != null) el.textContent = text
  return el
}

async function call(name, input) {
  const result = await api[name](input)
  if (result.error) throw new Error(result.error)
  return result.value
}

function notify(key) {
  clearTimeout(toastTimer)
  $('toast').firstElementChild.textContent = t(key)
  $('toast').hidden = false
  toastTimer = setTimeout(() => { $('toast').hidden = true }, 6000)
}

function errorKey(error) {
  return Object.hasOwn(state.messages, error.message) ? error.message : 'invalidInput'
}

function updateButtons() {
  const busy = !!activity
  const waiting = busy || [...results.values()].some(row => row.downloading)
  const targets = selected()
  for (const id of ['generate', 'refine', 'build', 'settings', 'types', 'all', 'example']) {
    $(id).disabled = waiting
  }
  for (const el of $('targets').querySelectorAll('input')) el.disabled = waiting
  renderAccounts()
  renderLogin()
  $('all').textContent = t(targets.length === 3 ? 'clearAll' : 'selectAll')
  $('build').disabled ||= !project || !targets.length
  $('generate').disabled ||= !targets.length
  $('refine').disabled ||= !targets.length
  $('buildHint').textContent = t(!project ? 'beforeBuild' : !state.hasToken ? 'needGitHub' : 'buildHint', { repo: state.repo })
  if ($('githubAuth')) {
    $('githubAuth').hidden = !!state.hasGitHub || !!state.githubSigningIn
    $('githubAuth').disabled = waiting
    $('githubCancel').hidden = !state.githubSigningIn
    $('githubOut').hidden = !state.hasGitHub || !!state.githubSigningIn
    $('githubOut').disabled = waiting
    $('githubStatus').textContent = t(state.githubSigningIn ? 'githubSigningIn' :
      state.hasToken ? 'githubConnected' : state.hasGitHub ? 'githubOtherRepo' : 'needGitHub')
    $('githubCode').hidden = !state.githubUserCode
    $('githubCode').textContent = state.githubUserCode ? t('githubCode', { code: state.githubUserCode }) : ''
  }
  $('activity').hidden = !busy
  if (busy) {
    const detail = activity.events ? ' · ' + t('events', { count: activity.events }) : ''
    $('activity').querySelector('span').textContent = t(activity.phase) + detail
  }
}

function initials(account) {
  const source = (account?.displayName || account?.email || '?').trim()
  const parts = source.split(/[\s@._-]+/).filter(Boolean)
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase()
}

function hostOf(url) {
  try { return new URL(url).host } catch { return url || '' }
}

function closeAccountMenu() {
  $('accountPopover').hidden = true
}

function renderAccounts() {
  const signedIn = !!state.signedIn && !addingAccount
  $('accountMenu').hidden = !signedIn
  if (!signedIn) {
    closeAccountMenu()
    return
  }
  const active = state.activeAccount || {}
  $('accountInitials').textContent = initials(active)
  $('accountCurrentInitials').textContent = initials(active)
  $('accountName').textContent = active.displayName || active.email || t('connected')
  $('accountEmail').textContent = active.email || ''
  $('accountHost').textContent = hostOf(active.coreUrl || active.baseUrl || state.core)
  const list = $('accountList')
  list.replaceChildren()
  for (const account of state.accounts || []) {
    if (account.id === active.id) continue
    const button = node('button')
    button.type = 'button'
    button.className = 'accountChoice'
    const mark = node('span', initials(account))
    mark.className = 'avatar'
    const detail = node('div')
    detail.append(node('b', account.displayName || account.email), node('small', account.email || ''), node('small', hostOf(account.coreUrl || account.baseUrl)))
    button.append(mark, detail)
    button.onclick = async () => {
      closeAccountMenu()
      try { renderState(await call('switchAccount', { id: account.id })) }
      catch (error) { notify(errorKey(error)) }
    }
    list.append(button)
  }
  $('signOutAll').hidden = (state.accounts || []).length < 2
}

function drawQr(svg, challenge) {
  const ns = 'http://www.w3.org/2000/svg'
  svg.replaceChildren()
  if (!challenge?.rows?.length) return
  const size = challenge.size
  const quiet = 4
  const dim = size + quiet * 2
  svg.setAttribute('viewBox', '0 0 ' + dim + ' ' + dim)
  const background = document.createElementNS(ns, 'rect')
  background.setAttribute('width', dim)
  background.setAttribute('height', dim)
  background.setAttribute('fill', '#fff')
  svg.append(background)
  for (let y = 0; y < size; y++) {
    const row = challenge.rows[y] || ''
    for (let x = 0; x < size; x++) {
      if (row[x] !== '1') continue
      const cell = document.createElementNS(ns, 'rect')
      cell.setAttribute('x', x + quiet)
      cell.setAttribute('y', y + quiet)
      cell.setAttribute('width', '1')
      cell.setAttribute('height', '1')
      cell.setAttribute('fill', '#111')
      svg.append(cell)
    }
  }
}

function countdownText(expiresAt) {
  const seconds = Math.max(0, Math.ceil(((expiresAt || 0) - Date.now()) / 1000))
  const locale = state.language === 'es' ? 'es-ES' : 'en-US'
  return t('qrExpires', { seconds: new Intl.NumberFormat(locale).format(seconds) })
}

function stopQrTick() {
  clearInterval(qrTick)
  qrTick = null
}

function startQrTick() {
  stopQrTick()
  const paint = () => {
    if (!qrChallenge) return stopQrTick()
    const text = countdownText(qrChallenge.expiresAt)
    if (qrMode === 'approve') $('qrCountdown').textContent = text
    if (qrMode === 'link') $('linkCountdown').textContent = text
  }
  paint()
  qrTick = setInterval(paint, 1000)
}

function clearQr() {
  qrChallenge = null
  qrMode = null
  qrBusy = false
  stopQrTick()
  $('qrPanel').hidden = true
  $('qrCountdown').textContent = ''
  $('linkCountdown').textContent = ''
  $('linkStatus').textContent = ''
  if ($('linkDialog').open) $('linkDialog').close()
}

function renderLogin() {
  const show = !state.signedIn || addingAccount
  $('login').hidden = !show
  document.querySelector('main').hidden = show
  if (!$('blastoUrl').value) $('blastoUrl').value = state.lastBlastoUrl || ''
  const waiting = loggingIn || qrBusy || (qrMode === 'approve' && !!qrChallenge)
  $('loginSubmit').disabled = waiting
  $('loginSubmit').querySelector('span').textContent = t(loggingIn ? 'signingIn' : 'signInCore')
  $('loginQr').disabled = waiting
  $('passwordSubmit').disabled = waiting
  $('loginCancel').hidden = !loggingIn
  $('loginRetry').hidden = !loginFailed || waiting
  $('loginBack').hidden = !addingAccount || waiting
  $('loginError').textContent = loginFailed ? t(loginFailed) : ''
  $('qrPanel').hidden = !(qrMode === 'approve' && qrChallenge)
  $('loginForm').hidden = qrMode === 'approve' && !!qrChallenge
  $('loginQr').hidden = qrMode === 'approve' && !!qrChallenge
  $('moreOptions').hidden = qrMode === 'approve' && !!qrChallenge
}

function renderState(next) {
  state = next
  document.documentElement.lang = state.language
  document.documentElement.dataset.theme = state.theme
  $('language').value = state.language
  $('theme').value = state.theme
  $('themeIcon').setAttribute('href', '#' + ({ light: 'sun', dark: 'moon', system: 'screen' })[state.theme])
  for (const el of document.querySelectorAll('[data-text]')) el.textContent = t(el.dataset.text)
  for (const el of document.querySelectorAll('[data-label]')) {
    el.setAttribute('aria-label', t(el.dataset.label))
    el.title = t(el.dataset.label)
  }
  for (const el of document.querySelectorAll('[data-placeholder]')) el.placeholder = t(el.dataset.placeholder)
  if (!$('targets').childElementCount) {
    for (const [id, label] of Object.entries(state.labels)) {
      const row = node('label')
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      const use = document.createElementNS(icon.namespaceURI, 'use')
      use.setAttribute('href', '#' + label)
      icon.append(use)
      const box = node('input')
      box.type = 'checkbox'
      box.value = id
      box.checked = state.host === id
      row.append(icon, node('span'), box)
      $('targets').append(row)
    }
  }
  for (const row of $('targets').children) row.querySelector('span').textContent = t(state.labels[row.lastChild.value])
  for (const data of results.values()) renderResult(data)
  updateButtons()
}

async function refresh() {
  renderState(await call('state'))
}

function filterRepos(list, query) {
  const needle = query.trim().toLowerCase()
  return needle ? list.filter(repo => repo.full_name.toLowerCase().includes(needle)) : list.slice()
}

function hideRepoList() {
  $('repoList').hidden = true
  $('repo').setAttribute('aria-expanded', 'false')
  repoIndex = -1
}

function renderRepoList() {
  const list = $('repoList')
  list.replaceChildren()
  if (repoSource === 'none') {
    hideRepoList()
    return
  }
  const matches = filterRepos(repos, $('repo').value)
  if (!matches.length) {
    const empty = node('li', t('repoEmpty'))
    empty.className = 'empty'
    list.append(empty)
  } else {
    matches.forEach((repo, index) => {
      const item = node('li', repo.full_name)
      item.setAttribute('role', 'option')
      item.setAttribute('aria-selected', String(index === repoIndex))
      item.onmousedown = event => {
        event.preventDefault()
        $('repo').value = repo.full_name
        $('repoSummary').textContent = repo.full_name
        hideRepoList()
      }
      list.append(item)
    })
  }
  list.hidden = false
  $('repo').setAttribute('aria-expanded', 'true')
}

function setRepoPicker(enabled) {
  $('createRepo').hidden = !enabled
  if (!enabled) {
    $('createRepoForm').hidden = true
    hideRepoList()
  }
}

async function loadRepos() {
  const sequence = ++repoRequest
  try {
    const result = await call('listRepos')
    if (sequence !== repoRequest) return
    repoSource = result.source
    repos = Array.isArray(result.repos) ? result.repos : []
    setRepoPicker(repoSource !== 'none')
    if (repoSource !== 'none' && document.activeElement === $('repo')) renderRepoList()
  } catch (error) {
    if (sequence !== repoRequest) return
    repoSource = 'none'
    repos = []
    setRepoPicker(false)
    if ($('drawer').open) $('configError').textContent = t(errorKey(error) === 'invalidInput' ? 'reposFailed' : errorKey(error))
  }
}

function showSettings() {
  settingsSession++
  creatingRepo = false
  $('confirmCreateRepo').disabled = false
  $('repo').value = state.repo
  $('repoSummary').textContent = state.repo
  $('repoOptions').open = false
  $('configError').textContent = ''
  $('newRepoName').value = $('newRepoOrg').value = ''
  $('newRepoPrivate').checked = true
  $('createRepoForm').hidden = true
  document.querySelector('.storage span').textContent = t(state.persistent ? 'encrypted' : 'memoryOnly')
  setRepoPicker(false)
  $('drawer').showModal()
}

$('repoOptions').ontoggle = () => {
  if ($('repoOptions').open) loadRepos()
  else { repoRequest++; hideRepoList() }
}
$('repo').oninvalid = () => { $('repoOptions').open = true }
$('settings').onclick = showSettings
$('close').onclick = () => $('drawer').close()
$('drawer').onclose = () => {
  settingsSession++
  repoRequest++
  creatingRepo = false
  $('confirmCreateRepo').disabled = false
  hideRepoList()
  $('createRepoForm').hidden = true
}
$('drawer').oncancel = event => {
  if ($('repoList').hidden) return
  event.preventDefault()
  hideRepoList()
}
$('repo').onfocus = () => { if (repoSource !== 'none') renderRepoList() }
$('repo').oninput = () => { $('repoSummary').textContent = $('repo').value; if (repoSource !== 'none') { repoIndex = -1; renderRepoList() } }
$('repo').onblur = () => { setTimeout(hideRepoList, 120) }
$('repo').onkeydown = event => {
  if (repoSource === 'none' || $('repoList').hidden) return
  const matches = filterRepos(repos, $('repo').value)
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    repoIndex = Math.min(matches.length - 1, repoIndex + 1)
    renderRepoList()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    repoIndex = Math.max(0, repoIndex - 1)
    renderRepoList()
  } else if (event.key === 'Enter' && repoIndex >= 0 && matches[repoIndex]) {
    event.preventDefault()
    $('repo').value = matches[repoIndex].full_name
    $('repoSummary').textContent = $('repo').value
    hideRepoList()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    hideRepoList()
  }
}
$('createRepo').onclick = () => {
  hideRepoList()
  $('createRepoForm').hidden = false
  $('newRepoName').focus()
}
$('confirmCreateRepo').onclick = async () => {
  if (creatingRepo) return
  $('configError').textContent = ''
  const session = settingsSession
  const selectedRepo = $('repo').value
  creatingRepo = true
  $('confirmCreateRepo').disabled = true
  try {
    const created = await call('createRepo', {
      name: $('newRepoName').value.trim(),
      org: $('newRepoOrg').value.trim(),
      private: $('newRepoPrivate').checked
    })
    if (session !== settingsSession || !$('drawer').open) return
    if (!repos.some(repo => repo.full_name === created.full_name)) repos.push(created)
    repos.sort((a, b) => a.full_name.localeCompare(b.full_name, 'en', { sensitivity: 'base' }))
    if ($('repo').value !== selectedRepo) return
    $('repo').value = created.full_name
    $('repoSummary').textContent = created.full_name
    $('createRepoForm').hidden = true
    notify('repoCreated')
  } catch (error) {
    if (session !== settingsSession || !$('drawer').open) return
    $('configError').textContent = t(errorKey(error) === 'invalidInput' ? 'createRepoFailed' : errorKey(error))
  } finally {
    if (session === settingsSession) {
      creatingRepo = false
      $('confirmCreateRepo').disabled = false
    }
  }
}
for (const id of ['newRepoName', 'newRepoOrg']) {
  $(id).onkeydown = event => { if (event.key === 'Enter') event.preventDefault() }
}
$('githubAuth').onclick = async () => {
  $('configError').textContent = ''
  try {
    if (!state.signedIn) throw new Error('needAuth')
    const started = call('signInGitHub')
    renderState({ ...state, githubSigningIn: true, githubUserCode: null })
    await started
    renderState(await call('state'))
  } catch (error) { $('configError').textContent = t(errorKey(error)) }
}
$('githubCancel').onclick = async () => {
  renderState(await call('cancelGitHubSignIn'))
}
$('githubOut').onclick = async () => {
  try {
    renderState(await call('signOutGitHub'))
    if ($('repoOptions').open) loadRepos()
  } catch (error) { $('configError').textContent = t(errorKey(error)) }
}
$('config').onsubmit = async event => {
  event.preventDefault()
  try {
    const next = await call('save', { repo: $('repo').value.trim() })
    $('drawer').close()
    renderState(next)
    notify('saved')
    await refresh()
  } catch (error) { $('configError').textContent = t(errorKey(error)) }
}
$('update').onclick = () => call('update')
$('language').onchange = $('theme').onchange = async () => {
  renderState(await call('preferences', { language: $('language').value, theme: $('theme').value }))
}
async function startSignIn() {
  loginFailed = false
  loggingIn = true
  clearQr()
  updateButtons()
  try {
    if (!await call('signIn', { url: $('blastoUrl').value })) throw new Error('authFailed')
  } catch (error) {
    loggingIn = false
    loginFailed = errorKey(error) === 'invalidInput' ? 'invalidBlastoUrl' : errorKey(error)
    updateButtons()
  }
}
async function startQr(mode) {
  loginFailed = false
  qrBusy = true
  updateButtons()
  try {
    const challenge = mode === 'link'
      ? await call('startQrLink')
      : await call('startQrSignIn', { url: $('blastoUrl').value })
    qrChallenge = challenge
    qrMode = mode
    if (mode === 'approve') drawQr($('qrImage'), challenge)
    else {
      drawQr($('linkQr'), challenge)
      $('linkStatus').textContent = t('qrLinkWaiting')
      if (!$('linkDialog').open) $('linkDialog').showModal()
    }
    startQrTick()
  } catch (error) {
    loginFailed = errorKey(error) === 'invalidInput' ? 'invalidBlastoUrl' : errorKey(error)
    if (mode === 'link') notify(errorKey(error) === 'invalidInput' ? 'qrFailed' : errorKey(error))
  } finally {
    qrBusy = false
    updateButtons()
  }
}
$('loginForm').onsubmit = event => { event.preventDefault(); startSignIn() }
$('passwordForm').onsubmit = event => {
  event.preventDefault()
  $('password').value = ''
  startSignIn()
}
$('loginQr').onclick = () => startQr('approve')
$('qrRefresh').onclick = () => startQr('approve')
$('qrCancel').onclick = async () => {
  await call('cancelQr')
  clearQr()
  updateButtons()
}
$('loginRetry').onclick = startSignIn
$('loginCancel').onclick = async () => {
  await call('cancelSignIn')
  loggingIn = false
  updateButtons()
}
$('loginBack').onclick = async () => {
  addingAccount = false
  loginFailed = false
  loggingIn = false
  clearQr()
  try { renderState(await call('cancelAddAccount')) }
  catch (error) { notify(errorKey(error)); updateButtons() }
}
$('accountButton').onclick = event => {
  event.stopPropagation()
  $('accountPopover').hidden = !$('accountPopover').hidden
}
$('addAccount').onclick = async () => {
  closeAccountMenu()
  addingAccount = true
  loginFailed = false
  clearQr()
  $('blastoUrl').value = state.lastBlastoUrl || ''
  await call('addAccount')
  updateButtons()
  $('blastoUrl').focus()
}
$('linkDevice').onclick = () => {
  closeAccountMenu()
  startQr('link')
}
$('linkRefresh').onclick = () => startQr('link')
$('linkClose').onclick = async () => {
  await call('cancelQr')
  clearQr()
}
$('signOut').onclick = async () => {
  closeAccountMenu()
  try {
    if (!await call('signOut')) notify('logoutFailed')
    await refresh()
  } catch (error) { notify(errorKey(error)) }
}
$('signOutAll').onclick = async () => {
  closeAccountMenu()
  try {
    renderState(await call('signOutAll'))
  } catch (error) { notify(errorKey(error)) }
}
document.addEventListener('click', event => {
  if (!$('accountMenu').contains(event.target)) closeAccountMenu()
})
$('description').oninput = () => { $('counter').textContent = $('description').value.length + ' / 4000' }
$('example').onclick = () => {
  $('description').value = t(type() === 'cli' ? 'exampleCli' : 'exampleDesktop')
  $('description').oninput()
  $('description').focus()
}
$('all').onclick = () => {
  const check = selected().length < 3
  for (const box of $('targets').querySelectorAll('input')) box.checked = check
  updateButtons()
}
$('targets').onchange = updateButtons
$('toast').querySelector('button').onclick = () => { $('toast').hidden = true }
$('stop').onclick = () => call('cancel')

function preview(next) {
  project = next
  $('files').hidden = !next
  $('empty').hidden = !!next
  $('projectName').textContent = next?.name ?? 'Blasto 0.7.0'
  $('projectName').title = next ? t(next.type) : 'Blasto 0.7.0'
  $('tabs').replaceChildren()
  $('refineText').value = $('source').textContent = ''
  results.clear()
  $('results').replaceChildren()
  if (!next) return
  for (const file of next.files) {
    const tab = node('button', file.path)
    tab.onclick = () => {
      for (const item of $('tabs').children) item.setAttribute('aria-pressed', String(item === tab))
      $('source').textContent = file.content
      $('source').parentElement.scrollTo(0, 0)
    }
    $('tabs').append(tab)
    if (file.path === 'src/main.blasto') tab.click()
  }
}

$('copyCode').onclick = async () => {
  try { await navigator.clipboard.writeText($('source').textContent); notify('copied') }
  catch { window.getSelection().selectAllChildren($('source')) }
}

async function generate(refine) {
  if (!state.signedIn) { notify('needAuth'); return }
  activity = { phase: 'submitting' }
  updateButtons()
  try {
    const description = $(refine ? 'refineText' : 'description').value
    preview(await call(refine ? 'refine' : 'generate', {
      description, type: type(), targets: selected()
    }))
  } catch (error) { notify(errorKey(error)) }
  finally { activity = null; updateButtons() }
}
$('composer').onsubmit = event => { event.preventDefault(); generate(false) }
$('refinement').onsubmit = event => { event.preventDefault(); generate(true) }

function renderResult(data) {
  const { target, phase, manifest, downloading, percent, verified } = data
  results.set(target, data)
  const id = 'result-' + target
  const row = $(id) ?? node('div')
  row.id = id
  row.className = 'result row'
  const detail = node('div')
  detail.append(node('b', t(state.labels[target])))
  row.replaceChildren(detail)
  if (manifest) {
    const badge = node('small', t(manifest.signing_status))
    badge.className = manifest.signing_status
    const digest = node('code', 'SHA-256 ' + manifest.sha256)
    digest.title = manifest.sha256
    detail.append(badge, digest)
    const button = node('button', downloading ? t('downloading', { percent }) : t(verified ? 'verified' : 'download'))
    button.disabled = downloading
    button.onclick = async () => {
      data.downloading = true
      data.percent = 0
      renderResult(data)
      updateButtons()
      try { await call('download', target); data.verified = true }
      catch (error) { notify(errorKey(error)) }
      finally {
        data.downloading = false
        if (results.has(target)) renderResult(data)
        updateButtons()
      }
    }
    row.append(button)
  } else row.append(node('small', t(phase)))
  if (!row.parentNode) $('results').append(row)
}

$('build').onclick = async () => {
  if (!state.hasToken) { showSettings(); return }
  activity = { phase: 'building' }
  const targets = selected()
  results.clear()
  $('results').replaceChildren()
  for (const target of targets) renderResult({ target, phase: 'queued' })
  updateButtons()
  try { await call('build', { targets }) }
  catch (error) {
    for (const data of results.values()) if (!data.manifest) renderResult({ ...data, phase: errorKey(error) })
    notify(errorKey(error))
  } finally { activity = null; updateButtons() }
}

api.subscribe(data => {
  switch (data.kind) {
    case 'auth':
      loggingIn = false
      addingAccount = false
      loginFailed = data.ok ? false : 'authFailed'
      if (data.ok) clearQr()
      refresh()
      break
    case 'qr':
      if (data.status === 'pending' || data.status === 'cancelled') break
      if (data.status === 'linked') {
        $('linkStatus').textContent = t('qrLinked')
        qrChallenge = null
        stopQrTick()
        break
      }
      if (data.mode === 'approve') {
        loginFailed = data.status === 'expired' ? 'qrExpired' : data.status === 'denied' ? 'qrDenied' : 'qrFailed'
        clearQr()
        updateButtons()
      } else if ($('linkDialog').open) {
        $('linkStatus').textContent = t(data.status === 'expired' ? 'qrExpired' : data.status === 'denied' ? 'qrDenied' : 'qrFailed')
        qrChallenge = null
        stopQrTick()
      }
      break
    case 'accounts':
      refresh()
      break
    case 'github':
      if (!data.ok) notify('githubAuthFailed')
      refresh().then(() => { if ($('drawer').open && $('repoOptions').open) loadRepos() })
      break
    case 'reset':
      loggingIn = false
      preview(null)
      refresh()
      break
    case 'clearBuild':
      results.clear()
      $('results').replaceChildren()
      break
    case 'generation':
      activity = data
      updateButtons()
      break
    case 'build':
      renderResult(data)
      break
    case 'download': {
      const row = results.get(data.target)
      if (row) { row.percent = data.percent; renderResult(row) }
      break
    }
  }
})
refresh()
