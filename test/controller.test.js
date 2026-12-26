const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { controller } = require('../src/main/controller')
const { createStore, defaults } = require('../src/main/store')
const { decodePayload } = require('../src/shared/project')
const { project, linux, windows, token, archive, binary, manifest, temp } = require('./fixtures')

test('main retains the last valid preview and hands only its checked artifact to the downloader', async t => {
  const dir = temp(t)
  const store = createStore(path.join(dir, 'settings.json'))
  store.setCore('https://core.example')
  const events = []
  const apiKey = randomUUID()
  let github, shown, submitted = 0
  const request = async (url, init) => {
    const { pathname } = new URL(url)
    if (url.startsWith(store.get().core + '/')) {
      assert.ok(!init.headers.Authorization || init.headers.Authorization === 'Bearer ' + apiKey)
      if (pathname === '/api/tasks/submit') return Response.json({ task_ids: ['job-' + ++submitted] })
      if (pathname === '/api/jobs/job-1') return Response.json({ status: 'review', output: project })
      if (pathname === '/api/jobs/job-1/append') return new Response(null, { status: 409 })
      if (pathname === '/api/jobs/job-2') return Response.json({ status: 'review', output: 'invalid' })
    }
    assert.ok(url.startsWith('https://api.github.com/repos/' + defaults.repo + '/actions/'))
    assert.ok(init.headers.Authorization === 'Bearer ' + token)
    if (pathname.endsWith('/dispatches')) {
      const { inputs } = JSON.parse(init.body)
      assert.deepEqual(decodePayload(inputs.project_payload), project.files)
      return Response.json({ workflow_run_id: 8 })
    }
    if (pathname.endsWith('/runs/8')) return Response.json({ status: 'completed' })
    if (pathname.endsWith('/jobs')) return Response.json({ jobs: [{ name: 'Package ' + linux, conclusion: 'success' }] })
    if (pathname.endsWith('/artifacts')) {
      return Response.json({ artifacts: [{ name: 'manifest-' + linux, id: 12 }, { name: 'binary-' + linux, id: 13 }] })
    }
    if (pathname.endsWith('/12/zip')) return new Response(await archive([['build-manifest.json', JSON.stringify(manifest(linux, true))]]))
    if (pathname.endsWith('/13/zip')) return new Response(await archive([['hello', binary]]))
    assert.fail('Unexpected route')
  }
  const { invoke } = controller({
    store, request, downloads: dir, languages: ['es-MX'],
    github: { read: () => github, save: value => { github = value }, secure: () => true },
    sso: { token: () => apiKey, signedIn: () => true }, emit: event => events.push(event), show: file => { shown = file }
  })
  github = { repo: defaults.repo, token }
  const state = await invoke('save', { repo: defaults.repo })
  assert.equal(state.value.language, 'es')
  const query = { type: 'cli', targets: [linux], description: 'Say hello' }
  const preview = await invoke('generate', query)
  assert.deepEqual(preview.value, project)
  assert.equal((await invoke('refine', query)).error, 'invalidProject')
  const build = await invoke('build', { targets: [linux], sign: true, files: [] })
  assert.equal(build.error, undefined)
  assert.equal(events.at(-1).phase, 'ready')
  const download = await invoke('download', linux)
  assert.equal(download.error, undefined)
  assert.deepEqual(fs.readFileSync(shown), binary)
  assert.equal(events.at(-1).percent, 100)
  const publicData = JSON.stringify([state, preview, build, download, events])
  for (const secret of [token, apiKey, 'api.github.com', shown]) assert.ok(!publicData.includes(secret))
})

