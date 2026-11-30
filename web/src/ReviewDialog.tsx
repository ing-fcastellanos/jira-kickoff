import { useEffect, useState } from 'react'
import type { PullRequest, ReviewPromptResponse, ReviewResult } from './types'
import { getJson, postJson } from './api'
import { Button, CopyButton, Key, Modal, ModelPicker, Note, monoInputClass } from './ui'
import { useT } from './LocaleProvider'
import type { Key as MsgKey } from './i18n'

const MODEL_PRESETS: { value: string; key: MsgKey }[] = [
  { value: '', key: 'set.modelInherit' },
  { value: 'opus', key: 'set.modelOpus' },
  { value: 'sonnet', key: 'set.modelSonnet' },
  { value: 'haiku', key: 'set.modelHaiku' },
]

const FORM_LABEL = 'text-[12.5px] font-semibold text-ink-3'

type Load =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: ReviewPromptResponse }

/**
 * The review counterpart of the branch dialog, without the branch: a PR already
 * says which commit to look at, so all that is left to decide is the prompt.
 */
export default function ReviewDialog({ pr, onClose }: { pr: PullRequest; onClose: () => void }) {
  const { t } = useT()
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  const [prompt, setPrompt] = useState('')
  const [model, setModel] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [result, setResult] = useState<ReviewResult | null>(null)

  useEffect(() => {
    let cancelled = false
    getJson<ReviewPromptResponse>(`/api/prs/review-prompt?id=${encodeURIComponent(pr.id)}`)
      .then((data) => {
        if (cancelled) return
        setLoad({ status: 'ready', data })
        setPrompt(data.prompt)
        setModel(data.defaultModel)
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoad({ status: 'error', message: (err as Error).message })
      })
    return () => {
      cancelled = true
    }
  }, [pr.id])

  const data = load.status === 'ready' ? load.data : null
  const tooLong = data ? prompt.length > data.maxLength : false
  const nearLimit = data ? prompt.length > data.warnLength : false

  const submit = async () => {
    setSubmitting(true)
    setSubmitError(null)
    try {
      setResult(await postJson<ReviewResult>('/api/prs/review', { id: pr.id, prompt, model }))
    } catch (err) {
      setSubmitError((err as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      label={`${t('rev.title')} ${pr.id}`}
      onClose={onClose}
      title={
        <>
          <p className="flex flex-wrap items-baseline gap-2">
            <Key as="strong">{pr.id}</Key>
            <span className="text-[11.5px] text-ink-5">{t('rev.by', { author: pr.author })}</span>
          </p>
          <h2 className="text-[15px] leading-snug font-semibold text-pretty text-ink">
            <span className="syntax">## </span>
            {pr.title}
          </h2>
        </>
      }
      footer={
        !result && (
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={() => void submit()}
              disabled={!data || submitting || tooLong || prompt.trim() === ''}
            >
              {submitting ? t('rev.submitting') : t('rev.submit')}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4 px-4.5 py-4">
        {result ? (
          <ResultView result={result} prompt={prompt} onClose={onClose} />
        ) : (
          <>
            {load.status === 'loading' && <p className="text-[12.5px] text-ink-5">{t('rev.loading')}</p>}
            {load.status === 'error' && <Note tone="danger">{load.message}</Note>}

            {data && (
              <>
                <p className="font-mono text-[11.5px] break-all text-ink-6">
                  {pr.headBranch} <span className="text-line-strong">→</span>{' '}
                  <span className="text-ok">{pr.baseBranch}</span> <span className="text-line-strong">·</span>{' '}
                  {t('rev.worktreeHint', { path: data.worktree })}
                </p>

                <div className="flex flex-col gap-1.5">
                  <label className={FORM_LABEL}>{t('branch.model')}</label>
                  <ModelPicker
                    value={model}
                    onChange={setModel}
                    presets={MODEL_PRESETS.map((m) => ({ value: m.value, label: t(m.key) }))}
                    placeholder={t('set.modelPlaceholder')}
                  />
                  <p className="text-[11.5px] text-ink-5">{t('branch.modelHint')}</p>
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="flex items-baseline justify-between gap-3">
                    <label htmlFor="review-prompt" className={FORM_LABEL}>
                      {t('rev.prompt')}
                    </label>
                    <span
                      className={`font-mono text-[11.5px] ${
                        tooLong ? 'text-danger' : nearLimit ? 'text-warn' : 'text-ink-6'
                      }`}
                    >
                      {prompt.length} / {data.maxLength}
                    </span>
                  </div>
                  <textarea
                    id="review-prompt"
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    rows={10}
                    spellCheck={false}
                    className={`${monoInputClass} resize-y text-[11.5px] leading-[1.65] text-ink-2`}
                  />
                  <p className="text-[11.5px] text-ink-5">
                    {tooLong ? (
                      <span className="text-danger">{t('branch.promptTooLong')}</span>
                    ) : nearLimit ? (
                      <span className="text-warn">{t('branch.promptNearLimit')}</span>
                    ) : (
                      t('branch.promptPlain')
                    )}
                  </p>
                </div>

                {submitError && <Note tone="danger">{submitError}</Note>}
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}

function ResultView({
  result,
  prompt,
  onClose,
}: {
  result: ReviewResult
  prompt: string
  onClose: () => void
}) {
  const { t } = useT()
  const ok = result.launched || result.launchMode === 'clipboard'

  const title = result.launched
    ? t('result.launched')
    : result.launchMode === 'clipboard'
      ? t('result.clipboard')
      : t('result.failed')

  const body = result.launched
    ? t('result.launchedBody')
    : result.launchMode === 'clipboard'
      ? t('result.clipboardBody')
      : result.launchError

  const what = result.worktreeStale ? t('rev.stale') : result.worktreeCreated ? t('rev.created') : t('rev.reused')

  return (
    <div className="flex flex-col gap-4">
      <Note tone={ok ? 'ok' : 'warn'} title={title}>
        {body}
      </Note>

      <dl className="flex flex-col gap-2">
        <div className="flex gap-3">
          <dt className="w-[86px] shrink-0 text-xs text-ink-5">{t('result.worktree')}</dt>
          <dd className="min-w-0 font-mono text-[11.5px] break-all text-ink-2">{result.worktree}</dd>
        </div>
        <div className="flex gap-3">
          <dt className="w-[86px] shrink-0 text-xs text-ink-5">{t('result.model')}</dt>
          <dd className="min-w-0 text-[12.5px] break-all text-ink-3">{result.model ?? t('set.modelInherit')}</dd>
        </div>
        <div className="flex gap-3">
          <dt className="w-[86px] shrink-0 text-xs text-ink-5">{t('rev.what')}</dt>
          <dd className={`min-w-0 text-[12.5px] ${result.worktreeStale ? 'text-warn' : 'text-ink-3'}`}>{what}</dd>
        </div>
      </dl>

      <div className="flex flex-wrap items-center gap-2">
        <CopyButton text={prompt} label={t('result.copyPrompt')} />
        <CopyButton text={result.worktree} label={t('result.copyPath')} />
        {!result.launched && result.launchMode === 'open' && (
          <a
            href={result.deepLink}
            className="rounded-md border border-line-strong bg-control px-3 py-1.5 text-xs font-medium text-ink-3 hover:bg-control-hover"
          >
            {t('result.openManually')}
          </a>
        )}
        <Button variant="primary" onClick={onClose} className="ml-auto">
          {t('common.done')}
        </Button>
      </div>
    </div>
  )
}
