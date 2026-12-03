/**
 * GitHub side of the pull request tracking: credentials, the one query the
 * poller sends, and the rules that turn GitHub's answer into "what do I have to
 * do with this PR".
 *
 * The rules are pure functions on purpose. They are the part that is easy to
 * get subtly wrong —who counts as having reviewed what— and the only part that
 * can be tested without a network.
 */

import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { LocalizedError, RawError } from './messages'
import type { MergeMethod, PrChecks, PrState, PullRequest } from './types'

const run = promisify(execFile)

/** `GITHUB_API_URL` is the name GitHub's own tooling uses for this override. */
const API = (process.env.GITHUB_API_URL?.trim() || 'https://api.github.com').replace(/\/+$/, '')
const REQUEST_TIMEOUT_MS = 20_000
/** Open PRs read per repository. Past this the list is not something to scan by eye anyway. */
const PAGE_SIZE = 30

/** What GitHub says is real diagnostics; it is shown untranslated. */
export class GitHubError extends RawError {
  /** Set when GitHub refused for lack of quota: epoch ms at which asking again can work. */
  retryAt: number | null = null
}

const RATE_LIMITED = /rate limit|abuse|secondary/i

/** When the quota comes back, from the headers GitHub sends with a refusal. */
function retryAtFrom(res: Response, now = Date.now()): number {
  const after = Number(res.headers.get('retry-after'))
  if (after > 0) return now + after * 1000
  const reset = Number(res.headers.get('x-ratelimit-reset'))
  if (reset > 0) return reset * 1000
  // No hint: the hourly window is the longest it can be.
  return now + 5 * 60_000
}
export class MissingGitHubTokenError extends LocalizedError {
  constructor() {
    super('err.githubNoToken', undefined, 503)
  }
}

/**
 * `owner/name` out of an origin URL, or null if it does not point at github.com.
 * Covers the three shapes git accepts: https, scp-like and ssh://.
 */
export function parseGitHubRemote(url: string): string | null {
  const m = url
    .trim()
    .match(
      /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
    )
  return m ? `${m[1]}/${m[2]}` : null
}

async function tokenFromGh(): Promise<string | null> {
  try {
    const { stdout } = await run('gh', ['auth', 'token', '--hostname', 'github.com'], {
      timeout: 5_000,
      windowsHide: true,
    })
    return stdout.trim() || null
  } catch {
    return null
  }
}

/**
 * Asks git's own credential helper, the same one `git push` uses. Prompts are
 * switched off: this runs from a background poller and a credential dialog
 * popping up out of nowhere every minute would be worse than no PR list.
 */
function tokenFromGitCredential(): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('git', ['credential', 'fill'], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })

    let out = ''
    const timer = setTimeout(() => {
      child.kill()
      resolve(null)
    }, 5_000)

    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    child.once('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.once('close', () => {
      clearTimeout(timer)
      resolve(out.match(/^password=(.+)$/m)?.[1]?.trim() || null)
    })
    child.stdin.on('error', () => {})
    child.stdin.end('protocol=https\nhost=github.com\n\n')
  })
}

/**
 * A token without asking for one: the environment, then the `gh` CLI, then
 * whatever git already uses to push. The panel never stores it.
 */
export async function resolveGitHubToken(): Promise<string | null> {
  const env = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim()
  if (env) return env
  return (await tokenFromGh()) ?? (await tokenFromGitCredential())
}

/* ── What GitHub returns ─────────────────────────────────────────────────── */

interface RawReview {
  author: { login: string } | null
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'
  commit: { oid: string } | null
}

export interface RawPullRequest {
  number: number
  title: string
  url: string
  isDraft: boolean
  createdAt: string
  updatedAt: string
  author: { login: string; avatarUrl?: string } | null
  headRefName: string
  baseRefName: string
  headRefOid: string
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  mergeStateStatus: string
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null
  additions: number
  deletions: number
  changedFiles: number
  reviewRequests: { nodes: ({ requestedReviewer: { login?: string } | null } | null)[] }
  /** Latest review per author, of any kind. */
  latestReviews: { nodes: (RawReview | null)[] }
  /** Latest review per author that carries a verdict: approvals and change requests. */
  latestOpinionatedReviews: { nodes: (RawReview | null)[] }
  commits: { nodes: ({ commit: { statusCheckRollup: { state: string } | null } } | null)[] }
  /** Conversation comments. Only the count: nobody answers "to" one of these. */
  comments?: { totalCount: number }
  /** Inline review threads, each with its first comments in order. */
  reviewThreads?: { nodes: (RawReviewThread | null)[] }
}

