const { coreOrigin } = require('./security')
const { json } = require('./http')
const { normalizeRepos, createdRepo, validOwner } = require('../shared/repos')

const githubHeaders = token => ({
  Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10',
  Authorization: 'Bearer ' + token
})

async function githubJson(path, token, request, body) {
  const headers = githubHeaders(token)
  const options = { headers }
  if (body) {
    options.method = 'POST'
    options.headers = { ...headers, 'Content-Type': 'application/json' }
    options.body = JSON.stringify(body)
  }
  return json('https://api.github.com' + path, options, request)
}

async function listGitHubRepos(token, request = fetch) {
  const repos = []
  for (let page = 1; page <= 10; page++) {
    const batch = await githubJson('/user/repos?per_page=100&page=' + page +
      '&affiliation=owner,collaborator,organization_member', token, request)
    if (!Array.isArray(batch)) throw new Error('reposFailed')
    repos.push(...batch)
    if (batch.length < 100) break
  }
  return normalizeRepos(repos)
}

async function createGitHubRepo({ name, org, private: isPrivate }, token, request = fetch) {
  const path = org ? '/orgs/' + encodeURIComponent(org) + '/repos' : '/user/repos'
  if (org && !validOwner(org)) throw new Error('invalidInput')
  const data = await githubJson(path, token, request, { name, private: isPrivate !== false })
  return createdRepo(data, org ? org + '/' + name : null)
}

async function coreJson(origin, path, access, request, body) {
  if (!origin || coreOrigin(origin) !== origin) throw new Error('settings')
  const headers = { Accept: 'application/json', Authorization: 'Bearer ' + access }
  const options = { headers }
  if (body) {
    options.method = 'POST'
    options.headers = { ...headers, 'Content-Type': 'application/json' }
    options.body = JSON.stringify(body)
  }
  return json(origin + path, options, request)
}

async function listCoreRepos(origin, access, request = fetch) {
  return normalizeRepos(await coreJson(origin, '/api/github/repos', access, request))
}

async function createCoreRepo({ name, org, private: isPrivate }, origin, access, request = fetch) {
  const body = { name, private: isPrivate !== false }
  if (org) body.org = org
  const data = await coreJson(origin, '/api/github/repos', access, request, body)
  const fallback = org ? org + '/' + name : null
  return createdRepo(data, fallback)
}

module.exports = { listGitHubRepos, createGitHubRepo, listCoreRepos, createCoreRepo }
