const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { controller } = require('../src/main/controller')
const { createStore, defaults } = require('../src/main/store')
const { listGitHubRepos, createGitHubRepo, listCoreRepos, createCoreRepo } = require('../src/main/repos')
const { filterRepos, normalizeRepos, createInput } = require('../src/shared/repos')
const { temp, token } = require('./fixtures')

const core = 'https://core.example'
const repos = [
  { full_name: 'blastoinc/forge-desktop', private: true },
  { full_name: 'blastoinc/core', private: true },
  { full_name: 'octocat/hello', private: false }
]

test('repo listing keeps owner/name values and filters them live', () => {
  assert.deepEqual(normalizeRepos([
    { full_name: 'Blastoinc/Core', private: true, html_url: 'https://github.com/Blastoinc/Core' },
    { owner: { login: 'octocat' }, name: 'hello', private: false },
    { full_name: 'not a repo' },
    'blastoinc/core'
  ]).map(repo => repo.full_name), ['Blastoinc/Core', 'octocat/hello'])
  assert.deepEqual(filterRepos(repos, 'CORE').map(repo => repo.full_name), ['blastoinc/core'])
  assert.deepEqual(filterRepos(repos, '  octo ').map(repo => repo.full_name), ['octocat/hello'])
  assert.equal(filterRepos(repos, '').length, 3)
  assert.deepEqual(filterRepos(repos, 'missing'), [])
  assert.throws(() => createInput({ name: '../x' }))
  assert.deepEqual(createInput({ name: 'demo' }), { name: 'demo', org: '', private: true })
  assert.throws(() => createInput({ name: 'demo', token: 'abc' }))
})

test('GitHub token listing paginates user repos and create uses the user or org route', async () => {
  const calls = []
  const request = async (url, init) => {
    calls.push([url, init.method || 'GET', init.headers.Authorization, init.body && JSON.parse(init.body)])
    assert.equal(init.headers.Authorization, 'Bearer ' + token)
    if (url.startsWith('https://api.github.com/user/repos?')) {
      const page = Number(new URL(url).searchParams.get('page'))
      if (page === 1) return Response.json(Array.from({ length: 100 }, (_, i) => ({ full_name: 'owner/repo-' + i, private: true })))
      return Response.json([{ full_name: 'blastoinc/core', private: true }])
    }
    if (url === 'https://api.github.com/user/repos' && init.method === 'POST') {
      return Response.json({ full_name: 'octocat/demo', private: true }, { status: 201 })
    }
    if (url === 'https://api.github.com/orgs/blastoinc/repos' && init.method === 'POST') {
      return Response.json({ full_name: 'blastoinc/demo', private: true }, { status: 201 })
    }
    assert.fail(url)
  }
  const listed = await listGitHubRepos(token, request)
  assert.equal(listed.length, 101)
  assert.equal(listed[0].full_name, 'blastoinc/core')
  assert.deepEqual(await createGitHubRepo({ name: 'demo', org: '', private: true }, token, request), {
    full_name: 'octocat/demo', private: true
  })
  assert.deepEqual(await createGitHubRepo({ name: 'demo', org: 'blastoinc', private: true }, token, request), {
    full_name: 'blastoinc/demo', private: true
  })
  assert.deepEqual(calls.find(call => call[1] === 'POST' && call[0].endsWith('/user/repos'))[3], { name: 'demo', private: true })
  assert.ok(!JSON.stringify(listed).includes(token))
})

test('Core listing and create use the signed-in session and never echo credentials', async () => {
  const access = 'core-access-token'
  const request = async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer ' + access)
    assert.ok(url.startsWith(core + '/api/github/repos'))
    if (!init.method) {
      return Response.json([
        { full_name: 'blastoinc/forge-desktop', private: true, html_url: 'https://github.com/blastoinc/forge-desktop' }
      ])
    }
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(init.body), { name: 'demo', private: true, org: 'blastoinc' })
    return Response.json({ repo: { full_name: 'blastoinc/demo', private: true } })
  }
  const listed = await listCoreRepos(core, access, request)
  assert.deepEqual(listed, [{ full_name: 'blastoinc/forge-desktop', private: true }])
  assert.deepEqual(await createCoreRepo({ name: 'demo', org: 'blastoinc', private: true }, core, access, request), {
    full_name: 'blastoinc/demo', private: true
  })
  assert.ok(!JSON.stringify(listed).includes(access))
})

