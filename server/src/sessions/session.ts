import { randomBytes, randomUUID } from 'node:crypto'
import type { CheckDef } from '../checks/index.js'
import type { Lead, RecordedFinding, Until } from '../findings/index.js'
import type { RepoRow } from '../repos/registry.js'
import type { Workspace } from './workspace.js'

export type SessionKind = 'round' | 'author' | 'confirm' | 'arbiter'

/** A token outlives its session's clock by this much, so a late `finish` still lands. */
export const SESSION_SLACK_S = 600

export type { RecordedFinding }

/** One judgement an arbiter session made (§6.4); the backend applies it after the session. */
export interface ArbiterDecision {
  finding_id: string
  decision: 'admit' | 'defer' | 'decline'
  rationale: string
  precedents: string[]
  /** On a defer: what it waits for (§6.6). The backend adds the backstop date. */
  until?: Until
  /** On a defer or decline: a suspected finding for a probe round (§6.6). */
  lead?: Lead
  /** On a decline: the finding this one is the same as (§6.6). */
  duplicate_of?: string
}

/** What an arbiter session may judge, and the precedents it was shown and may cite. */
export interface ArbiterBrief {
  candidates: Map<string, { sensitive: boolean; check: string }>
  precedents: Set<string>
  decisions: ArbiterDecision[]
  /** A finding of this repo, by id, as far as the arbiter may cite it (in `until.lands`, `duplicate_of`). */
  finding?: (id: string) => { check: string; state: string; duplicate_of: string | null } | undefined
  /** The checks enabled on this repo, with their categories: what a lead may name. */
  checks?: Map<string, string[]>
}

/** How a fix should land, as its validator judges it (§9.2). */
export const LANDINGS = ['push', 'review', 'report'] as const
export type LandingVerdict = (typeof LANDINGS)[number]

/** A validation session of a delivery-`auto` proposal, or of a push that follows a person's note: it also judges how the fix lands. */
export interface LandingBrief {
  verdict?: { landing: LandingVerdict; why: string }
}

/**
 * One model session against one worktree. Lives in memory only: the token is minted here, handed
 * to the model, and dies with the session (Touchstone's workshop session, services/workshop.ts).
 */
export interface Session {
  id: string
  /** A UUID — claude-code's sessionId must be one. */
  agentSessionId: string
  token: string
  kind: SessionKind
  repo: RepoRow
  /** The check under review or being fixed; an arbiter session judges every check at once and has none. */
  check?: CheckDef
  /** Arbiter sessions only. */
  arbiter?: ArbiterBrief
  /** Validation sessions that also judge how the fix lands only. */
  landing?: LandingBrief
  /** The host worktree: commits, fingerprints and repo context are read from it, never by running its code. */
  worktree: string
  /** Where the tools act: the worktree itself, or the session's sandbox. */
  ws: Workspace
  /** Diff scope: the range under review. */
  base?: string
  head: string
  allowWrite: boolean
  /** Cap on one `run` call (sandbox sessions). */
  runTimeoutS: number
  expiresAt: number
  findings: RecordedFinding[]
  written: Set<string>
  calls: number
  /** The last workspace tool the model called, and when (ms): the live progress the UI shows. */
  lastTool?: string
  lastCallAt?: number
  done: { status: 'finished' | 'cannot'; text: string } | null
}

export class SessionRegistry {
  private byToken = new Map<string, Session>()

  open(init: Omit<Session, 'token' | 'agentSessionId' | 'findings' | 'written' | 'calls' | 'done' | 'expiresAt'> & { timeoutS: number }): Session {
    const { timeoutS, ...rest } = init
    const s: Session = {
      ...rest,
      token: randomBytes(24).toString('base64url'),
      agentSessionId: randomUUID(),
      expiresAt: Date.now() + (timeoutS + SESSION_SLACK_S) * 1000,
      findings: [],
      written: new Set(),
      calls: 0,
      done: null,
    }
    this.byToken.set(s.token, s)
    return s
  }

  /** The session a token names, if it is live. A finished session refuses further calls. */
  lookup(token: string | undefined): Session | undefined {
    if (!token) return undefined
    const s = this.byToken.get(token)
    if (!s) return undefined
    if (Date.now() > s.expiresAt) {
      this.byToken.delete(token)
      return undefined
    }
    return s
  }

  /** The open session with this id (a session's id is its round's), if any. */
  byId(id: string): Session | undefined {
    for (const s of this.byToken.values()) if (s.id === id) return s
    return undefined
  }

  close(s: Session): void {
    this.byToken.delete(s.token)
  }
}
