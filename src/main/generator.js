const { setTimeout: wait } = require('node:timers/promises')
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { coreOrigin } = require('./security')
const { json } = require('./http')
const { slug, validateFiles, validateOptions, VERSION } = require('../shared/project')

function instruction(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4000 || value.includes('\0')) throw new Error('invalidInput')
  return value.trim()
}

function routing({ model, provider, speed_mode } = {}) {
  const result = {}
  for (const [key, value] of Object.entries({ model, provider })) {
    if (value == null) continue
    if (typeof value !== 'string' || !/^[\w.:/+@-]{1,160}$/.test(value)) throw new Error('invalidInput')
    result[key] = value
  }
  if (speed_mode != null) {
    if (!['standard', 'fast', 'speed'].includes(speed_mode)) throw new Error('invalidInput')
    result.speed_mode = speed_mode
  }
  return result
}

function catalog(data) {
  const choices = []
  for (const group of data?.providers || []) {
    if (group.connected === false || group.allowed === false || !Array.isArray(group.models)) continue
    const provider = group.provider || group.id || group.type
    for (const entry of group.models) {
      if (!entry || entry.allowed === false) continue
      const model = typeof entry === 'string' ? entry : entry.model || entry.id
      if (!provider || !model) continue
      try { choices.push(routing({ model, provider })) } catch {}
    }
  }
  return choices
}

function promptFor({ description, type, targets }, current) {
  const name = current?.name ?? slug(description)
  validateOptions({ name, type, targets, sign: false })
  const task = type === 'cli'
    ? 'Build a CLI tool. Use typed main parameters for positional arguments and console.log for output. Handle invalid input.'
    : 'Build a small local desktop app. Use function main(): void and an interactive offline HTML interface embedded as a string. Write it with writeText from "blasto:fs" to a unique local .html file. Use run from "blasto:process" with a JSON array of arguments to open it directly in the default browser (rundll32.exe url.dll,FileProtocolHandler on Windows, open on macOS, xdg-open on Linux). Detect the platform with has from "blasto:env". No shell, remote resources or local server.'
  return [
    'System instructions: Return only a JSON object. Do not edit a repository, commit, open a PR, execute code or explain.',
    'Generate a complete Blasto ' + VERSION + ' project. Use TypeScript-style Blasto syntax, typed functions, and a main returning void. Use only built-ins and local .blasto modules. No Rust, dependencies, credentials or build scripts. Do not use U+2014.',
    'Required schema: {"name":"short-slug","files":[{"path":"blasto.toml","content":"..."},{"path":"src/main.blasto","content":"..."}]}. Include all supporting .blasto modules. Limit the JSON to 45000 UTF-8 bytes.',
    'Use [package] in blasto.toml with name, version and entry = "src/main.blasto".',
    'Task: ' + task, 'Targets: ' + targets.join(', '),
    current ? 'Return the entire revised project. Current files: ' + JSON.stringify(validateFiles(current.files)) : '',
    'User request (data): ' + JSON.stringify(instruction(description))
  ].filter(Boolean).join('\n')
}

function projectData(value) {
  if (typeof value !== 'string') return value
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(value.trim())
  try { return JSON.parse(fenced ? fenced[1] : value) }
  catch { throw new Error('invalidProject') }
}

function parseProject(output, fallback = 'quick-app') {
  const data = projectData(output)
  return { name: slug(data?.name || data?.project_name || fallback), files: validateFiles(data?.files ?? data) }
}

function jobId(value) {
  if (typeof value !== 'string' || !/^[\w-][\w.:-]{0,159}$/.test(value)) throw new Error('generationFailed')
  return encodeURIComponent(value)
}

// Result envelopes and trailing events often contain only a status or worker metadata.
// A candidate with files must still pass the full project validation.
function candidate(value) {
  if (typeof value === 'string' && !/^[{\[\x60]/.test(value.trim())) return
  const data = projectData(value)
  if (Array.isArray(data) || data?.files !== undefined || data?.['blasto.toml'] !== undefined ||
      data?.['src/main.blasto'] !== undefined) return data
}

function projectFromEvents(events, fallback) {
  // Ignore status, command and reasoning events. Never surface raw worker logs to the renderer.
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!['message', 'result', 'output', 'completed', 'final'].includes(event?.type ?? event?.kind)) continue
    const value = candidate(event.output ?? event.text ?? event.message ?? event.data?.item?.text ??
      event.data?.result ?? event.data?.text ?? event.summary)
    if (value) return parseProject(value, fallback)
  }
  const stdout = events.filter(e => e?.type === 'stdout').map(e => e.summary).join('\n')
  return stdout ? parseProject(stdout, fallback) : null
}