export interface RawReviewThread {
  comments: { totalCount: number; nodes: ({ author: { login: string } | null } | null)[] }
}

export interface RawRepositoryInfo {
  nameWithOwner: string
  mergeCommitAllowed: boolean
  squashMergeAllowed: boolean
}

export interface RawRepository extends RawRepositoryInfo {
  pullRequests: { nodes: (RawPullRequest | null)[] }
}

/** A PR found by search carries its repository with it, since nobody asked for it by name. */
export type RawRequestedPullRequest = RawPullRequest & { repository: RawRepositoryInfo }

/**
 * What is known about a PR from outside its own fields.
 *
 * `requested` comes from GitHub's search, and it is the only way to learn that
 * a review was asked of a team I belong to: the PR itself only names the team,
 * and reading who is in it needs a scope the token may not have.
 */
export interface PrContext {
  requested?: boolean
  /** There is a local clone to open a review session on. */
  local?: boolean
}

const same = (a: string | undefined | null, b: string) => a?.toLowerCase() === b.toLowerCase()

function present<T>(nodes: (T | null)[] | undefined): T[] {
  return (nodes ?? []).filter((n): n is T => n !== null)
}

/**
 * Whether the PR as a whole is approved or has changes requested.
 *
 * `reviewDecision` is the answer when the branch requires reviews, and null
 * when it does not. In that case the verdicts themselves are counted: one
 * approval and nobody asking for changes.
 */
export function reviewVerdict(pr: RawPullRequest): 'approved' | 'changes' | null {
  if (pr.reviewDecision === 'APPROVED') return 'approved'
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'changes'
  if (pr.reviewDecision === 'REVIEW_REQUIRED') return null

  const verdicts = present(pr.latestOpinionatedReviews.nodes).map((r) => r.state)
  if (verdicts.includes('CHANGES_REQUESTED')) return 'changes'
  return verdicts.includes('APPROVED') ? 'approved' : null
}

function checksOf(pr: RawPullRequest): PrChecks {
  switch (present(pr.commits.nodes)[0]?.commit.statusCheckRollup?.state) {
    case 'SUCCESS':
      return 'success'
    case 'FAILURE':
    case 'ERROR':
      return 'failure'
    case 'PENDING':
    case 'EXPECTED':
      return 'pending'
    default:
      return null
  }
}

/** A PR of mine: where it stands on the way to being merged. */
function ownState(pr: RawPullRequest): PrState {
  if (pr.isDraft) return 'draft'
  if (pr.mergeable === 'CONFLICTING') return 'conflicts'

  const verdict = reviewVerdict(pr)
  if (verdict === 'changes') return 'changes'
  if (verdict !== 'approved') return 'waiting'

  switch (pr.mergeStateStatus) {
    // Approved but behind its base: the one case the poller acts on by itself.
    case 'BEHIND':
      return 'updating'
    case 'CLEAN':
    case 'UNSTABLE':
    case 'HAS_HOOKS':
      return 'ready'
    // BLOCKED by a failing or running check, or UNKNOWN because GitHub has not
    // computed it yet: approved, but pressing merge would not work right now.
    default:
      return 'approved'
  }
}

/**
 * Somebody else's PR: whether it is waiting on me.
 *
 * A review of mine only counts for the commit it was made on. New commits after
 * it, or the author asking me again, put the PR back on my plate — as a
 * re-review, which is a different ask than a first look.
 */
