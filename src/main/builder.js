const { randomUUID } = require('node:crypto')
const { setTimeout: wait } = require('node:timers/promises')
const { validRepo } = require('./store')
const { json } = require('./http')
const { readManifest, MAX_BINARY } = require('./downloads')
const { validateOptions, encodePayload, filename, SIGNER } = require('../shared/project')

const workflow = '/workflows/build-generated-app.yml'
const validId = value => Number.isSafeInteger(value) && value > 0

function parseManifest(data, target, options) {
  const signed = data?.signing_status === 'signed' && data.signer === SIGNER && options.sign
  const unsigned = data?.signing_status === 'unsigned' && data.signer === null
  if ((!signed && !unsigned) || data.target !== target || !options.targets.includes(target) ||
      data.filename !== filename(options.name, target) || data.app_type !== options.type ||
      data.blasto_version !== options.version || typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256) ||
      !validId(data.size) || data.size > MAX_BINARY || typeof data.built_at !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(data.built_at) || !Number.isFinite(Date.parse(data.built_at))) {
    throw new Error('invalidArchive')
  }
  const { signing_status, signer, sha256, size, built_at, app_type, blasto_version } = data
  return { target, filename: data.filename, signing_status, signer, sha256, size, built_at, app_type, blasto_version }
}

function jobPhase(jobs, target) {
  const compile = jobs.find(j => j.name === 'Compile ' + target)
  const pack = jobs.find(j => j.name === 'Package ' + target)
  if ([compile, pack].some(j => j?.conclusion && j.conclusion !== 'success')) return 'failed'
  if (pack?.status === 'in_progress' || compile?.conclusion === 'success') return 'packaging'
  return compile?.status === 'in_progress' ? 'compiling' : 'queued'
}

function builder({ repo, token, request = fetch, pause = wait, signal }) {
  if (!validRepo(repo) || !token) throw new Error('needGitHub')
  const base = `https://api.github.com/repos/${repo}/actions`
  const headers = {
    Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10',
    Authorization: 'Bearer ' + token
  }
  const artifacts = new Map()
  async function call(path, body) {
    const options = { headers }
    if (body) {
      options.method = 'POST'
      options.headers = { ...headers, 'Content-Type': 'application/json' }
      options.body = JSON.stringify(body)
    }
    if (signal) options.signal = AbortSignal.any([signal, AbortSignal.timeout(30000)])
    return json(base + path, options, request)
  }
  async function dispatch(project, options) {
    const requestId = randomUUID()
    const inputs = {
      request_id: requestId, project_payload: encodePayload(project.files), project_name: project.name,
      app_type: project.type, targets: options.targets.join(','), blasto_version: options.version, sign: options.sign
    }
    const response = await call(workflow + '/dispatches', { ref: 'main', inputs })
    if (validId(response?.workflow_run_id)) return response.workflow_run_id
    // Older APIs return 204. Never guess based on the most recent run or the project name.
    for (let attempt = 0; attempt < 30; attempt++) {
      const { workflow_runs } = await call(workflow + '/runs?event=workflow_dispatch&branch=main&per_page=100')
      const run = workflow_runs.find(r => r.display_title === 'Quick ' + requestId)
      if (validId(run?.id)) return run.id
      await pause(2000, undefined, { signal })
    }
    throw new Error('timedOut')
  }

  function source(items, name) {
    const matches = items.filter(i => i.name === name && !i.expired)
    if (matches.length !== 1 || !validId(matches[0].id)) throw new Error('invalidArchive')
    return { url: `${base}/artifacts/${matches[0].id}/zip`, request, token }
  }

  async function build(project, selection, progress = () => {}) {
    const options = validateOptions({ ...selection, name: project.name, type: project.type })
    artifacts.clear()
    const id = await dispatch(project, options)
    const runPath = '/runs/' + id
    const pending = new Set(options.targets)
    for (let attempt = 0; attempt < 720; attempt++) {
      const [run, { jobs }] = await Promise.all([call(runPath), call(runPath + '/jobs?per_page=100')])
      const complete = run.status === 'completed'
      const finished = jobs.some(job => job.name.startsWith('Package ') && job.conclusion === 'success')
      const items = complete || finished ? (await call(runPath + '/artifacts?per_page=100')).artifacts : []
      for (const target of pending) {
        const phase = jobPhase(jobs, target)
        if (items.some(i => i.name === 'manifest-' + target) && items.some(i => i.name === 'binary-' + target)) {
          try {
            const data = await readManifest({ ...source(items, 'manifest-' + target), signal })
            const manifest = parseManifest(data, target, options)
            artifacts.set(target, { ...source(items, 'binary-' + target), manifest })
            progress({ target, phase: 'ready', manifest })
            pending.delete(target)
          } catch (error) {
            if (signal?.aborted) throw error
            if (complete) {
              progress({ target, phase: 'invalidArchive' })
              pending.delete(target)
            }
          }
        } else if (complete || phase === 'failed') {
          pending.delete(target)
          progress({ target, phase: 'failed' })
        } else progress({ target, phase })
      }
      if (!pending.size) return
      await pause(5000, undefined, { signal })
    }
    throw new Error('timedOut')
  }
  return { build, artifact: target => artifacts.get(target) }
}

module.exports = { builder, parseManifest, jobPhase }
