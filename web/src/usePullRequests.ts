import { useCallback, useEffect, useRef, useState } from 'react'
import type { PrsResponse, PullRequest } from './types'
import { getJson } from './api'
import { useT } from './LocaleProvider'

/**
 * How often the screen asks the local service. It is not how often GitHub is
 * asked: the service polls on its own interval and this only reads its last
 * answer, which costs nothing.
 */
const REFRESH_MS = 20_000

const SEEN_KEY = 'jtw.prAlerts'

function readSeen(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]')
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

export type AlertPermission = NotificationPermission | 'unsupported'

function readPermission(): AlertPermission {
  return 'Notification' in window ? Notification.permission : 'unsupported'
}

/**
 * The pull requests, kept fresh, and the alerts that come out of them.
 *
 * What has already been alerted lives in the browser and not in the service:
 * "I was told about this" is a fact about this screen, the same way the theme is.
 */
export function usePullRequests(active: boolean, onAlertClick: (pr: PullRequest) => void) {
  const { t } = useT()
  const [data, setData] = useState<PrsResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  /** Alerted during this visit and not dismissed: what the banner shows. */
  const [fresh, setFresh] = useState<string[]>([])
  const [permission, setPermission] = useState<AlertPermission>(readPermission)

  // The notification outlives the render that created it.
  const clickRef = useRef(onAlertClick)
  clickRef.current = onAlertClick

  const load = useCallback(async (force: boolean) => {
    if (force) setRefreshing(true)
    try {
      setData(await getJson<PrsResponse>(`/api/prs${force ? '?refresh=1' : ''}`))
      setError(null)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    void load(false)
    const timer = setInterval(() => void load(false), REFRESH_MS)
    // A background tab has its timers throttled: coming back should not show a
    // list that is minutes old while the next tick arrives.
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load(false)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [active, load])

  useEffect(() => {
    // A failed query carries the previous list: nothing in it is news.
    if (!data || data.error) return

    const seen = readSeen()
    const alerting = data.prs.filter((p) => p.alertKey !== null)
    const news = alerting.filter((p) => !seen.has(p.alertKey as string))

    // Keys of PRs that are gone are dropped so the list does not grow forever —
    // unless a repository failed to load, where "gone" only means "not read".
    const next = new Set(alerting.map((p) => p.alertKey as string))
    if (data.errors.length > 0) for (const key of seen) next.add(key)
    localStorage.setItem(SEEN_KEY, JSON.stringify([...next]))

    if (news.length === 0) return
    setFresh((prev) => [...new Set([...prev, ...news.map((p) => p.id)])])

    if (readPermission() !== 'granted') return
    const first = news[0] as PullRequest
    const title = (p: PullRequest) =>
      p.mine
        ? t('pr.notifyApproved', { pr: p.id })
        : t(p.state === 'rereview' ? 'pr.notifyRereview' : 'pr.notifyReview', { author: p.author, pr: p.id })

    const notification =
      news.length === 1
        ? new Notification(title(first), { body: first.title, tag: first.alertKey ?? undefined })
        : new Notification(t('pr.notifyMany', { n: news.length }), { body: news.map(title).join('\n') })
    notification.onclick = () => {
      window.focus()
      clickRef.current(first)
      notification.close()
    }
  }, [data, t])

  const requestPermission = useCallback(() => {
    if (!('Notification' in window)) return
    void Notification.requestPermission().then(setPermission)
  }, [])

  const prs = data?.prs ?? []
  return {
    data,
    error,
    refreshing,
    refresh: useCallback(() => load(true), [load]),
    /** PRs waiting on me: to review, or approved and mergeable. */
    attention: prs.filter((p) => p.state === 'review' || p.state === 'rereview' || p.state === 'ready').length,
    fresh: fresh
      .map((id) => prs.find((p) => p.id === id))
      .filter((p): p is PullRequest => Boolean(p?.alertKey)),
    dismissFresh: useCallback(() => setFresh([]), []),
    permission,
    requestPermission,
  }
}
