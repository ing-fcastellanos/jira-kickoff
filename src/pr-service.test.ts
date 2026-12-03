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
  requested?: () => unknown[]
  github?: Partial<AppConfig['github']>
  mergeCommitAllowed?: boolean
  rest?: (call: Call) => Response | undefined
}) {
  const calls: Call[] = []
  const queries: Record<string, unknown>[] = []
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
      queries.push(body)
      return Response.json({
        data: {
          viewer: { login: 'frank' },
          requested: { nodes: opts.requested?.() ?? [] },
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
  return { service, calls, queries, advance: (ms: number) => (clock += ms) }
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

test('PRs asked of me or my teams show up from repositories that are not tracked', async () => {
  const repository = { nameWithOwner: 'acme/infra', mergeCommitAllowed: true, squashMergeAllowed: true }
  const theirs = { author: { login: 'ana' }, reviewDecision: 'REVIEW_REQUIRED' }
  const h = harness({
    nodes: () => [node({ ...theirs, number: 7 })],
    requested: () => [
      node({ ...theirs, number: 154, repository }),
      // Also found by the search, but its repository is tracked: listed once.
      node({ ...theirs, number: 7, repository: { ...repository, nameWithOwner: 'acme/app' } }),
    ],
  })

  const { prs } = await h.service.get(true)
  assert.deepEqual(
    prs.map((p) => [p.id, p.state, p.requested, p.local]),
    [
      ['acme/app#7', 'review', 'team', true],
      ['acme/infra#154', 'review', 'team', false],
    ],
  )
  assert.equal((h.queries[0]?.['variables'] as Record<string, string>)['q'], 'is:open is:pr archived:false review-requested:@me')
  // No clone: it cannot be opened in a review session.
  assert.equal(await h.service.find('acme/infra#154'), null)
})

test('the search can be switched off', async () => {
  const h = harness({ nodes: () => [], github: { includeReviewRequests: false } })
  await h.service.get(true)
  assert.equal('q' in (h.queries[0]?.['variables'] as object), false)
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

test('a spent quota pauses the polling until GitHub says it is back', async () => {
  const h = harness({ nodes: () => [node()] })
  const resetAt = Math.floor((1_000_000 + 10 * 60_000) / 1000)
  const { GitHubError } = await import('./github')
  const err = new GitHubError('GitHub: API rate limit exceeded for user ID 1')
  err.retryAt = resetAt * 1000
  ;(h.service as unknown as { pause: unknown }).pause = { until: err.retryAt, error: err }

  const paused = await h.service.get(true)
  assert.equal(paused.error, err)
  assert.equal(h.queries.length, 0)

  h.advance(11 * 60_000)
  const after = await h.service.get(true)
  assert.equal(after.error, null)
  assert.equal(h.queries.length, 1)
})

test('comments are read in full only now and then; in between the last count is kept', async () => {
  const h = harness({
    nodes: () => [node({ comments: { totalCount: 4 }, reviewThreads: { nodes: [] } })],
  })
  const first = await h.service.get(true)
  assert.match(String(h.queries[0]?.['query']), /reviewThreads/)
  assert.equal(first.prs[0]?.comments, 4)

  h.advance(60_000)
  const light = await h.service.get(true)
  assert.doesNotMatch(String(h.queries[1]?.['query']), /reviewThreads/)
  assert.equal(light.prs[0]?.comments, 4)

  h.advance(5 * 60_000)
  await h.service.get(true)
  assert.match(String(h.queries[2]?.['query']), /reviewThreads/)
})
