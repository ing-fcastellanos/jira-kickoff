import { useState } from 'react'
import type { PrState, PrsResponse, PullRequest } from './types'
import { postJson } from './api'
import { Button, Key, Note } from './ui'
import { useT } from './LocaleProvider'
import type { Key as MsgKey } from './i18n'
import type { AlertPermission } from './usePullRequests'

const STATE_LABEL: Record<Exclude<PrState, 'reviewed'>, MsgKey> = {
  draft: 'pr.state.draft',
  waiting: 'pr.state.waiting',
  changes: 'pr.state.changes',
  conflicts: 'pr.state.conflicts',
  approved: 'pr.state.approved',
  updating: 'pr.state.updating',
  ready: 'pr.state.ready',
  review: 'pr.state.review',
  rereview: 'pr.state.rereview',
}

const STATE_TONE: Record<PrState, string> = {
  draft: 'bg-control text-ink-5',
  waiting: 'bg-info-bg text-info',
  changes: 'bg-danger-bg text-danger',
  conflicts: 'bg-danger-bg text-danger',
  approved: 'bg-warn-bg text-warn',
  updating: 'bg-warn-bg text-warn',
  ready: 'bg-ok-bg text-ok',
  review: 'bg-accent-soft text-accent',
  rereview: 'bg-accent-soft text-accent',
  reviewed: 'bg-control text-ink-4',
}

const REVIEWED_LABEL: Record<NonNullable<PullRequest['myReview']>, MsgKey> = {
  approved: 'pr.reviewed.approved',
  changes: 'pr.reviewed.changes',
  commented: 'pr.reviewed.commented',
}

/** Mine are read top to bottom as "what can I close first". */
const MINE_ORDER: PrState[] = ['ready', 'updating', 'approved', 'changes', 'conflicts', 'waiting', 'draft']

function stateLabel(pr: PullRequest, t: (key: MsgKey) => string): string {
  if (pr.state === 'reviewed') return t(REVIEWED_LABEL[pr.myReview ?? 'commented'])
  return t(STATE_LABEL[pr.state])
}

/** The one line under the title that explains the badge, when it needs explaining. */
function Detail({ pr }: { pr: PullRequest }) {
  const { t, rel } = useT()

  if (pr.state === 'updating') {
    if (pr.autoUpdate?.error) {
      return <span className="text-warn">{t('pr.updateFailed', { error: pr.autoUpdate.error })}</span>
    }
    return (
      <span>
        {pr.autoUpdate
          ? t('pr.updateRequested', { time: rel(pr.autoUpdate.at) })
          : t('pr.updateOff', { base: pr.baseBranch })}
      </span>
    )
  }
  if (pr.state === 'conflicts') return <span>{t('pr.conflictsHint')}</span>
  if (pr.mine && pr.approvedBy.length > 0) {
    return <span>{t('pr.approvedBy', { who: pr.approvedBy.join(', ') })}</span>
  }
  return null
}

/**
 * Merging takes two clicks on the same button. It is the one action here that
 * cannot be taken back, and a dialog for a single yes/no would be heavier than
 * the thing it guards.
 */
function MergeButton({ pr, onMerged }: { pr: PullRequest; onMerged: () => void }) {
  const { t } = useT()
  const [step, setStep] = useState<'idle' | 'confirm' | 'busy'>('idle')
  const [error, setError] = useState<string | null>(null)

  if (!pr.mergeMethod) return <span className="text-[11.5px] text-warn">{t('pr.noMergeMethod')}</span>

  const merge = async () => {
    setStep('busy')
    setError(null)
    try {
      await postJson('/api/prs/merge', { id: pr.id })
      onMerged()
    } catch (err) {
      setError((err as Error).message)
      setStep('idle')
    }
  }

  return (
    <>
      {error && <span className="min-w-0 text-[11.5px] break-words text-danger">{error}</span>}
      {step === 'confirm' && (
        <Button variant="ghost" onClick={() => setStep('idle')}>
          {t('common.cancel')}
        </Button>
      )}
      <Button
        variant="primary"
        disabled={step === 'busy'}
        onClick={() => (step === 'confirm' ? void merge() : setStep('confirm'))}
      >
        {step === 'busy'
          ? t('pr.merging')
          : step === 'confirm'
            ? t(pr.mergeMethod === 'merge' ? 'pr.mergeConfirmMerge' : 'pr.mergeConfirmSquash')
            : t('pr.merge')}
      </Button>
    </>
  )
}