test('an install saved before the repository rename dispatches builds to the renamed repository', async t => {
  const dir = temp(t)
  const file = path.join(dir, 'settings.json')
  const former = 'blastoinc/app-quick-desktop'
  fs.writeFileSync(file, JSON.stringify({ ...defaults, repo: former }))
  const store = createStore(file)
  store.setCore('https://core.example')
  const dispatched = []
  const { invoke } = controller({
    store, downloads: dir, github: { read: () => ({ repo: former, token }) },
    sso: { token: () => token }, emit() {},
    async request(url, { headers }) {
      const { pathname } = new URL(url)
      if (pathname.endsWith('/submit')) return Response.json({ id: 'job' })
      if (pathname === '/api/jobs/job') return Response.json({ status: 'review', output: project })
      dispatched.push(pathname)
      assert.ok(headers.Authorization === 'Bearer ' + token)
      return new Response(null, { status: 500 })
    }
  })
  await invoke('generate', { type: 'cli', targets: [linux], description: 'Say hello' })
  await invoke('build', { targets: [linux], sign: false })
  assert.equal(dispatched[0], '/repos/blastoinc/forge-desktop/actions/workflows/build-generated-app.yml/dispatches')
  assert.ok(dispatched.every(route => route.startsWith('/repos/blastoinc/forge-desktop/')))
})

test('stopping a partial build leaves the ready binary downloadable until the session resets', async t => {
  const dir = temp(t)
  const targets = [linux, windows]
  let shown, polling, transfer
  const store = createStore(path.join(temp(t), 'settings'))
  store.setCore('https://core.example')
  const client = controller({
    store, downloads: dir, show: file => { shown = file },
    github: { read: () => ({ repo: defaults.repo, token }) }, sso: { token: () => token },
    emit(event) {
      if (event.phase === 'ready') client.invoke('cancel')
    },
    async request(url, { signal }) {
      const { pathname } = new URL(url)
      if (pathname.endsWith('/submit')) return Response.json({ id: 'job' })
      if (pathname === '/api/jobs/job') return Response.json({ status: 'review', output: project })
      if (pathname.endsWith('/dispatches')) return Response.json({ workflow_run_id: 7 })
      if (pathname.endsWith('/runs/7')) return Response.json({ status: 'in_progress' })
      if (pathname.endsWith('/jobs')) return Response.json({ jobs: [{ name: 'Package ' + linux, conclusion: 'success' }] })
      if (pathname.endsWith('/artifacts')) return Response.json({
        artifacts: [{ name: 'manifest-' + linux, id: 1 }, { name: 'binary-' + linux, id: 2 }]
      })
      if (pathname.endsWith('/1/zip')) {
        polling = signal
        return new Response(await archive([['build-manifest.json', JSON.stringify(manifest(linux, true))]]))
      }
      assert.ok(pathname.endsWith('/2/zip'))
      if (transfer) client.reset()
      transfer = signal
      signal.throwIfAborted()
      return new Response(await archive([['hello', binary]]))
    }
  })
  await client.invoke('generate', { type: 'cli', targets, description: 'Say hello' })
  assert.deepEqual(await client.invoke('build', { targets, sign: false }), { error: 'cancelled' })
  assert.ok(polling.aborted)
  assert.deepEqual(await client.invoke('download', windows), { error: 'invalidInput' })
  assert.deepEqual(await client.invoke('download', linux), { value: undefined })
  assert.ok(!transfer.aborted)
  assert.deepEqual(fs.readFileSync(shown), binary)
  assert.deepEqual(await client.invoke('download', linux), { error: 'cancelled' })
  assert.ok(transfer.aborted)
  assert.deepEqual(fs.readdirSync(dir), ['hello'])
})

test('only one generation is active, and cancellation interrupts polling without submitting again', async t => {
  let submitted = 0
  const store = createStore(path.join(temp(t), 'settings.json'))
  store.setCore('https://core.example')
  const { invoke } = controller({
    store, sso: { token: () => token }, emit() {},
    request: async url => {
      if (url.endsWith('/submit')) {
        submitted++
        return Response.json({ task_ids: ['queued'] })
      }
      return Response.json({ status: 'waiting' })
    }
  })
  const params = { type: 'cli', targets: [linux], description: 'Count files' }
  const task = invoke('generate', params)
  assert.equal((await invoke('generate', params)).error, 'busy')
  await invoke('cancel')
  assert.equal((await task).error, 'cancelled')
  assert.equal(submitted, 1)
})
