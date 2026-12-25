const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { temp } = require('./fixtures')

const spec = JSON.parse(fs.readFileSync('spec/service.blastospec', 'utf8'))

test('the v5 task submission contract permits automatic model selection', () => {
  const jobs = spec.consumes.find(service => service.interface === 'core.jobs.v1')
  const submit = jobs.required_endpoints.find(e => e.method === 'POST' && e.path === '/api/tasks/submit')
  assert.deepEqual(submit.required_request_fields.toSorted(), ['kind', 'prompt', 'title'])
  for (const field of ['model', 'provider', 'speed_mode']) {
    assert.ok(spec.compatibility.rules.some(rule => rule.includes(field) && rule.includes('optional')))
  }
})

test('required coverage fails when any pinned Core SSO route is removed', t => {
  const root = temp(t)
  fs.mkdirSync(path.join(root, 'spec'))
  fs.copyFileSync('src/main/sso.js', path.join(root, 'sso.js'))
  function coverage(omit) {
    const contract = structuredClone(spec)
    const sso = contract.consumes.find(service => service.interface === 'core.sso.v1')
    sso.required_endpoints = sso.required_endpoints.filter(endpoint => endpoint.path !== omit)
    fs.writeFileSync(path.join(root, 'spec/service.blastospec'), JSON.stringify(contract))
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['scripts/blastospec_coverage.py', '--root', root, '--json'], {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_ACTIONS: '', BLASTOSPEC_COVERAGE_CHECK: 'required',
          BLASTOSPEC_REQUIRE_SPEC: 'off', BLASTOSPEC_PR_REMINDER: 'off', BLASTOSPEC_CROSS_REPO: 'off' }
      })
    assert.equal(result.status, omit ? 1 : 0, result.stderr || result.stdout)
    return JSON.parse(result.stdout).findings.coverage_check
  }
  assert.deepEqual(coverage(), [])
  for (const route of ['/.well-known/openid-configuration', '/authorize', '/token', '/logout']) {
    assert.deepEqual(coverage(route), [route + ' (sso.js) is not listed in the BlastoSpec.'])
  }
})
