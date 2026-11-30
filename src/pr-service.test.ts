import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { DEFAULT_CONFIG, type AppConfig, type ConfigStore } from './config'
import { PrService } from './pr-service'
import { LocalizedError } from './messages'

interface Call {
  method: string
  path: string
  body: Record<string, unknown>
}

function node(over: Record<string, unknown> = {}) {
  return {
    number: 7,
    title: 'Add thing',
    url: 'https://github.com/acme/app/pull/7',
    isDraft: false,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    author: { login: 'frank' },
    headRefName: 'feature/x',
    baseRefName: 'main',
    headRefOid: 'sha1',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BEHIND',
    reviewDecision: 'APPROVED',
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    reviewRequests: { nodes: [] },
    latestReviews: { nodes: [] },
    latestOpinionatedReviews: { nodes: [] },
    commits: { nodes: [] },
    ...over,
  }
}

/** A GitHub that answers the list with `nodes()` and records everything else. */
function harness(opts: {
  nodes: () => unknown[]
  github?: Partial<AppConfig['github']>
  mergeCommitAllowed?: boolean
  rest?: (call: Call) => Response | undefined
}) {
  const calls: Call[] = []
  let clock = 1_000_000
  const config = {
    ...DEFAULT_CONFIG,
    github: { ...DEFAULT_CONFIG.github, repos: ['/repos/app'], ...opts.github },
  } as AppConfig
  const store = { get: () => config, subscribe: () => {} } as unknown as ConfigStore

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    if (path === '/graphql') {
      return Response.json({
        data: {
          viewer: { login: 'frank' },
          r0: {
            nameWithOwner: 'acme/app',
            mergeCommitAllowed: opts.mergeCommitAllowed ?? true,
            squashMergeAllowed: true,
            pullRequests: { nodes: opts.nodes() },
          },
        },
      })
    }
    const call = { method: init?.method ?? 'GET', path, body }
    calls.push(call)
    return opts.rest?.(call) ?? Response.json({})
  }) as typeof fetch

  const service = new PrService(store, {
    resolveToken: async () => 'token',
    originUrl: async () => 'git@github.com:acme/app.git',
    fetch: fetchImpl,
    now: () => clock,
  })
  return { service, calls, advance: (ms: number) => (clock += ms) }
}

test('an approved PR of mine that is behind gets its branch updated, once per commit', async () => {
  let sha = 'sha1'
  const h = harness({ nodes: () => [node({ headRefOid: sha })] })

  const first = await h.service.get(true)
  assert.equal(first.prs[0]?.state, 'updating')
  assert.equal(first.prs[0]?.autoUpdate?.error, null)
  assert.deepEqual(h.calls, [
    { method: 'PUT', path: '/repos/acme/app/pulls/7/update-branch', body: { expected_head_sha: 'sha1' } },
  ])

  // GitHub has not finished yet and still reports the same head: not asked twice.
  await h.service.get(true)
  assert.equal(h.calls.length, 1)

  // The base moved again after the update landed: a new commit, a new request.
  sha = 'sha2'
  await h.service.get(true)
  assert.equal(h.calls.length, 2)
  assert.equal(h.calls[1]?.body['expected_head_sha'], 'sha2')
})

test('nothing is updated for PRs that are not mine, not approved, or with the option off', async () => {
  const others = harness({ nodes: () => [node({ author: { login: 'ana' } })] })
  await others.service.get(true)
  assert.equal(others.calls.length, 0)

  const waiting = harness({ nodes: () => [node({ reviewDecision: 'REVIEW_REQUIRED' })] })
  await waiting.service.get(true)
  assert.equal(waiting.calls.length, 0)

  const off = harness({ nodes: () => [node()], github: { autoUpdateBranch: false } })
  const snapshot = await off.service.get(true)
  assert.equal(snapshot.prs[0]?.state, 'updating')
  assert.equal(off.calls.length, 0)
})

test('a failed update is shown and retried later, not on every poll', async () => {
  const h = harness({
    nodes: () => [node()],
    rest: () => Response.json({ message: 'merge conflict' }, { status: 422 }),
  })

  const snapshot = await h.service.get(true)
  assert.equal(snapshot.prs[0]?.autoUpdate?.error, 'GitHub: merge conflict')
  await h.service.get(true)
  assert.equal(h.calls.length, 1)

  h.advance(11 * 60_000)
  await h.service.get(true)
  assert.equal(h.calls.length, 2)
})

test('merge uses a merge commit, guarded by the commit that was approved', async () => {
  const h = harness({ nodes: () => [node({ mergeStateStatus: 'CLEAN' })] })
  assert.equal(await h.service.merge('acme/app#7'), 'merge')
  assert.deepEqual(h.calls, [
    { method: 'PUT', path: '/repos/acme/app/pulls/7/merge', body: { merge_method: 'merge', sha: 'sha1' } },
  ])
})

test('merge falls back to squash when the repository has no merge commits', async () => {
  const h = harness({ nodes: () => [node({ mergeStateStatus: 'CLEAN' })], mergeCommitAllowed: false })
  assert.equal(await h.service.merge('acme/app#7'), 'squash')
  assert.equal(h.calls[0]?.body['merge_method'], 'squash')
})

test('merge refuses what is not mine or not ready', async () => {
  const notReady = (err: unknown) => err instanceof LocalizedError && err.key === 'err.prNotReady'

  const behind = harness({ nodes: () => [node()], github: { autoUpdateBranch: false } })
  await assert.rejects(behind.service.merge('acme/app#7'), notReady)

  const theirs = harness({ nodes: () => [node({ author: { login: 'ana' }, mergeStateStatus: 'CLEAN' })] })
  await assert.rejects(theirs.service.merge('acme/app#7'), notReady)
  assert.equal(theirs.calls.length, 0)

  const missing = harness({ nodes: () => [] })
  await assert.rejects(
    missing.service.merge('acme/app#9'),
    (err: unknown) => err instanceof LocalizedError && err.key === 'err.prNotFound',
  )
})

test('a failed poll keeps the last good list next to the error', async () => {
  let fail = false
  const h = harness({
    nodes: () => {
      if (fail) throw new Error('boom')
      return [node({ mergeStateStatus: 'CLEAN' })]
    },
  })
  await h.service.get(true)
  fail = true
  const snapshot = await h.service.get(true)
  assert.ok(snapshot.error)
  assert.equal(snapshot.prs.length, 1)
})
