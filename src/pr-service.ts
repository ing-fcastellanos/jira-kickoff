import { trackedRepoPaths, type ConfigStore } from './config'
import { originUrl } from './git'
import {
  GitHubClient,
  GitHubError,
  paceMs,
  MissingGitHubTokenError,
  parseGitHubRemote,
  resolveGitHubToken,
  toPullRequest,
} from './github'
import { LocalizedError } from './messages'
import type { MergeMethod, PullRequest } from './types'

/** A token does not change between polls; asking `gh` for it every minute would be noise. */
const TOKEN_TTL_MS = 10 * 60_000
/** A branch update that failed is tried again after this, not on every poll. */
const UPDATE_RETRY_MS = 10 * 60_000
/** Comments and threads are the costly part of a query and change slowly: read them this often. */
const THREADS_TTL_MS = 5 * 60_000
/** With nobody looking, the poll only has to keep up the branch updates. */
const IDLE_AFTER_MS = 5 * 60_000
const IDLE_POLL_MS = 3 * 60_000

export interface TrackedRepo {
  slug: string
  path: string
}

/**
 * The state of the tracked pull requests at one point in time.
 *
 * Errors are kept as they were thrown: the poll runs with no request behind it,
 * and only a request knows which language to say them in.
 */
export interface PrSnapshot {
  enabled: boolean
  viewer: string | null
  repos: TrackedRepo[]
  prs: PullRequest[]
  errors: { repo: string; error: unknown }[]
  error: unknown
  fetchedAt: string | null
  pollSeconds: number
}

export interface PrServiceDeps {
  resolveToken: () => Promise<string | null>
  originUrl: (repo: string) => Promise<string>
  fetch: typeof fetch
  now: () => number
}

const DEFAULT_DEPS: PrServiceDeps = {
  resolveToken: resolveGitHubToken,
  originUrl,
  fetch: (...args) => fetch(...args),
  now: () => Date.now(),
}

/**
 * Watches the pull requests of the tracked repositories.
 *
 * It polls on its own instead of when the screen asks: keeping an approved PR
 * up to date with its base has to happen with the tab closed too, and that is
 * exactly when nobody is asking.
 */
export class PrService {
  private snapshot: PrSnapshot | null = null
  private inflight: Promise<PrSnapshot> | null = null
  private timer: NodeJS.Timeout | null = null
  private running = false
  private token: { value: string; at: number } | null = null
  /** Local path → `owner/name`. Reading a remote's URL is cheap, but not free every minute. */
  private slugs = new Map<string, string | null>()
  /** Per PR, the head commit an update was last requested for, so it is asked once. */
  private updates = new Map<string, { sha: string; at: number; error: string | null }>()
  /** After a quota refusal: nothing is asked of GitHub until then, and why. */
  private pause: { until: number; error: GitHubError } | null = null
  /** Wait imposed by what is left of the quota, whatever the configured interval says. */
  private paceMs = 0
  /** Comment stats per PR as of the last query that asked for them. */
  private threads = new Map<string, Pick<PullRequest, 'comments' | 'myThreads' | 'myThreadsAnswered'>>()
  private threadsAt = 0
  private lastViewedAt = 0
  private readonly deps: PrServiceDeps

  constructor(
    private readonly store: ConfigStore,
    deps: Partial<PrServiceDeps> = {},
  ) {
    this.deps = { ...DEFAULT_DEPS, ...deps }
    // Other repositories, another interval or the feature switched off: what is
    // cached describes the previous configuration.
    store.subscribe(() => {
      this.snapshot = null
      this.slugs.clear()
      this.threadsAt = 0
      if (this.running) this.schedule(0)
    })
  }

  /** Starts the background poll. Without it the service only answers when asked. */
  start(): void {
    this.running = true
    this.lastViewedAt = this.deps.now()
    this.schedule(0)
  }