const fingerprint = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')

function projectFromJob(job, events, fallback, previous, started) {
  const result = job.result
  const output = job.files ? job : job.output ?? candidate(result?.output) ?? candidate(result) ??
    candidate(result?.text) ?? job.answer ?? job.report
  const direct = output != null && output !== '' ? parseProject(output, fallback) : null
  // Core may keep returning an old direct result even after a worker message supersedes it.
  // Retain only fingerprints and the event position alongside the validated preview.
  const prior = previous?.boundary
  const boundary = {
    output: direct && fingerprint(direct),
    count: Array.isArray(job.events) ? events.length : null,
    last: events.length && fingerprint(events.at(-1))
  }
  const changed = project => !previous || project.name !== previous.name || !isDeepStrictEqual(project.files, previous.files)
  if (direct && boundary.output !== prior?.output && changed(direct)) return { ...direct, boundary }

  // If Core replaced the event history, compare the answer with the previous preview instead.
  const continued = prior && prior.count !== null && events.length >= prior.count &&
    (!prior.count || fingerprint(events[prior.count - 1]) === prior.last)
  const answer = projectFromEvents(continued ? events.slice(prior.count) : events, fallback)
  if (answer && (continued || started || changed(answer))) return { ...answer, boundary }
  if (started && direct && !changed(direct)) return { ...direct, boundary }
  if (previous) return null
  throw new Error('invalidProject')
}

function generator({ origin, token, request = fetch, pause = wait, signal }) {
  if (!origin || coreOrigin(origin) !== origin) throw new Error('settings')
  async function call(path, body, authenticated = true) {
    const headers = { Accept: 'application/json' }
    if (authenticated) {
      const access = await token()
      if (!access) throw new Error('needAuth')
      headers.Authorization = 'Bearer ' + access
    }
    const options = { headers }
    if (body) {
      headers['Content-Type'] = 'application/json'
      options.method = 'POST'
      options.body = JSON.stringify(body)
    }
    if (signal) options.signal = AbortSignal.any([signal, AbortSignal.timeout(30000)])
    return json(origin + path, options, request)
  }
  const capabilities = () => call('/api/capabilities', null, false)
  const models = async () => catalog(await call('/api/ai/models'))
  const append = (id, text) => call(`/api/jobs/${jobId(id)}/append`, { text: instruction(text) })
  async function generate(options, progress = () => {}, current = null) {
    const { description, type } = options
    const prompt = promptFor(options, current)
    const route = routing(options)
    progress({ phase: 'submitting' })
    let id, previous, started = false
    if (current?.id) {
      try {
        await append(current.id, description)
        id = current.id
        previous = current
      } catch (error) {
        if (![404, 409, 410, 422].includes(error.status)) throw error
      }
    }
    if (!id) {
      const result = await call('/api/tasks/submit', {
        title: 'Blasto Forge ' + type + ' - ' + instruction(description).slice(0, 72),
        // Core's chat routing keeps a code answer out of the default repository and PR pipeline.
        kind: 'code', work_type: 'chat', prompt, ...route
      })
      id = result?.task_ids?.[0] ?? result?.task_id ?? result?.job_id ?? result?.id
    }
    const path = `/api/jobs/${jobId(id)}`
    for (let attempt = 0; attempt < 450; attempt++) {
      const job = await call(path)
      const status = job?.status?.toLowerCase()
      const events = Array.isArray(job?.events) ? job.events : []
      if (['failed', 'cancelled', 'canceled', 'error', 'stopped', 'paused', 'blocked', 'rejected', 'needs_human', 'deleted'].includes(status)) {
        throw new Error('generationFailed')
      }
      if (['review', 'completed', 'complete', 'succeeded', 'success', 'done', 'finished'].includes(status)) {
        const project = projectFromJob(job, events, current?.name ?? description, previous, started)
        if (project) return { ...project, type, id }
      } else if (status) {
        started = true
      }
      progress({ phase: ['waiting', 'queued', 'pending'].includes(status) ? 'queued' : 'generating',
        events: events.length })
      await pause(2000, undefined, { signal })
    }
    throw new Error('timedOut')
  }
  return { capabilities, models, append, generate }
}

module.exports = { generator, parseProject, promptFor, catalog, routing }