function othersState(
  pr: RawPullRequest,
  viewer: string,
  requested: boolean,
): { state: PrState; myReview: PullRequest['myReview']; reviewedSha: string | null } {
  const mine = present(pr.latestReviews.nodes).find(
    (r) => same(r.author?.login, viewer) && r.state !== 'PENDING' && r.state !== 'DISMISSED',
  )
  const myReview =
    mine?.state === 'APPROVED' ? 'approved' : mine?.state === 'CHANGES_REQUESTED' ? 'changes' : mine ? 'commented' : null
  const reviewedSha = mine?.commit?.oid ?? null

  if (pr.isDraft) return { state: 'draft', myReview, reviewedSha }
  if (!mine) return { state: 'review', myReview, reviewedSha }

  const askedAgain = requested || present(pr.reviewRequests.nodes).some((r) => same(r.requestedReviewer?.login, viewer))
  const movedOn = reviewedSha !== null && reviewedSha !== pr.headRefOid
  return { state: askedAgain || movedOn ? 'rereview' : 'reviewed', myReview, reviewedSha }
}

/**
 * How much has been said on the PR, and where my own comments stand.
 *
 * A thread is mine once I have written in it, whoever started it. It is
 * answered when somebody else wrote after my first comment there — which is the
 * moment the ball is back with me.
 */
export function commentStats(
  pr: RawPullRequest,
  viewer: string,
): Pick<PullRequest, 'comments' | 'myThreads' | 'myThreadsAnswered'> {
  let comments = pr.comments?.totalCount ?? 0
  let myThreads = 0
  let myThreadsAnswered = 0

  for (const thread of present(pr.reviewThreads?.nodes)) {
    comments += thread.comments.totalCount
    const authors = present(thread.comments.nodes).map((c) => c.author?.login)
    const first = authors.findIndex((a) => same(a, viewer))
    if (first === -1) continue
    myThreads++
    if (authors.slice(first + 1).some((a) => !same(a, viewer))) myThreadsAnswered++
  }
  return { comments, myThreads, myThreadsAnswered }
}

/** Merge commit whenever the repository allows it; squash only as the fallback. */
export function pickMergeMethod(repo: Pick<RawRepository, 'mergeCommitAllowed' | 'squashMergeAllowed'>): MergeMethod | null {
  if (repo.mergeCommitAllowed) return 'merge'
  return repo.squashMergeAllowed ? 'squash' : null
}

export function toPullRequest(
  pr: RawPullRequest,
  repo: RawRepositoryInfo,
  viewer: string,
  ctx: PrContext = {},
): PullRequest {
  const slug = repo.nameWithOwner
  const id = `${slug}#${pr.number}`
  const mine = same(pr.author?.login, viewer)
  const direct = present(pr.reviewRequests.nodes).some((r) => same(r.requestedReviewer?.login, viewer))
  const requested = mine ? null : direct ? 'me' : ctx.requested ? 'team' : null
  const others = mine ? null : othersState(pr, viewer, requested !== null)
  const state = others ? others.state : ownState(pr)

  /*
   * The alert key says "this is the thing I was told about". It changes only
   * when there is something new to tell: a teammate's PR alerts once, and again
   * if it moves on after my review; an approval of mine alerts once, however
   * many times the branch goes behind and gets updated in between.
   */
  let alertKey: string | null = null
  if (others && (state === 'review' || state === 'rereview')) {
    alertKey = `review:${id}:${others.reviewedSha ?? 'new'}`
  } else if (mine && (state === 'ready' || state === 'updating' || state === 'approved')) {
    alertKey = `approved:${id}`
  }

  return {
    id,
    repo: slug,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    author: pr.author?.login ?? 'ghost',
    authorAvatar: pr.author?.avatarUrl ?? null,
    mine,
    isDraft: pr.isDraft,
    headBranch: pr.headRefName,
    baseBranch: pr.baseRefName,
    headSha: pr.headRefOid,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    checks: checksOf(pr),
    ...commentStats(pr, viewer),
    state,
    myReview: others?.myReview ?? null,
    approvedBy: present(pr.latestOpinionatedReviews.nodes)
      .filter((r) => r.state === 'APPROVED' && r.author)
      .map((r) => r.author!.login),
    mergeMethod: pickMergeMethod(repo),
    requested,
    local: ctx.local ?? true,
    alertKey,
    autoUpdate: null,
  }
}

