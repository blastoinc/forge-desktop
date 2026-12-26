const { generator } = require('./generator')
const { builder } = require('./builder')
const { download } = require('./downloads')
const { currentRepo, settings } = require('./store')
const { listGitHubRepos, createGitHubRepo, listCoreRepos, createCoreRepo } = require('./repos')
const { catalogs, negotiate } = require('../shared/i18n')
const { TARGETS } = require('../shared/project')
const { listInput, createInput } = require('../shared/repos')

const labels = Object.fromEntries(Object.entries(TARGETS).map(([id, value]) => [id, value.label]))
const safeErrors = new Set(['invalidProject', 'invalidInput', 'needAuth', 'needGitHub', 'timedOut',
  'checksumFailed', 'invalidArchive', 'generationFailed', 'busy', 'cancelled', 'logoutStorageFailed',
  'reposFailed', 'createRepoFailed'])

function controller({ store, github, sso, languages, appearance, downloads, show, emit, update, request = fetch }) {
  let project, builds, active
  const fetching = new Map()
  const language = () => negotiate(store.get().language, languages)
  const credentials = () => {
    const secret = github.read()
    return secret && currentRepo(secret.repo) === store.get().repo ? secret.token : null
  }
  const savedToken = () => github.read()?.token || null
  function draftToken(value) {
    return value || savedToken()
  }
  async function coreAccess() {
    if (!sso.signedIn()) return null
    const origin = store.get().core
    const access = await sso.token()
    return access && store.get().core === origin ? { origin, access } : null
  }
  function snapshot() {
    return {
      ...store.get(), language: language(), labels, messages: catalogs[language()],
      host: Object.keys(TARGETS).find(key => TARGETS[key].platform === process.platform),
      hasToken: !!credentials(), persistent: github.secure(), signedIn: sso.signedIn()
    }
  }
  function reset() {
    active?.abort()
    for (const transfer of fetching.values()) transfer.abort()
    active = project = builds = null
    emit({ kind: 'reset' })
  }
  function save(input) {
    if (active || fetching.size) throw new Error('busy')
    const { core, clientId, repo, token, remove } = input
    if (typeof token !== 'string' || (token && !/^[\w.-]{1,512}$/.test(token)) || typeof remove !== 'boolean') {
      throw new Error('invalidInput')
    }
    const old = store.get()
    const next = settings({ ...old, core, clientId, repo })
    if (old.core !== next.core || old.clientId !== next.clientId) sso.forget()
    if (old.repo !== next.repo || token || remove) {
      github.save(token && !remove ? { repo: next.repo, token } : null)
      builds = null
      emit({ kind: 'clearBuild' })
    }
    store.save(next)
    return snapshot()
  }
  function preferences({ theme, language }) {
    store.save({ theme, language })
    appearance(theme)
    return snapshot()
  }
  function core(signal) {
    const origin = store.get().core
    return generator({ origin, token: () => store.get().core === origin ? sso.token() : null, request, signal })
  }
  async function models() {
    const api = core()
    const data = await api.capabilities()
    if (!sso.signedIn() || data?.capabilities?.ai_model_catalog === false) return []
    return api.models()
  }
  async function listRepos(input) {
    const { token } = listInput(input)
    const githubToken = draftToken(token)
    if (githubToken) return { source: 'github', repos: await listGitHubRepos(githubToken, request) }
    const session = await coreAccess()
    if (session) return { source: 'core', repos: await listCoreRepos(session.origin, session.access, request) }
    return { source: 'none', repos: [] }
  }
  async function createRepo(input) {
    const options = createInput(input)
    const githubToken = draftToken(options.token)
    if (githubToken) return createGitHubRepo(options, githubToken, request)
    const session = await coreAccess()
    if (session) return createCoreRepo(options, session.origin, session.access, request)
    throw new Error('needGitHub')
  }
  async function exclusive(action) {
    if (active || fetching.size) throw new Error('busy')
    const task = active = new AbortController()
    try {
      return await action(task.signal)
    } finally {
      if (active === task) active = null
    }
  }
  function generate(input, refine) {
    return exclusive(async signal => {
      const current = refine ? project : null
      if (refine && !current) throw new Error('invalidInput')
      const next = await core(signal).generate({ ...input, type: current?.type ?? input.type },
        data => emit({ kind: 'generation', ...data }), current)
      signal.throwIfAborted()
      project = next
      builds = null
      return { name: next.name, type: next.type, files: next.files }
    })
  }
  function build({ targets, sign }) {
    return exclusive(async signal => {
      if (!project) throw new Error('invalidInput')
      builds = builder({ repo: store.get().repo, token: credentials(), request, signal })
      await builds.build(project, { targets, sign }, data => emit({ kind: 'build', ...data }))
    })
  }
  async function saveBinary(target) {
    const source = builds?.artifact(target)
    if (!source || fetching.has(target)) throw new Error('invalidInput')
    const transfer = new AbortController()
    fetching.set(target, transfer)
    try {
      const file = await download({ ...source, signal: transfer.signal }, downloads,
        percent => emit({ kind: 'download', target, percent }))
      transfer.signal.throwIfAborted()
      show(file)
    } finally { fetching.delete(target) }
  }
  const actions = {
    state: snapshot, save, preferences, models, listRepos, createRepo,
    signIn: () => sso.signIn(), cancelSignIn: () => sso.cancel(), signOut: () => sso.signOut(),
    generate: input => generate(input, false), refine: input => generate(input, true),
    build, download: saveBinary, cancel: () => active?.abort(), update: () => update(true)
  }
  async function invoke(name, input) {
    try {
      if (!Object.hasOwn(actions, name)) throw new Error('invalidInput')
      return { value: await actions[name](input) }
    } catch (error) {
      const fallback = {
        signIn: 'authFailed', signOut: 'logoutFailed', generate: 'generationFailed', refine: 'generationFailed',
        build: 'buildFailed', download: 'downloadFailed', models: 'modelsFailed', save: 'settingsFailed',
        listRepos: 'reposFailed', createRepo: 'createRepoFailed'
      }[name] || 'invalidInput'
      const code = error.name === 'AbortError' ? 'cancelled' :
        safeErrors.has(error.message) ? error.message : fallback
      return { error: code }
    }
  }
  return { invoke, reset, channels: Object.keys(actions) }
}

module.exports = { controller }
