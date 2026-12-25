'use strict'

const $ = id => document.getElementById(id)
const api = window.quick
const results = new Map()
let state, project, activity, toastTimer, loggingIn = false
let models = [], modelRequest = 0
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
  for (const id of ['generate', 'refine', 'build', 'settings', 'sign', 'types', 'all', 'example', 'model']) {
    $(id).disabled = waiting
  }
  for (const el of $('targets').querySelectorAll('input')) el.disabled = waiting
  $('auth').disabled = waiting
  $('auth').classList.toggle('connected', state.signedIn)
  $('auth').querySelector('span').textContent = t(loggingIn ? 'signingIn' : state.signedIn ? 'connected' : 'signIn')
  $('auth').querySelector('use').setAttribute('href', loggingIn ? '#cross' : '#person')
  $('auth').title = t(loggingIn ? 'cancelSignIn' : state.signedIn ? 'signOut' : 'signIn')
  $('auth').setAttribute('aria-label', $('auth').title)
  $('all').textContent = t(targets.length === 3 ? 'clearAll' : 'selectAll')
  $('build').disabled ||= !project || !targets.length
  $('generate').disabled ||= !targets.length
  $('refine').disabled ||= !targets.length
  $('buildHint').textContent = t(!project ? 'beforeBuild' : !state.hasToken ? 'needGitHub' : 'buildHint', { repo: state.repo })
  $('activity').hidden = !busy
  if (busy) {
    const detail = activity.events ? ' · ' + t('events', { count: activity.events }) : ''
    $('activity').querySelector('span').textContent = t(activity.phase) + detail
  }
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
  renderModels()
  for (const data of results.values()) renderResult(data)
  updateButtons()
}

function renderModels() {
  const chosen = $('model').value
  $('model').replaceChildren(new Option(t('automatic'), ''))
  models.forEach(({ provider, model }, index) => $('model').add(new Option(provider + ' / ' + model, String(index))))
  if (models[chosen]) $('model').value = chosen
}

async function refresh() {
  const sequence = ++modelRequest
  renderState(await call('state'))
  models = []
  renderModels()
  try {
    const catalog = await call('models')
    if (sequence === modelRequest) { models = catalog; renderModels() }
  } catch {
    if (state.signedIn && sequence === modelRequest) notify('modelsFailed')
  }
}

function showSettings() {
  $('core').value = state.core
  $('client').value = state.clientId
  $('repo').value = state.repo
  $('token').placeholder = state.hasToken ? t('tokenSaved') : ''
  $('remove').checked = false
  $('removeLabel').hidden = !state.hasToken
  $('configError').textContent = ''
  document.querySelector('.storage span').textContent = t(state.persistent ? 'encrypted' : 'memoryOnly')
  $('drawer').showModal()
}

$('settings').onclick = showSettings
$('close').onclick = () => $('drawer').close()
$('drawer').onclose = () => { $('token').value = '' }
$('config').onsubmit = async event => {
  event.preventDefault()
  const token = $('token').value.trim()
  $('token').value = ''
  try {
    const next = await call('save', {
      core: $('core').value.trim(), clientId: $('client').value.trim(), repo: $('repo').value.trim(),
      token, remove: $('remove').checked
    })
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
$('auth').onclick = async () => {
  try {
    if (loggingIn) {
      await call('cancelSignIn')
      loggingIn = false
      updateButtons()
    } else if (state.signedIn) {
      if (!await call('signOut')) notify('logoutFailed')
    } else {
      loggingIn = true
      updateButtons()
      if (!await call('signIn') && loggingIn) throw new Error('authFailed')
    }
  } catch (error) {
    loggingIn = false
    updateButtons()
    notify(errorKey(error))
  }
}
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
      description, type: type(), targets: selected(), ...models[$('model').value]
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
  try { await call('build', { targets, sign: $('sign').checked }) }
  catch (error) {
    for (const data of results.values()) if (!data.manifest) renderResult({ ...data, phase: errorKey(error) })
    notify(errorKey(error))
  } finally { activity = null; updateButtons() }
}

api.subscribe(data => {
  switch (data.kind) {
    case 'auth':
      loggingIn = false
      if (!data.ok) notify('authFailed')
      refresh()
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