/* ── The client ──────────────────────────────────────────────────────────── */

/*
 * Threads and comments read per PR. They multiply with the PRs of every
 * repository in the same query, and GitHub caps a query at 500,000 nodes: these
 * keep a dozen repositories well under it. A reply is almost always among the
 * first comments of a thread, which is all the flags need.
 */
const THREADS = 20
const THREAD_COMMENTS = 10

/** What decides the state of a PR. Cheap enough to read every poll. */
const PR_FIELDS = `
  number title url isDraft createdAt updatedAt
  author { login avatarUrl }
  headRefName baseRefName headRefOid
  mergeable mergeStateStatus reviewDecision
  additions deletions changedFiles
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } } } }
  latestReviews(first: 30) { nodes { author { login } state commit { oid } } }
  latestOpinionatedReviews(first: 30) { nodes { author { login } state commit { oid } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
`

/**
 * Comment counts and my threads. Most of the cost of a query is here — every
 * thread of every PR is a connection of its own — and they change slowly, so
 * they are asked for only now and then.
 */
const THREAD_FIELDS = `
  comments { totalCount }
  reviewThreads(first: ${THREADS}) { nodes { comments(first: ${THREAD_COMMENTS}) { totalCount nodes { author { login } } } } }
`

/**
 * Every tracked repository in a single request, one alias each. A poller that
 * runs every minute should cost one call, not one per repository.
 */
export function buildOpenPrsQuery(count: number, withRequested = false, withThreads = true): string {
  const fields = withThreads ? PR_FIELDS + THREAD_FIELDS : PR_FIELDS
  const vars = [
    ...Array.from({ length: count }, (_, i) => `$o${i}: String!, $n${i}: String!`),
    ...(withRequested ? ['$q: String!'] : []),
  ].join(', ')
  // Reviews asked of me or of a team I am in, wherever the repository is.
  const requested = withRequested
    ? `
    requested: search(query: $q, type: ISSUE, first: ${PAGE_SIZE}) {
      nodes { ... on PullRequest { ${fields} repository { nameWithOwner mergeCommitAllowed squashMergeAllowed } } }
    }`
    : ''
  const repos = Array.from(
    { length: count },
    (_, i) => `
    r${i}: repository(owner: $o${i}, name: $n${i}) {
      nameWithOwner mergeCommitAllowed squashMergeAllowed
      pullRequests(states: OPEN, first: ${PAGE_SIZE}, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes { ${fields} }
      }
    }`,
  ).join('')
  return `query${vars ? `(${vars})` : ''} { viewer { login } rateLimit { cost remaining resetAt }${repos}${requested} }`
}

/**
 * `review-requested:` matches both a request made to me and one made to a team
 * I belong to, which is exactly the set a team-assigned PR falls through
 * otherwise: its repository may not be one I have a clone of.
 */
export const REQUESTED_SEARCH = 'is:open is:pr archived:false review-requested:@me'

/** What GitHub says this query cost and what is left of the hourly quota. */
export interface RateLimit {
  cost: number
  remaining: number
  /** Epoch ms of the next reset. */
  resetAt: number
}

export interface OpenPrsResult {
  viewer: string
  rateLimit: RateLimit | null
  /** Per slug, in the order asked: the repository, or why it could not be read. */
  repos: { slug: string; repo: RawRepository | null; error: string | null }[]
  /** PRs waiting on me or my teams; empty when not asked for. */
  requested: RawRequestedPullRequest[]
  requestedError: string | null
}

interface GraphQLResponse {
  data?: Record<string, unknown> | null
  errors?: { message: string; path?: (string | number)[] }[]
}