function PrCard({
  pr,
  index,
  onReview,
  onChanged,
}: {
  pr: PullRequest
  index: number
  onReview: (pr: PullRequest) => void
  onChanged: () => void
}) {
  const { t, rel } = useT()
  const wantsMe = pr.state === 'review' || pr.state === 'rereview' || pr.state === 'ready'

  return (
    <article
      className={`rise flex flex-col gap-2 rounded-lg border bg-card px-4 py-3.5 shadow-[0_1px_3px_rgba(0,0,0,0.45)] ${
        wantsMe ? 'border-accent' : 'border-line hover:border-line-strong'
      }`}
      style={{ animationDelay: `${Math.min(index, 12) * 22}ms` }}
    >
      <div className="flex flex-wrap items-center gap-x-[9px] gap-y-1.5">
        <a href={pr.url} target="_blank" rel="noreferrer" className="hover:underline">
          <Key>{pr.id}</Key>
        </a>
        <span className={`badge ${STATE_TONE[pr.state]}`}>{stateLabel(pr, t)}</span>
        {pr.checks === 'failure' && (
          <span className="badge bg-danger-bg text-danger">{t('pr.checksFailing')}</span>
        )}
        {pr.checks === 'pending' && <span className="badge bg-warn-bg text-warn">{t('pr.checksRunning')}</span>}
        {pr.requested && (
          <span className="badge bg-info-bg text-info">
            {t(pr.requested === 'me' ? 'pr.requestedMe' : 'pr.requestedTeam')}
          </span>
        )}
        {pr.myThreads > 0 && (
          <>
            <span className="badge bg-control text-ink-3">{t('pr.commented', { n: pr.myThreads })}</span>
            {pr.myThreadsAnswered > 0 ? (
              <span
                className={`badge ${
                  pr.myThreadsAnswered === pr.myThreads ? 'bg-ok-bg text-ok' : 'bg-warn-bg text-warn'
                }`}
              >
                {t('pr.answered', { answered: pr.myThreadsAnswered, total: pr.myThreads })}
              </span>
            ) : (
              <span className="badge bg-control text-ink-5">{t('pr.unanswered')}</span>
            )}
          </>
        )}
        {!pr.mine && <span className="text-[11.5px] text-ink-4">@{pr.author}</span>}
        <span className="ml-auto shrink-0 text-[11.5px] text-ink-6">{rel(pr.updatedAt)}</span>
      </div>

      <p className="text-[14.5px] leading-snug font-semibold text-pretty text-ink">
        <span className="syntax">### </span>
        {pr.title}
      </p>

      <div className="flex flex-wrap items-center justify-between gap-x-3.5 gap-y-2">
        <div className="flex min-w-0 flex-col gap-1 text-xs text-ink-5">
          <span className="flex min-w-0 items-center gap-2 font-mono text-[11.5px] text-ink-6">
            <span className="truncate">
              {pr.headBranch} <span className="text-line-strong">→</span> {pr.baseBranch}
            </span>
            <span className="shrink-0">
              <span className="text-ok">+{pr.additions}</span> <span className="text-danger">−{pr.deletions}</span>
            </span>
            {pr.comments > 0 && <span className="shrink-0">{t('pr.comments', { n: pr.comments })}</span>}
          </span>
          <Detail pr={pr} />
        </div>

        <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-[7px]">
          {pr.mine && pr.state === 'ready' && <MergeButton pr={pr} onMerged={onChanged} />}
          {!pr.mine && !pr.isDraft && !pr.local && (
            <span className="text-[11.5px] text-ink-6">{t('pr.noClone')}</span>
          )}
          {!pr.mine && !pr.isDraft && pr.local && (
            <Button variant={wantsMe ? 'primary' : 'quiet'} onClick={() => onReview(pr)}>
              {pr.state === 'reviewed' ? t('pr.reviewAgain') : t('pr.review')}
            </Button>
          )}
        </div>
      </div>
    </article>
  )
}

