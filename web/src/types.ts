export interface ProjectHealth {
  key: string
  repo: string
  baseBranch: string
  enabled: boolean
  repoExists: boolean
  isGitRepo: boolean
}

export type PermissionMode =
  | 'inherit'
  | 'default'
  | 'plan'
  | 'acceptEdits'
  | 'auto'
  | 'bypassPermissions'

export interface PromptSettings {
  base: string
  additions: string[]
}

export interface ProjectSettings {
  repo: string
  baseBranch: string
  enabled: boolean
  prompt?: Partial<PromptSettings>
}

export interface FileConfig {
  server: { port: number }
  jira: { site: string; statuses: string[]; extraJql: string; inProgressStatus: string }
  worktrees: { dir: string; alignOriginHead: boolean }
  branch: { pattern: string; slugMaxLength: number }
  launch: { mode: 'open' | 'clipboard'; permissionMode: PermissionMode; defaultModel: string }
  editor: { label: string; command: string; args: string[] }
  prompt: PromptSettings
  github: {
    enabled: boolean
    includeProjects: boolean
    repos: string[]
    includeReviewRequests: boolean
    pollSeconds: number
    autoUpdateBranch: boolean
    reviewPrompt: string
  }
  projects: Record<string, ProjectSettings>
}

export interface Placeholder {
  token: string
  description: string
}

export interface SetupState {
  configured: boolean
  hasCredentials: boolean
  email: string | null
  site: string
  projectCount: number
  paths: { config: string; credentials: string }
}

export interface SettingsResponse {
  config: FileConfig
  placeholders: Placeholder[]
  branchPlaceholders: Placeholder[]
  reviewPlaceholders: Placeholder[]
  promptLimits: { max: number; warn: number }
  credentials: { configured: boolean; email: string | null }
}

export interface Health {
  ok: boolean
  problems: string[]
  jira: { site: string; credentialsConfigured: boolean; email: string | null }
  git: { available: boolean; version: string | null }
  projects: ProjectHealth[]
}

export interface Ticket {
  key: string
  projectKey: string
  projectName: string
  summary: string
  status: string
  statusCategory: string
  issueType: string
  priority: string | null
  updated: string
  url: string
}

export interface TicketsResponse {
  tickets: Ticket[]
  fetchedAt: string
  jql: string
}

export interface Branch {
  name: string
  remote: boolean
  local: boolean
}

export type BranchAction =
  | 'reused-worktree'
  | 'checked-out-local'
  | 'tracked-remote'
  | 'created-from-base'

export interface PromptResponse {
  prompt: string
  worktree: string
  maxLength: number
  warnLength: number
}

export type TransitionOutcome = 'moved' | 'already' | 'unavailable' | 'failed' | 'disabled'

export interface TicketTransition {
  from: string
  to: string
  outcome: TransitionOutcome
  error?: string
}

export interface InitializeResult {
  ticketKey: string
  branch: string
  branchAction: BranchAction
  worktree: string
  worktreeCreated: boolean
  deepLink: string
  launchMode: 'open' | 'clipboard'
  launched: boolean
  launchError: string | null
  model: string | null
  transition: TicketTransition
}

export interface TicketComment {
  id: string
  author: string
  avatar: string | null
  at: string
  body: string
}

export interface TicketDetail {
  key: string
  url: string
  summary: string
  status: string
  statusCategory: string
  issueType: string
  priority: string | null
  resolution: string | null
  assignee: { name: string; avatar: string | null } | null
  reporter: { name: string; avatar: string | null } | null
  created: string
  updated: string
  dueDate: string | null
  labels: string[]
  components: string[]
  parent: { key: string; summary: string; url: string } | null
  description: string
  comments: TicketComment[]
}

export interface TicketActivity {
  projectKey: string | null
  worktree: { path: string; branch: string | null; dirty: boolean } | null
  lastInitializedAt: string | null
  lastBranch: string | null
  times: number
}

export interface ActivityResponse {
  byTicket: Record<string, TicketActivity>
  fetchedAt: string
}

export interface WorktreeInfo {
  projectKey: string
  repo: string
  path: string
  name: string
  branch: string | null
  managed: boolean
  isMain: boolean
  prunable: boolean
  dirty: boolean
  unpushed: number
  remoteBranchExists: boolean
  merged: boolean
}

export interface WorktreesResponse {
  worktrees: WorktreeInfo[]
  errors: { projectKey: string; error: string }[]
  editorLabel: string
  fetchedAt: string
}

export interface BranchesResponse {
  projectKey: string
  repo: string
  baseBranch: string
  suggested: string
  matches: Branch[]
  branches: Branch[]
  remoteError: string | null
  defaultModel: string
  fetchedAt: string
}

export type PrState =
  | 'draft'
  | 'waiting'
  | 'changes'
  | 'conflicts'
  | 'approved'
  | 'updating'
  | 'ready'
  | 'review'
  | 'rereview'
  | 'reviewed'

export type MergeMethod = 'merge' | 'squash'

export interface PullRequest {
  id: string
  repo: string
  number: number
  title: string
  url: string
  author: string
  authorAvatar: string | null
  mine: boolean
  isDraft: boolean
  headBranch: string
  baseBranch: string
  headSha: string
  createdAt: string
  updatedAt: string
  additions: number
  deletions: number
  changedFiles: number
  checks: 'success' | 'failure' | 'pending' | null
  state: PrState
  /** Conversation comments plus inline review comments. */
  comments: number
  /** Inline threads I have written in, and how many of them got an answer after. */
  myThreads: number
  myThreadsAnswered: number
  myReview: 'approved' | 'changes' | 'commented' | null
  approvedBy: string[]
  mergeMethod: MergeMethod | null
  requested: 'me' | 'team' | null
  local: boolean
  alertKey: string | null
  autoUpdate: { at: string; error: string | null } | null
}

export interface PrsResponse {
  enabled: boolean
  viewer: string | null
  repos: { slug: string; path: string }[]
  prs: PullRequest[]
  errors: { repo: string; error: string }[]
  error: string | null
  fetchedAt: string | null
  pollSeconds: number
}

export interface ReviewPromptResponse {
  prompt: string
  worktree: string
  maxLength: number
  warnLength: number
  defaultModel: string
}

export interface ReviewResult {
  pr: string
  worktree: string
  worktreeCreated: boolean
  worktreeStale: boolean
  deepLink: string
  launchMode: 'open' | 'clipboard'
  launched: boolean
  launchError: string | null
  model: string | null
}