  stop(): void {
    this.running = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private schedule(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      void this.get(true, true).finally(() => {
        const { enabled, pollSeconds } = this.store.get().github
        // Switched off, nothing is scheduled: saving the settings wakes it up.
        // Hammering a quota that is spent only delays its return.
        const now = this.deps.now()
        const paused = this.pause ? Math.max(this.pause.until - now, 0) : 0
        const idle = now - this.lastViewedAt > IDLE_AFTER_MS ? IDLE_POLL_MS : 0
        if (this.running && enabled) this.schedule(Math.max(pollSeconds * 1000, paused, this.paceMs, idle))
      })
    }, delayMs)
    // The poll alone must not keep the process alive.
    this.timer.unref()
  }

  /** The last snapshot, or a new one if there is none or `fresh` is asked for. */
  async get(fresh = false, background = false): Promise<PrSnapshot> {
    if (!background) this.lastViewedAt = this.deps.now()
    if (!fresh && this.snapshot) return this.snapshot
    // Two callers at once —the timer and a refresh click— share one request.
    this.inflight ??= this.poll()
      .then((s) => (this.snapshot = s))
      .finally(() => {
        this.inflight = null
      })
    return this.inflight
  }

  async find(id: string): Promise<{ pr: PullRequest; repo: TrackedRepo } | null> {
    const lookup = (s: PrSnapshot) => {
      const pr = s.prs.find((p) => p.id.toLowerCase() === id.toLowerCase())
      const repo = pr && s.repos.find((r) => r.slug.toLowerCase() === pr.repo.toLowerCase())
      return pr && repo ? { pr, repo } : null
    }
    return lookup(await this.get()) ?? lookup(await this.get(true))
  }

  /**
   * Merges one of my approved PRs. Always as a merge commit, and as a squash
   * only when the repository does not allow merge commits.
   */
  async merge(id: string): Promise<MergeMethod> {
    // Fresh on purpose: the decision to merge is not taken on a minute-old view.
    const snapshot = await this.get(true)
    const pr = snapshot.prs.find((p) => p.id.toLowerCase() === id.toLowerCase())
    if (!pr || snapshot.error) {
      if (snapshot.error) throw snapshot.error
      throw new LocalizedError('err.prNotFound', { pr: id }, 404)
    }
    if (!pr.mine || pr.state !== 'ready') throw new LocalizedError('err.prNotReady', { pr: id }, 409)
    if (!pr.mergeMethod) throw new LocalizedError('err.prNoMergeMethod', { repo: pr.repo }, 409)

    await (await this.client()).merge(pr.repo, pr.number, pr.mergeMethod, pr.headSha)
    this.snapshot = null
    return pr.mergeMethod
  }

  private async client(): Promise<GitHubClient> {
    if (!this.token || this.deps.now() - this.token.at > TOKEN_TTL_MS) {
      const value = await this.deps.resolveToken()
      if (!value) throw new MissingGitHubTokenError()
      this.token = { value, at: this.deps.now() }
    }
    return new GitHubClient(this.token.value, this.deps.fetch)
  }

  private async slugFor(path: string): Promise<string | null> {
    if (!this.slugs.has(path)) {
      this.slugs.set(path, parseGitHubRemote(await this.deps.originUrl(path)))
    }
    return this.slugs.get(path) ?? null
  }

  private async poll(): Promise<PrSnapshot> {
    const config = this.store.get()
    const { enabled, pollSeconds, autoUpdateBranch, includeReviewRequests } = config.github
    const snapshot: PrSnapshot = {
      enabled,
      viewer: this.snapshot?.viewer ?? null,
      repos: [],
      prs: [],
      errors: [],
      error: null,
      fetchedAt: new Date(this.deps.now()).toISOString(),
      pollSeconds,
    }
    if (!enabled) return snapshot

    for (const path of trackedRepoPaths(config)) {
      try {
        const slug = await this.slugFor(path)
        if (!slug) {
          snapshot.errors.push({ repo: path, error: new LocalizedError('err.githubNotARepo', { path }) })
        } else if (!snapshot.repos.some((r) => r.slug.toLowerCase() === slug.toLowerCase())) {
          snapshot.repos.push({ slug, path })
        }
      } catch (err) {
        // A folder that is gone or is not a clone must not hide the other repositories.
        snapshot.errors.push({ repo: path, error: err })
      }
    }
    if (snapshot.repos.length === 0 && !includeReviewRequests) return snapshot

    if (this.pause && this.pause.until > this.deps.now()) {
      snapshot.prs = this.snapshot?.prs ?? []
      snapshot.error = this.pause.error
      return snapshot
    }
    this.pause = null

    try {
      const client = await this.client()
      const withThreads = this.deps.now() - this.threadsAt >= THREADS_TTL_MS
      const result = await client.openPullRequests(
        snapshot.repos.map((r) => r.slug),
        includeReviewRequests,
        withThreads,
      )
      snapshot.viewer = result.viewer
      this.paceMs = paceMs(result.rateLimit, this.deps.now())
      if (withThreads) {
        this.threadsAt = this.deps.now()
        this.threads.clear()
      }

      const idOf = (slug: string, number: number) => `${slug}#${number}`.toLowerCase()
      const requested = new Set(result.requested.map((r) => idOf(r.repository.nameWithOwner, r.number)))
      const tracked = new Set(snapshot.repos.map((r) => r.slug.toLowerCase()))
      if (result.requestedError) {
        snapshot.errors.push({ repo: 'review-requested', error: new Error(result.requestedError) })
      }

      for (const { slug, repo, error } of result.repos) {
        if (!repo) {
          snapshot.errors.push({ repo: slug, error: new Error(error ?? 'not found') })
          continue
        }
        for (const raw of repo.pullRequests.nodes) {
          if (!raw) continue
          const ctx = { requested: requested.has(idOf(repo.nameWithOwner, raw.number)), local: true }
          snapshot.prs.push(this.withThreads(toPullRequest(raw, repo, result.viewer, ctx), withThreads))
        }
      }

      // The ones asked of me from repositories nobody listed: shown, without a
      // clone to review them on. A tracked repository already brought its own.
      for (const raw of result.requested) {
        if (tracked.has(raw.repository.nameWithOwner.toLowerCase())) continue
        const pr = toPullRequest(raw, raw.repository, result.viewer, { requested: true, local: false })
        snapshot.prs.push(this.withThreads(pr, withThreads))
      }

      await this.keepUpToDate(client, snapshot.prs, autoUpdateBranch)
    } catch (err) {
      // A rejected token is forgotten, so the next poll asks for it again.
      if (err instanceof LocalizedError && err.status === 401) this.token = null
      if (err instanceof GitHubError && err.retryAt) this.pause = { until: err.retryAt, error: err }
      // The last good list stays on screen with the error next to it: a network
      // blip should not blank the panel.
      snapshot.prs = this.snapshot?.prs ?? []
      snapshot.error = err
    }
    return snapshot
  }

  /** Remembers the comment stats of a full read, and lends them to the lighter reads in between. */
  private withThreads(pr: PullRequest, fresh: boolean): PullRequest {
    if (fresh) {
      this.threads.set(pr.id, { comments: pr.comments, myThreads: pr.myThreads, myThreadsAnswered: pr.myThreadsAnswered })
      return pr
    }
    return { ...pr, ...this.threads.get(pr.id) }
  }

  /**
   * Asks GitHub to update the branch of every approved PR of mine that is behind
   * its base — once per head commit, since the update itself moves the head and
   * the next poll sees a different PR.
   */
  private async keepUpToDate(client: GitHubClient, prs: PullRequest[], enabled: boolean): Promise<void> {
    const now = this.deps.now()
    const open = new Set(prs.map((p) => p.id))
    for (const id of this.updates.keys()) if (!open.has(id)) this.updates.delete(id)

    for (const pr of prs) {
      if (!pr.mine || pr.state !== 'updating') continue

      const last = this.updates.get(pr.id)
      const due = !last || last.sha !== pr.headSha || (last.error !== null && now - last.at > UPDATE_RETRY_MS)

      if (enabled && due) {
        const record = { sha: pr.headSha, at: now, error: null as string | null }
        try {
          await client.updateBranch(pr.repo, pr.number, pr.headSha)
        } catch (err) {
          // GitHub's own words when it has them; they are what explains a refusal.
          record.error = err instanceof LocalizedError ? err.localized('en') : (err as Error).message
        }
        this.updates.set(pr.id, record)
      }

      const shown = this.updates.get(pr.id)
      if (shown?.sha === pr.headSha) {
        pr.autoUpdate = { at: new Date(shown.at).toISOString(), error: shown.error }
      }
    }
  }
}
