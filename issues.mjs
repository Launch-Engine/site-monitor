#!/usr/bin/env node
// Sends the monitor's failures, and a one-time "recovered", to Mission Control's
// Bugs board (POST /api/issues/external). Slack is separate and unchanged.
//
//   node issues.mjs [results.json] [failing-keys.json]
//
// Reads results.json (every check of the run, pass and fail, written by check.mjs
// or forms.mjs) and failing-keys.json (the keys failing at the end of the last
// run of the same workflow, restored from the Actions cache), posts each failure,
// posts "recovered" for a key that failed last run and passes now, and writes the
// new failing-keys.json.
//
// Sent per failure: the key, the check, the site, a status code if there is one,
// and a short message built from structured fields. Never a form lead's data,
// an address (any email is stripped), a response body, or the token.
//
// Never fails the workflow: no ISSUES_INTAKE_TOKEN_WEBSITES, or any error, logs and exits 0.
// Environment: ISSUES_INTAKE_TOKEN_WEBSITES (repo secret), ISSUES_INTAKE_URL (optional override).

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// The API's own Heroku address. app.launchengine.com is only the Netlify site
// (no /api proxy: it answers Netlify's 404 page), and api.app.launchengine.com
// is edge-gated (403 to outside callers). Checked 2026-12-15.
const URL_DEFAULT = 'https://le-workspace-api-ca17fd357822.herokuapp.com/api/issues/external'
const MAX_POSTS = 30
const TIMEOUT_MS = 15_000
const EMAIL = /[^\s@<>()"']*@[^\s@<>()"']+/g

const clean = (s, max) => String(s ?? '').replace(EMAIL, '[removed]').replace(/\s+/g, ' ').trim().slice(0, max)

function readJson(path, fallback) {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback } catch { return fallback }
}

export function failureBody(r, env) {
  const runUrl = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined
  const parts = [`Check: ${clean(r.check, 120)}`, `Site: ${clean(r.site, 80)}`]
  if (r.status) parts.push(`Status: ${Number(r.status) || ''}`)
  if (r.details) parts.push(`Message: ${clean(r.details, 250)}`)
  return {
    source: 'websites',
    kind: 'alert',
    key: r.key,
    title: clean(r.title, 140),
    details: parts.join('. '),
    company: clean(r.site, 80),
    ...(runUrl ? { link: runUrl } : {}),
    happened_at: new Date().toISOString()
  }
}

export async function run({ env = process.env, fetchImpl = globalThis.fetch, resultsPath = 'results.json', statePath = 'failing-keys.json', log = console.log } = {}) {
  const previous = readJson(statePath, [])
  const prev = new Set(Array.isArray(previous) ? previous : [])
  const writeState = (keys) => { try { writeFileSync(statePath, JSON.stringify([...keys].sort())) } catch (e) { log(`issues: could not write ${statePath}: ${e.message}`) } }

  const results = readJson(resultsPath, null)
  if (!Array.isArray(results)) {
    log('issues: no results.json; nothing to send')
    if (!existsSync(statePath)) writeState(prev)
    return { exitCode: 0, posted: 0 }
  }

  // One entry per key; a key failing anywhere in the run is failing.
  const byKey = new Map()
  for (const r of results) {
    if (!r || !r.key) continue
    const cur = byKey.get(r.key)
    if (!cur || (cur.ok && !r.ok)) byKey.set(r.key, r)
  }
  const failing = [...byKey.values()].filter(r => !r.ok)
  const passing = [...byKey.values()].filter(r => r.ok)
  const recovering = passing.filter(r => prev.has(r.key)).map(r => r.key)

  // State: what was failing and wasn't seen this run, plus what fails now.
  // One-off events (a submission) are sent but never remembered.
  const next = new Set([...prev].filter(k => !byKey.has(k)))
  for (const r of failing) if (!r.event) next.add(r.key)

  const token = env.ISSUES_INTAKE_TOKEN_WEBSITES
  if (!token) {
    log('ISSUES_INTAKE_TOKEN_WEBSITES not set; Slack only')
    writeState(next)
    return { exitCode: 0, posted: 0 }
  }

  const url = env.ISSUES_INTAKE_URL || URL_DEFAULT
  let posted = 0
  const post = async (body, label) => {
    if (posted >= MAX_POSTS) return null
    posted++
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      })
      log(`issues: ${label} ${body.key} -> ${res.status}`)
      return res.status
    } catch (e) {
      log(`issues: ${label} ${body.key} -> network error: ${clean(e.message, 100)}`)
      return 0
    }
  }

  for (const r of failing) {
    if (posted >= MAX_POSTS) { log(`issues: cap of ${MAX_POSTS} posts reached; the rest wait for the next run`); break }
    await post(failureBody(r, env), 'alert')
  }
  for (const key of recovering) {
    const status = posted >= MAX_POSTS ? null : await post({ source: 'websites', key, recovered: true }, 'recovered')
    // Done on any answer but a network error, a server error or a rate limit; those retry next run.
    const retry = status === null || status === 0 || status === 429 || status >= 500
    if (retry) next.add(key)
    else next.delete(key)
  }
  writeState(next)
  return { exitCode: 0, posted }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [resultsPath, statePath] = process.argv.slice(2)
  try {
    await run({ resultsPath: resultsPath || 'results.json', statePath: statePath || 'failing-keys.json' })
  } catch (e) {
    console.log(`issues: ${clean(e.message, 200)}; Slack is unaffected`)
  }
  process.exit(0)
}