export class GitHubClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request(path: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(`${API}${path}`, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'jira-kickoff',
          'Content-Type': 'application/json',
        },
      })
    } catch (err) {
      throw new LocalizedError('err.githubUnreachable', { detail: (err as Error).message }, 502)
    }
  }

  private async fail(res: Response): Promise<never> {
    const body = (await res.json().catch(() => null)) as { message?: string } | null
    const err = new GitHubError(body?.message ? `GitHub: ${body.message}` : `GitHub ${res.status}`, res.status === 401 ? 401 : 502)
    if ((res.status === 403 || res.status === 429) && (res.status === 429 || RATE_LIMITED.test(body?.message ?? ''))) {
      err.retryAt = retryAtFrom(res)
    }
    throw err
  }

  async openPullRequests(slugs: string[], withRequested = false, withThreads = true): Promise<OpenPrsResult> {
    const variables: Record<string, string> = withRequested ? { q: REQUESTED_SEARCH } : {}
    slugs.forEach((slug, i) => {
      const [owner = '', name = ''] = slug.split('/')
      variables[`o${i}`] = owner
      variables[`n${i}`] = name
    })

    const res = await this.request('/graphql', {
      method: 'POST',
      body: JSON.stringify({ query: buildOpenPrsQuery(slugs.length, withRequested, withThreads), variables }),
    })
    if (!res.ok) await this.fail(res)

    const body = (await res.json()) as GraphQLResponse
    const viewer = (body.data?.['viewer'] as { login?: string } | undefined)?.login
    // A repository that does not exist comes back as a null alias plus an error
    // with its path, and the rest of the answer is still good. Only an answer
    // with nothing usable in it is a failure of the whole request.
    if (!viewer) {
      const message = body.errors?.[0]?.message ?? 'empty response'
      const err = new GitHubError(`GitHub: ${message}`)
      if (RATE_LIMITED.test(message)) err.retryAt = retryAtFrom(res)
      throw err
    }

    const rl = body.data?.['rateLimit'] as { cost?: number; remaining?: number; resetAt?: string } | null | undefined
    const rateLimit =
      rl && typeof rl.cost === 'number' && typeof rl.remaining === 'number' && rl.resetAt
        ? { cost: rl.cost, remaining: rl.remaining, resetAt: Date.parse(rl.resetAt) }
        : null

    const search = body.data?.['requested'] as { nodes?: (Partial<RawRequestedPullRequest> | null)[] } | null | undefined
    return {
      viewer,
      rateLimit,
      requested: present(search?.nodes).filter((n): n is RawRequestedPullRequest => Boolean(n.number && n.repository)),
      requestedError:
        withRequested && !search
          ? (body.errors?.find((e) => e.path?.[0] === 'requested')?.message ?? 'search failed')
          : null,
      repos: slugs.map((slug, i) => {
        const repo = (body.data?.[`r${i}`] as RawRepository | null | undefined) ?? null
        const error = repo ? null : (body.errors?.find((e) => e.path?.[0] === `r${i}`)?.message ?? 'not found')
        return { slug, repo, error }
      }),
    }
  }

  /**
   * Brings the PR's branch up to date with its base. `expectedHeadSha` makes
   * GitHub refuse if the branch moved since we looked, instead of updating
   * something we have not seen.
   */
  async updateBranch(slug: string, number: number, expectedHeadSha: string): Promise<void> {
    const res = await this.request(`/repos/${slug}/pulls/${number}/update-branch`, {
      method: 'PUT',
      body: JSON.stringify({ expected_head_sha: expectedHeadSha }),
    })
    if (!res.ok) await this.fail(res)
  }

  async merge(slug: string, number: number, method: MergeMethod, headSha: string): Promise<void> {
    const res = await this.request(`/repos/${slug}/pulls/${number}/merge`, {
      method: 'PUT',
      body: JSON.stringify({ merge_method: method, sha: headSha }),
    })
    if (!res.ok) await this.fail(res)
  }
}

/**
 * How long to wait before the next poll so the quota lasts until it resets.
 *
 * Spends at most 80% of what is left over the time that remains, at the cost
 * the last query had. With plenty of quota it is zero and the configured
 * interval rules; with little, the wait stretches by itself, however many
 * repositories are tracked.
 */
export function paceMs(limit: RateLimit | null, now: number): number {
  if (!limit) return 0
  const untilReset = Math.max(limit.resetAt - now, 0)
  if (limit.remaining < limit.cost) return untilReset
  return Math.min(untilReset, Math.ceil((limit.cost * untilReset) / (limit.remaining * 0.8)))
}
