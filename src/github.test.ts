import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  buildOpenPrsQuery,
  paceMs,
  commentStats,
  parseGitHubRemote,
  pickMergeMethod,
  reviewVerdict,
  toPullRequest,
  type RawPullRequest,
  type RawRepository,
} from './github'

const ME = 'frank'

function raw(over: Partial<RawPullRequest> = {}): RawPullRequest {
  return {
    number: 7,
    title: 'Add thing',
    url: 'https://github.com/acme/app/pull/7',
    isDraft: false,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    author: { login: 'ana' },
    headRefName: 'feature/x',
    baseRefName: 'main',
    headRefOid: 'head2',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    additions: 10,
    deletions: 2,
    changedFiles: 3,
    reviewRequests: { nodes: [] },
    latestReviews: { nodes: [] },
    latestOpinionatedReviews: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    ...over,
  }
}

const repo = (over: Partial<RawRepository> = {}): RawRepository => ({
  nameWithOwner: 'acme/app',
  mergeCommitAllowed: true,
  squashMergeAllowed: true,
  pullRequests: { nodes: [] },
  ...over,
})

const review = (login: string, state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED', oid = 'head2') => ({
  author: { login },
  state,
  commit: { oid },
})

const pr = (over: Partial<RawPullRequest> = {}, r = repo()) => toPullRequest(raw(over), r, ME)
const mine = (over: Partial<RawPullRequest> = {}, r = repo()) => pr({ author: { login: 'Frank' }, ...over }, r)

test('parseGitHubRemote reads the three URL shapes git accepts', () => {
  assert.equal(parseGitHubRemote('https://github.com/acme/app.git'), 'acme/app')
  assert.equal(parseGitHubRemote('https://user@github.com/acme/app'), 'acme/app')
  assert.equal(parseGitHubRemote('git@github.com:acme/my.app.git\n'), 'acme/my.app')
  assert.equal(parseGitHubRemote('ssh://git@github.com/acme/app/'), 'acme/app')
})

test('parseGitHubRemote refuses anything that is not github.com', () => {
  assert.equal(parseGitHubRemote('https://gitlab.com/acme/app.git'), null)
  assert.equal(parseGitHubRemote('https://github.com.evil.io/acme/app'), null)
  assert.equal(parseGitHubRemote('/srv/git/app.git'), null)
})

test('merge commit is preferred and squash is only the fallback', () => {
  assert.equal(pickMergeMethod({ mergeCommitAllowed: true, squashMergeAllowed: true }), 'merge')
  assert.equal(pickMergeMethod({ mergeCommitAllowed: false, squashMergeAllowed: true }), 'squash')
  assert.equal(pickMergeMethod({ mergeCommitAllowed: false, squashMergeAllowed: false }), null)
})

test('without required reviews, the verdicts themselves decide', () => {
  assert.equal(reviewVerdict(raw()), null)
  assert.equal(reviewVerdict(raw({ latestOpinionatedReviews: { nodes: [review('ana', 'APPROVED')] } })), 'approved')
  assert.equal(
    reviewVerdict(
      raw({ latestOpinionatedReviews: { nodes: [review('ana', 'APPROVED'), review('bob', 'CHANGES_REQUESTED')] } }),
    ),
    'changes',
  )
})

test('with required reviews, one approval is not enough until GitHub says so', () => {
  const one = { nodes: [review('ana', 'APPROVED')] }
  assert.equal(reviewVerdict(raw({ reviewDecision: 'REVIEW_REQUIRED', latestOpinionatedReviews: one })), null)
  assert.equal(reviewVerdict(raw({ reviewDecision: 'APPROVED', latestOpinionatedReviews: one })), 'approved')
})

test("a teammate's PR I have not looked at asks for a review, and alerts", () => {
  const p = pr()
  assert.equal(p.mine, false)
  assert.equal(p.state, 'review')
  assert.equal(p.alertKey, 'review:acme/app#7:new')
})

test("a teammate's draft asks for nothing", () => {
  const p = pr({ isDraft: true })
  assert.equal(p.state, 'draft')
  assert.equal(p.alertKey, null)
})

test('a review of mine on the current commit settles it', () => {
  const p = pr({ latestReviews: { nodes: [review(ME, 'COMMENTED')] } })
  assert.equal(p.state, 'reviewed')
  assert.equal(p.myReview, 'commented')
  assert.equal(p.alertKey, null)
})

test('commits after my review put it back on my plate, alerting once per review', () => {
  const reviewed = { latestReviews: { nodes: [review(ME, 'CHANGES_REQUESTED', 'head1')] } }
  const p = pr(reviewed)
  assert.equal(p.state, 'rereview')
  assert.equal(p.myReview, 'changes')
  // A third commit must not alert again: the key only knows what I reviewed.
  assert.equal(pr({ ...reviewed, headRefOid: 'head3' }).alertKey, p.alertKey)
})

test('being asked again counts even with no new commits', () => {
  const p = pr({
    latestReviews: { nodes: [review(ME, 'APPROVED')] },
    reviewRequests: { nodes: [{ requestedReviewer: { login: 'FRANK' } }] },
  })
  assert.equal(p.state, 'rereview')
})