test('controller lists from GitHub or Core and falls back to manual typing', async t => {
  const dir = temp(t)
  const store = createStore(path.join(dir, 'settings.json'))
  store.setCore(core)
  const access = 'core-session'
  let saved = { repo: defaults.repo, token }
  const urls = []
  const request = async (url, init) => {
    urls.push(url)
    if (url.startsWith('https://api.github.com/user/repos')) {
      assert.equal(init.headers.Authorization, 'Bearer ' + token)
      return Response.json([{ full_name: 'blastoinc/core', private: true }])
    }
    if (url === core + '/api/github/repos') {
      assert.equal(init.headers.Authorization, 'Bearer ' + access)
      if (init.method === 'POST') return Response.json({ full_name: 'blastoinc/created', private: true })
      return Response.json([{ full_name: 'blastoinc/from-core', private: false }])
    }
    assert.fail(url)
  }
  const client = controller({
    store, request, languages: [], emit() {},
    github: { read: () => saved, save: value => { saved = value }, secure: () => true },
    sso: { signedIn: () => true, token: () => access }
  })
  const githubList = await client.invoke('listRepos')
  assert.deepEqual(githubList.value, { source: 'github', repos: [{ full_name: 'blastoinc/core', private: true }] })
  saved = null
  const coreList = await client.invoke('listRepos', {})
  assert.deepEqual(coreList.value, { source: 'core', repos: [{ full_name: 'blastoinc/from-core', private: false }] })
  assert.deepEqual((await client.invoke('createRepo', { name: 'created', org: 'blastoinc' })).value, {
    full_name: 'blastoinc/created', private: true
  })
  const unsigned = controller({
    store, request: () => { throw new Error('offline') }, languages: [], emit() {},
    github: { read: () => null }, sso: { signedIn: () => false, token: () => null }
  })
  assert.deepEqual((await unsigned.invoke('listRepos')).value, { source: 'none', repos: [] })
  assert.equal((await unsigned.invoke('createRepo', { name: 'demo' })).error, 'needGitHub')
  assert.equal((await client.invoke('listRepos', { token: 'bad token' })).error, 'invalidInput')
  assert.equal((await client.invoke('createRepo', { name: 'demo', extra: true })).error, 'invalidInput')
  const publicData = JSON.stringify([githubList, coreList])
  for (const secret of [token, access, 'api.github.com']) assert.ok(!publicData.includes(secret))
  assert.ok(urls.some(url => url.includes('/user/repos')))
  assert.ok(urls.includes(core + '/api/github/repos'))
})

test('settings keep a typed repository field and an inline create form', () => {
  const html = fs.readFileSync('src/renderer/index.html', 'utf8')
  const ui = fs.readFileSync('src/renderer/app.js', 'utf8')
  assert.match(html, /id="repo"/)
  assert.match(html, /id="repoList"/)
  assert.match(html, /id="createRepo"/)
  assert.match(html, /id="githubAuth"/)
  assert.doesNotMatch(html, /id="(sign|token|model|core|client|remove)"/)
  assert.match(html, /id="blastoUrl"/)
  assert.match(html, /id="newRepoPrivate"[^>]*checked/)
  assert.match(html, /role="combobox"/)
  assert.match(ui, /listRepos/)
  assert.match(ui, /createRepo/)
  assert.match(ui, /filterRepos/)
  assert.match(ui, /source !== 'none'|repoSource === 'none'|repoSource !== 'none'/)
  assert.match(ui, /event\.key === 'Escape'[\s\S]*event\.preventDefault\(\)/)
  assert.match(ui, /\$\('drawer'\)\.oncancel/)
  assert.match(ui, /session !== settingsSession \|\| !\$\('drawer'\)\.open/)
})
