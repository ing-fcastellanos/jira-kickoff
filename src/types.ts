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

/**
 * What happened with the ticket's status when it was initialized.
 *
 * `already` is a success and not a no-op worth hiding: it is the answer to "did
 * this leave my board right?". `unavailable` means the workflow does not go from
 * where the ticket is to the configured status, and `failed` that Jira refused.
 * Neither of them aborts anything: the worktree and the session are the point.
 */
export type TransitionOutcome = 'moved' | 'already' | 'unavailable' | 'failed' | 'disabled'

export interface TicketTransition {
  /** Where the ticket was, as fresh as we could tell. */
  from: string
  /** The configured target. Empty when the feature is switched off. */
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
  /** The protocol handler accepted the invocation; not that the session opened. */
  launched: boolean
  launchError: string | null
  /** Null when inherited: nothing was written to the worktree's settings. */
  model: string | null
  transition: TicketTransition
}

export interface TicketComment {
  id: string
  author: string
  avatar: string | null
  at: string
  /** Markdown, converted from the ADF that Jira returns. */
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
  /** Markdown, converted from the ADF that Jira returns. */
  description: string
  comments: TicketComment[]
}

export interface TicketActivity {
  /** Null when it only appears in the history and there is no worktree left. */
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
  /** Lives inside the configured worktree folder; only these can be deleted. */
  managed: boolean
  isMain: boolean
  /** Leftovers of a removal that did not finish: only the folder is still there. */
  prunable: boolean
  dirty: boolean
  unpushed: number
  remoteBranchExists: boolean
  merged: boolean
}

export interface WorktreesResponse {
  worktrees: WorktreeInfo[]
  errors: { projectKey: string; error: string }[]
  /** To label the open button without the UI having to ask for the settings. */
  editorLabel: string
  fetchedAt: string
}

export interface BranchesResponse {
  projectKey: string
  repo: string
  baseBranch: string
  /** Name suggested from the pattern in config.json. */
  suggested: string
  /** Branches that already mention this ticket, in any casing. */
  matches: Branch[]
  branches: Branch[]
  /** If the remote did not answer: the list is local only and this says why. */
  remoteError: string | null
  /** The configured default model, so the dialog can preselect it before any override. */
  defaultModel: string
  fetchedAt: string
}

/**
 * Where a pull request stands, from the point of view of what I have to do.
 *
 * Mine: `waiting` for a review, `changes` requested, `conflicts` to solve in the
 * session that wrote it, `approved` but not mergeable yet, `updating` because it
 * is approved and behind its base, `ready` to merge.
 * Somebody else's: `review` it, `rereview` it because it moved on since I looked,
 * or already `reviewed`. `draft` is shared: nothing to do yet.
 */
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

export type PrChecks = 'success' | 'failure' | 'pending' | null
export type MergeMethod = 'merge' | 'squash'

export interface PullRequest {
  /** `owner/name#number`. */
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
  checks: PrChecks
  state: PrState
  /** Conversation comments plus inline review comments. */
  comments: number
  /** Inline threads I have written in, and how many of them got an answer after. */
  myThreads: number
  myThreadsAnswered: number
  /** My own latest review on somebody else's PR. */
  myReview: 'approved' | 'changes' | 'commented' | null
  approvedBy: string[]
  /** What the merge button would use; null if the repository allows neither. */
  mergeMethod: MergeMethod | null
  /** A review was asked of me by name, or of a team I belong to. */
  requested: 'me' | 'team' | null
  /** False for a PR from a repository with no clone here: it can be seen, not reviewed in a session. */
  local: boolean
  /** Identity of the thing worth alerting about; null when there is nothing. */
  alertKey: string | null
  /** The last time the panel asked GitHub to update this branch, if it did. */
  autoUpdate: { at: string; error: string | null } | null
}

export interface PrsResponse {
  enabled: boolean
  /** My GitHub login, which is what tells mine from the rest. */
  viewer: string | null
  repos: { slug: string; path: string }[]
  prs: PullRequest[]
  /** A repository that could not be read does not hide the others. */
  errors: { repo: string; error: string }[]
  /** The whole query failed: no credentials, no network. `prs` is the last good list. */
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
  /** The worktree already existed and could not be moved to the PR's last commit. */
  worktreeStale: boolean
  deepLink: string
  launchMode: 'open' | 'clipboard'
  launched: boolean
  launchError: string | null
  model: string | null
}
