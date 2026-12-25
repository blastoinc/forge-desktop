const NAME = /^[a-z0-9_][a-z0-9_.-]{0,99}$/i
const OWNER = /^[a-z0-9][a-z0-9-]{0,38}$/i
const TOKEN = /^[\w.-]{1,512}$/
const REPO = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_][a-z0-9_.-]{0,99}$/i

function validRepo(value) {
  return typeof value === 'string' && REPO.test(value)
}

function validName(value) {
  return typeof value === 'string' && NAME.test(value)
}

function validOwner(value) {
  return typeof value === 'string' && OWNER.test(value)
}

function validToken(value) {
  return typeof value === 'string' && TOKEN.test(value)
}

function repoName(entry) {
  if (typeof entry === 'string') return validRepo(entry) ? entry : null
  if (!entry || typeof entry !== 'object') return null
  if (typeof entry.full_name === 'string' && validRepo(entry.full_name)) return entry.full_name
  const owner = typeof entry.owner === 'string' ? entry.owner : entry.owner?.login
  if (validOwner(owner) && validName(entry.name)) return owner + '/' + entry.name
  return null
}

function normalizeRepos(data) {
  const items = Array.isArray(data) ? data : Array.isArray(data?.repos) ? data.repos :
    Array.isArray(data?.data) ? data.data : Array.isArray(data?.data?.repos) ? data.data.repos : null
  if (!items) throw new Error('reposFailed')
  const seen = new Set()
  const repos = []
  for (const entry of items) {
    const full_name = repoName(entry)
    if (!full_name || seen.has(full_name.toLowerCase())) continue
    seen.add(full_name.toLowerCase())
    repos.push({
      full_name,
      private: entry && typeof entry === 'object' ? entry.private === true : false
    })
  }
  return repos.sort((a, b) => a.full_name.localeCompare(b.full_name, 'en', { sensitivity: 'base' }))
}

function filterRepos(repos, query) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (!Array.isArray(repos)) return []
  if (!needle) return repos.slice()
  return repos.filter(repo => typeof repo?.full_name === 'string' && repo.full_name.toLowerCase().includes(needle))
}

function createdRepo(data, fallback) {
  const name = repoName(data) || repoName(data?.repo) || repoName(data?.data) || repoName(data?.data?.repo)
  if (name) return { full_name: name, private: data?.private === true || data?.repo?.private === true || data?.data?.private === true }
  if (validRepo(fallback)) return { full_name: fallback, private: true }
  throw new Error('createRepoFailed')
}

function createInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalidInput')
  const keys = Object.keys(input)
  if (keys.some(key => !['name', 'org', 'private', 'token'].includes(key))) throw new Error('invalidInput')
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const org = input.org == null || input.org === '' ? '' : typeof input.org === 'string' ? input.org.trim() : null
  if (!validName(name) || org === null || (org && !validOwner(org))) throw new Error('invalidInput')
  if (input.private != null && typeof input.private !== 'boolean') throw new Error('invalidInput')
  if (input.token != null && input.token !== '' && !validToken(input.token)) throw new Error('invalidInput')
  return { name, org, private: input.private !== false, token: input.token || '' }
}

function listInput(input) {
  if (input == null) return { token: '' }
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('invalidInput')
  if (Object.keys(input).some(key => key !== 'token')) throw new Error('invalidInput')
  if (input.token != null && input.token !== '' && !validToken(input.token)) throw new Error('invalidInput')
  return { token: input.token || '' }
}

module.exports = {
  validName, validOwner, validToken, repoName, normalizeRepos, filterRepos, createdRepo, createInput, listInput
}
