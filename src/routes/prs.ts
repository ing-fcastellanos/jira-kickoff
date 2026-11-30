import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { z } from 'zod'
import type { ConfigStore } from '../config'
import type { PrService, PrSnapshot } from '../pr-service'
import type { PrsResponse, ReviewPromptResponse, ReviewResult } from '../types'
import { PROMPT_MAX_LENGTH, PROMPT_WARN_LENGTH, URL_SAFE_LENGTH, composeReviewPrompt } from '../prompt'
import { buildDeepLink, openUrl } from '../launcher'
import {
  createReviewWorktree,
  setWorktreeModel,
  setWorktreePermissionMode,
  worktreePathFor,
} from '../worktree'
import { describeError, replyWithError, say } from './errors'

/** `owner/name#12`, the same id the list hands out. */
const prId = z.string().regex(/^[\w.-]+\/[\w.-]+#\d+$/)

const mergeBody = z.object({ id: prId })

const reviewBody = z.object({
  id: prId,
  prompt: z.string().min(1).max(PROMPT_MAX_LENGTH),
  model: z.string().trim().default(''),
})

function badRequest(reply: FastifyReply, error: z.ZodError) {
  return reply.status(400).send({
    error: error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
  })
}

export const prRoutes: FastifyPluginAsync<{ store: ConfigStore; prs: PrService }> = async (app, opts) => {
  const { store, prs } = opts

  function present(reply: FastifyReply, s: PrSnapshot): PrsResponse {
    return {
      ...s,
      errors: s.errors.map((e) => ({ repo: e.repo, error: describeError(reply, e.error) })),
      error: s.error ? describeError(reply, s.error) : null,
    }
  }

  /** The worktree of a review is named after the PR, like a ticket's is after the ticket. */
  const reviewWorktree = (repoPath: string, number: number) =>
    worktreePathFor(repoPath, store.get().worktrees.dir, `pr-${number}`)

  app.get<{ Querystring: { refresh?: string } }>('/api/prs', async (req, reply) =>
    present(reply, await prs.get(req.query.refresh !== undefined)),
  )

  app.post('/api/prs/merge', async (req, reply) => {
    const parsed = mergeBody.safeParse(req.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    try {
      return { merged: true, method: await prs.merge(parsed.data.id) }
    } catch (err) {
      return replyWithError(reply, err)
    }
  })

  app.get<{ Querystring: { id?: string } }>('/api/prs/review-prompt', async (req, reply) => {
    const id = prId.safeParse(req.query.id)
    if (!id.success) return badRequest(reply, id.error)

    const found = await prs.find(id.data)
    if (!found) return reply.status(404).send({ error: say(reply, 'err.prNotFound', { pr: id.data }) })

    const config = store.get()
    const worktree = reviewWorktree(found.repo.path, found.pr.number)
    const payload: ReviewPromptResponse = {
      prompt: composeReviewPrompt(config.github.reviewPrompt, found.pr, worktree),
      worktree,
      maxLength: PROMPT_MAX_LENGTH,
      warnLength: PROMPT_WARN_LENGTH,
      defaultModel: config.launch.defaultModel,
    }
    return payload
  })

  /**
   * The same road a ticket takes on initialize: a worktree, the session's
   * settings written into it, and the deep link with the prompt.
   */
  app.post('/api/prs/review', async (req, reply) => {
    const parsed = reviewBody.safeParse(req.body)
    if (!parsed.success) return badRequest(reply, parsed.error)
    const { id, prompt, model } = parsed.data

    try {
      const found = await prs.find(id)
      if (!found) return reply.status(404).send({ error: say(reply, 'err.prNotFound', { pr: id }) })

      const config = store.get()
      const worktree = reviewWorktree(found.repo.path, found.pr.number)
      const { created, stale } = await createReviewWorktree(found.repo.path, worktree, found.pr.number)

      if (config.launch.permissionMode !== 'inherit') {
        await setWorktreePermissionMode(worktree, config.launch.permissionMode)
      }
      if (model) await setWorktreeModel(worktree, model)

      const deepLink = buildDeepLink(prompt, worktree)
      if (deepLink.length > URL_SAFE_LENGTH) {
        return reply
          .status(400)
          .send({ error: say(reply, 'err.urlTooLong', { length: deepLink.length, worktree }) })
      }

      const launchMode = config.launch.mode
      let launched = false
      let launchError: string | null = null
      if (launchMode === 'open') {
        try {
          await openUrl(deepLink)
          launched = true
        } catch (err) {
          launchError = (err as Error).message
        }
      }

      const result: ReviewResult = {
        pr: found.pr.id,
        worktree,
        worktreeCreated: created,
        worktreeStale: stale,
        deepLink,
        launchMode,
        launched,
        launchError,
        model: model || null,
      }
      return result
    } catch (err) {
      return replyWithError(reply, err)
    }
  })
}
