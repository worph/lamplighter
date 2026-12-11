/**
 * The inference port. Nothing above this file knows which backend answers.
 *
 * - `agentic` drivers (claude-code) run their own tool loop: the session's tools are described in
 *   the prompt as an HTTP endpoint on Lamplighter, and the agent calls them itself.
 * - `tool-calling` drivers are handed the tool schemas, and Lamplighter runs the loop, executing
 *   each call in-process: through function calling (`openai`), or described in the prompt and
 *   answered in a fenced block (`text`, for endpoints with no function calling, such as
 *   Claude Code's OpenAI API).
 *
 * Either way the same tools run against the same worktree, and a session ends when the model calls
 * `finish` or `cannot` (or stops answering).
 */

export interface ToolSpec {
  name: string
  description: string
  /** JSON schema of the arguments object. */
  parameters: Record<string, unknown>
}

export interface Usage {
  /** Everything the model read: fresh input plus cache reads and writes. */
  tokens_in?: number
  tokens_out?: number
  /** Of `tokens_in`, what came from the prompt cache, and what was written to it. */
  cache_read?: number
  cache_write?: number
  /** List price; on a subscription login an estimate, not a bill. */
  cost_usd?: number
  /** Model turns in the call, when the backend said. */
  turns?: number
  models?: string[]
  wall_ms: number
}

/** An OpenAI-style completion's `usage`, as far as Lamplighter reads it. */
export interface CompletionUsage {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
}

/** Adds one completion to a running total (tool-calling loops make one per turn). */
export function addCompletion(usage: Usage, c: { usage?: CompletionUsage; model?: string }): Usage {
  // A backend that reports nothing leaves the counts absent, never zero: the hourly budget
  // charges an unreported session a flat amount rather than reading it as free.
  if (c.usage) {
    usage.tokens_in = (usage.tokens_in ?? 0) + (c.usage.prompt_tokens ?? 0)
    usage.tokens_out = (usage.tokens_out ?? 0) + (c.usage.completion_tokens ?? 0)
  }
  const cached = c.usage?.prompt_tokens_details?.cached_tokens
  if (typeof cached === 'number') usage.cache_read = (usage.cache_read ?? 0) + cached
  usage.turns = (usage.turns ?? 0) + 1
  if (c.model && !usage.models?.includes(c.model)) usage.models = [...(usage.models ?? []), c.model]
  return usage
}

export interface SessionRequest {
  sessionId: string
  prompt: string
  timeoutS: number
  tools: ToolSpec[]
  exec(name: string, args: Record<string, unknown>): Promise<string>
  /** Where an agentic backend reaches the same tools: POST `${url}/<tool>` with the token header. */
  callback: { url: string; token: string }
  /** Set by the session when `finish`/`cannot` ran — the tool-calling loop stops on it. */
  isDone(): boolean
}

export interface SessionResult {
  text: string
  usage: Usage
}

export interface CompleteRequest {
  prompt: string
  timeoutS?: number
}

export type InferenceFailure = 'auth' | 'missing' | 'busy' | 'timeout' | 'error'

/** A failure of the backend itself, never of the repo under review (invariant 6). */
export class InferenceError extends Error {
  constructor(message: string, readonly kind: InferenceFailure) {
    super(message)
    this.name = 'InferenceError'
  }
}

export interface Driver {
  name: string
  mode: 'agentic' | 'tool-calling'
  runSession(req: SessionRequest): Promise<SessionResult>
  /** Plain text in, text out — used by the chat and by anything that wants a JSON answer. */
  complete(req: CompleteRequest): Promise<SessionResult>
  probe(): Promise<{ ok: boolean; detail: string }>
}
