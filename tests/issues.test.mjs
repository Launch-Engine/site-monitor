import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../issues.mjs'

const ENV = { ISSUES_INTAKE_TOKEN_WEBSITES: 'tok-test', GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'Launch-Engine/site-monitor', GITHUB_RUN_ID: '42' }

function setup({ results, state, env = ENV, status = 201, reject = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'issues-'))
  const resultsPath = join(dir, 'results.json')
  const statePath = join(dir, 'failing-keys.json')
  if (results) writeFileSync(resultsPath, JSON.stringify(results))
  if (state) writeFileSync(statePath, JSON.stringify(state))
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    if (reject) throw new Error('network down')
    return { status }
  }
  const logs = []
  const go = () => run({ env, fetchImpl, resultsPath, statePath, log: (l) => logs.push(l) })
  return { go, calls, logs, statePath }
}

const fail = (key, extra = {}) => ({ key, ok: false, site: 'Falcon', title: `Falcon: ${key}`, check: key, status: null, details: 'boom', ...extra })
const pass = (key) => ({ key, ok: true, site: 'Falcon', title: key, check: key, status: null, details: '' })

test('same failure twice gives the same key', async () => {
  const a = setup({ results: [fail('falconco:cert', { details: '9 days left, renew now' })] })
  const b = setup({ results: [fail('falconco:cert', { details: '8 days left, renew now' })] })
  await a.go(); await b.go()
  assert.equal(a.calls[0].body.key, 'falconco:cert')
  assert.equal(a.calls[0].body.key, b.calls[0].body.key)
  assert.equal(a.calls[0].body.source, 'websites')
  assert.equal(a.calls[0].body.kind, 'alert')
  assert.match(a.calls[0].url, /\/api\/issues\/external$/)
  assert.equal(a.calls[0].init.headers.Authorization, 'Bearer tok-test')
  assert.match(a.calls[0].body.link, /actions\/runs\/42$/)
})

test('nothing personal is sent: emails are stripped from the payload', async () => {
  const s = setup({ results: [fail('site-falconco:form:report-request:workspace', { details: 'lead for j***@hotmail.com and jane.doe@gmail.com not found', title: 'x j***@hotmail.com' })] })
  await s.go()
  const sent = JSON.stringify(s.calls[0].body)
  assert.doesNotMatch(sent, /@/)
  assert.doesNotMatch(sent, /hotmail|gmail/)
  assert.doesNotMatch(sent, /tok-test/)
})

test('recovery is sent only for keys that failed last run and pass now', async () => {
  const s = setup({
    state: ['falconco:down', 'falconco:cert'],
    results: [pass('falconco:down'), fail('falconco:cert'), pass('falconco:other')]
  })
  await s.go()
  const recovered = s.calls.filter(c => c.body.recovered)
  assert.deepEqual(recovered.map(c => c.body), [{ source: 'websites', key: 'falconco:down', recovered: true }])
  assert.deepEqual(JSON.parse(readFileSync(s.statePath, 'utf8')), ['falconco:cert'])
})

test('first run with no state sends no recoveries', async () => {
  const s = setup({ results: [pass('falconco:down')] })
  await s.go()
  assert.equal(s.calls.length, 0)
  assert.deepEqual(JSON.parse(readFileSync(s.statePath, 'utf8')), [])
})

test('a key not run this time stays failing, and event keys are not remembered', async () => {
  const s = setup({
    state: ['site-falconco:form:a:test-email'],
    results: [fail('site-falconco:form:a:sweep:rescued', { event: true })]
  })
  await s.go()
  assert.deepEqual(JSON.parse(readFileSync(s.statePath, 'utf8')), ['site-falconco:form:a:test-email'])
})

test('token unset: no request, exit 0, says so', async () => {
  const s = setup({ results: [fail('falconco:down')], env: {} })
  const out = await s.go()
  assert.equal(s.calls.length, 0)
  assert.equal(out.exitCode, 0)
  assert.ok(s.logs.some(l => l.includes('ISSUES_INTAKE_TOKEN_WEBSITES not set; Slack only')))
})

test('an HTTP error or a network error does not throw and the token is never logged', async () => {
  const e = setup({ results: [fail('falconco:down')], status: 503 })
  const out = await e.go()
  assert.equal(out.exitCode, 0)
  assert.ok(e.logs.some(l => l.includes('503')))
  const n = setup({ results: [fail('falconco:down')], reject: true })
  const out2 = await n.go()
  assert.equal(out2.exitCode, 0)
  assert.ok(![...e.logs, ...n.logs].some(l => l.includes('tok-test')))
})

test('no results file: nothing sent, state file still exists', async () => {
  const s = setup({})
  const out = await s.go()
  assert.equal(out.exitCode, 0)
  assert.equal(s.calls.length, 0)
  assert.ok(existsSync(s.statePath))
})

test('caps posts at 30 per run', async () => {
  const many = Array.from({ length: 40 }, (_, i) => fail(`falconco:page:/p${i}`))
  const s = setup({ results: many })
  await s.go()
  assert.equal(s.calls.length, 30)
})