test('a request made to one of my teams counts as asking me', () => {
  const reviewed = { latestReviews: { nodes: [review(ME, 'APPROVED')] } }
  assert.equal(pr(reviewed).state, 'reviewed')

  const viaTeam = toPullRequest(raw(reviewed), repo(), ME, { requested: true })
  assert.equal(viaTeam.state, 'rereview')
  assert.equal(viaTeam.requested, 'team')

  const direct = pr({ reviewRequests: { nodes: [{ requestedReviewer: { login: ME } }] } })
  assert.equal(direct.requested, 'me')
  assert.equal(pr().requested, null)
})

test('a PR without a clone says so', () => {
  assert.equal(pr().local, true)
  assert.equal(toPullRequest(raw(), repo(), ME, { requested: true, local: false }).local, false)
})

test('my own PR walks from waiting to ready', () => {
  const approved = { reviewDecision: 'APPROVED' as const }
  assert.equal(mine().state, 'waiting')
  assert.equal(mine({ isDraft: true }).state, 'draft')
  assert.equal(mine({ reviewDecision: 'CHANGES_REQUESTED' }).state, 'changes')
  assert.equal(mine({ ...approved, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }).state, 'conflicts')
  assert.equal(mine({ ...approved, mergeStateStatus: 'BEHIND' }).state, 'updating')
  assert.equal(mine({ ...approved, mergeStateStatus: 'BLOCKED' }).state, 'approved')
  assert.equal(mine(approved).state, 'ready')
})

test('my login is matched without caring about casing', () => {
  assert.equal(mine().mine, true)
})

test('an approval alerts once, whatever the branch does afterwards', () => {
  const approved = { reviewDecision: 'APPROVED' as const }
  const key = mine(approved).alertKey
  assert.equal(key, 'approved:acme/app#7')
  assert.equal(mine({ ...approved, mergeStateStatus: 'BEHIND' }).alertKey, key)
  assert.equal(mine({ ...approved, mergeStateStatus: 'BEHIND', headRefOid: 'head9' }).alertKey, key)
  assert.equal(mine().alertKey, null)
})

test('the merge method travels with the PR', () => {
  assert.equal(mine().mergeMethod, 'merge')
  assert.equal(mine({}, repo({ mergeCommitAllowed: false })).mergeMethod, 'squash')
})

test('the query asks for every repository under its own alias', () => {
  const q = buildOpenPrsQuery(2)
  assert.match(q, /^query\(\$o0: String!, \$n0: String!, \$o1: String!, \$n1: String!\)/)
  assert.match(q, /r0: repository\(owner: \$o0, name: \$n0\)/)
  assert.match(q, /r1: repository\(owner: \$o1, name: \$n1\)/)
  assert.doesNotMatch(q, /search\(/)
})

test('the search for requested reviews rides along, even with no repository', () => {
  assert.match(buildOpenPrsQuery(1, true), /\$n0: String!, \$q: String!\)/)
  const alone = buildOpenPrsQuery(0, true)
  assert.match(alone, /^query\(\$q: String!\) \{ viewer \{ login \} rateLimit \{[^}]*\}\s+requested: search\(query: \$q/)
})

test('commentStats counts every comment and tells my threads from the rest', () => {
  const thread = (...authors: string[]) => ({
    comments: { totalCount: authors.length, nodes: authors.map((login) => ({ author: { login } })) },
  })
  const stats = commentStats(
    raw({
      comments: { totalCount: 2 },
      reviewThreads: {
        nodes: [
          thread(ME, 'ana'), // mine, answered
          thread(ME, ME), // mine, only me talking
          thread('ana', ME), // joined late, nobody after me
          thread('ana', ME.toUpperCase(), 'ana'), // joined, then answered
          thread('ana', 'luis'), // not mine
          null,
        ],
      },
    }),
    ME,
  )
  assert.deepEqual(stats, { comments: 13, myThreads: 4, myThreadsAnswered: 2 })
})

test('commentStats is all zeros when GitHub sends no comment data', () => {
  assert.deepEqual(commentStats(raw(), ME), { comments: 0, myThreads: 0, myThreadsAnswered: 0 })
})

test('the light query leaves out threads and comments, and always reports the rate limit', () => {
  const light = buildOpenPrsQuery(1, false, false)
  assert.doesNotMatch(light, /reviewThreads|comments/)
  assert.match(light, /rateLimit \{ cost remaining resetAt \}/)
  assert.match(buildOpenPrsQuery(1), /reviewThreads/)
})

test('the pace stretches the poll so the quota lasts until the reset', () => {
  const now = 1_000_000
  const hour = 3_600_000
  // Plenty left: 5 points per poll out of 5000 is a poll every ~3.6 s, far below any interval.
  assert.ok(paceMs({ cost: 5, remaining: 5000, resetAt: now + hour }, now) < 10_000)
  // Little left: 100 points over an hour at 5 a poll is one poll every 3 minutes at most.
  assert.equal(paceMs({ cost: 5, remaining: 100, resetAt: now + hour }, now), 225_000)
  // Not even one poll left: wait for the reset.
  assert.equal(paceMs({ cost: 5, remaining: 3, resetAt: now + hour }, now), hour)
  assert.equal(paceMs(null, now), 0)
})
