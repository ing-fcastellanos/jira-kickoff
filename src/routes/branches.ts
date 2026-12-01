import type { FastifyPluginAsync } from 'fastify'
import type { ConfigStore } from '../config'
import type { TicketService } from '../ticket-service'
import type { Branch, BranchesResponse } from '../types'
import { GitError, localBranches, remoteBranches } from '../git'
import { matchesTicket, suggestBranchName } from '../branch-name'
import { replyWithError, say } from './errors'

function merge(remote: string[], local: string[]): Branch[] {
  const names = new Set([...remote, ...local])
  const remoteSet = new Set(remote)
  const localSet = new Set(local)
  return [...names]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ name, remote: remoteSet.has(name), local: localSet.has(name) }))
}

export const branchRoutes: FastifyPluginAsync<{
  store: ConfigStore
  tickets: TicketService
}> = async (app, opts) => {
  const { store, tickets } = opts

  app.get<{ Params: { ticketKey: string } }>('/api/branches/:ticketKey', async (req, reply) => {
    const config = store.get()
    const ticketKey = req.params.ticketKey.toUpperCase()

    let ticket
    try {
      ticket = await tickets.find(ticketKey)
    } catch (err) {
      return replyWithError(reply, err)
    }

    if (!ticket) {
      return reply.status(404).send({ error: say(reply, 'err.ticketNotFound', { ticket: ticketKey }) })
    }

    const project = config.projects[ticket.projectKey]
    if (!project) {
      return reply.status(400).send({
        error: say(reply, 'err.projectNotConfigured', { project: ticket.projectKey }),
      })
    }

    const suggested = suggestBranchName({
      pattern: config.branch.pattern,
      ticketKey: ticket.key,
      summary: ticket.summary,
      slugMaxLength: config.branch.slugMaxLength,
    })

    // If the remote does not answer we carry on with the local ones: knowing a
    // branch for the ticket already exists is worth more than failing the whole
    // screen.
    let remote: string[] = []
    let remoteError: string | null = null
    try {
      remote = await remoteBranches(project.repo)
    } catch (err) {
      if (!(err instanceof GitError)) throw err
      remoteError = err.message
    }

    let local: string[]
    try {
      local = await localBranches(project.repo)
    } catch (err) {
      return replyWithError(reply, err)
    }

    const branches = merge(remote, local)

    const payload: BranchesResponse = {
      projectKey: ticket.projectKey,
      repo: project.repo,
      baseBranch: project.baseBranch,
      suggested,
      matches: branches.filter((b) => matchesTicket(b.name, ticket.key)),
      branches,
      remoteError,
      defaultModel: config.launch.defaultModel,
      fetchedAt: new Date().toISOString(),
    }
    return payload
  })
}