export default function PullRequests({
  data,
  error,
  permission,
  onRequestPermission,
  onReview,
  onChanged,
}: {
  data: PrsResponse | null
  error: string | null
  permission: AlertPermission
  onRequestPermission: () => void
  onReview: (pr: PullRequest) => void
  onChanged: () => void
}) {
  const { t } = useT()

  if (!data) {
    return error ? (
      <Note tone="danger" title={t('pr.errorTitle')}>
        {error}
      </Note>
    ) : (
      <p className="text-[13px] text-ink-5">{t('pr.loading')}</p>
    )
  }

  if (!data.enabled) {
    return (
      <div className="rounded-lg border border-line bg-card px-4 py-12 text-center">
        <p className="text-[13px] text-ink-5">{t('pr.disabled')}</p>
      </div>
    )
  }

  const review = data.prs.filter((p) => p.state === 'review' || p.state === 'rereview')
  const mine = data.prs
    .filter((p) => p.mine)
    .sort((a, b) => MINE_ORDER.indexOf(a.state) - MINE_ORDER.indexOf(b.state))
  const others = data.prs.filter((p) => !p.mine && p.state !== 'review' && p.state !== 'rereview')

  const groups: [MsgKey, PullRequest[]][] = [
    ['pr.groupReview', review],
    ['pr.groupMine', mine],
    ['pr.groupOthers', others],
  ]
  const repos = data.repos.map((r) => r.slug).join(', ') || '—'
  let row = 0

  return (
    <>
      {/* With a list on screen the failure is a note above it, not a replacement. */}
      {(data.error ?? error) && (
        <Note tone="danger" title={t(data.prs.length > 0 ? 'pr.staleTitle' : 'pr.errorTitle')}>
          {data.error ?? error}
        </Note>
      )}

      {data.errors.length > 0 && (
        <Note tone="warn" title={t('pr.repoErrors')}>
          <ul className="flex flex-col gap-1">
            {data.errors.map((e) => (
              <li key={e.repo}>
                <span className="font-mono text-[11.5px] text-ink-2">{e.repo}</span> · {e.error}
              </li>
            ))}
          </ul>
        </Note>
      )}

      {data.repos.length === 0 && data.prs.length === 0 && data.errors.length === 0 && !data.error && (
        <div className="rounded-lg border border-line bg-card px-4 py-12 text-center">
          <p className="text-[13px] text-ink-5">{t('pr.noRepos')}</p>
        </div>
      )}

      {data.repos.length > 0 && data.prs.length === 0 && !data.error && (
        <div className="rounded-lg border border-line bg-card px-4 py-12 text-center">
          <p className="text-[13px] text-ink-5">{t('pr.empty', { repos })}</p>
        </div>
      )}

      {groups.map(
        ([title, prs]) =>
          prs.length > 0 && (
            <section key={title} className="flex flex-col gap-2.5">
              <h2 className="flex flex-wrap items-baseline gap-[9px]">
                <span className="text-[13px] font-medium text-ink-3">
                  <span className="syntax">## </span>
                  {t(title)}
                </span>
                <span className="text-[11.5px] text-ink-6">{prs.length}</span>
              </h2>
              <div className="flex flex-col gap-2">
                {prs.map((pr) => (
                  <PrCard key={pr.id} pr={pr} index={row++} onReview={onReview} onChanged={onChanged} />
                ))}
              </div>
            </section>
          ),
      )}

      {(data.repos.length > 0 || data.prs.length > 0) && (
        <footer className="mt-1.5 flex flex-wrap items-center justify-between gap-4 border-t border-line-soft pt-4">
          <span className="font-mono text-[11.5px] break-all text-ink-6">
            {t('pr.tracking', { repos, seconds: data.pollSeconds })}
          </span>
          {permission === 'default' && <Button onClick={onRequestPermission}>{t('pr.alertsEnable')}</Button>}
          {permission === 'granted' && <span className="text-[11.5px] text-ok">{t('pr.alertsOn')}</span>}
          {permission === 'denied' && <span className="text-[11.5px] text-ink-6">{t('pr.alertsBlocked')}</span>}
        </footer>
      )}
    </>
  )
}
