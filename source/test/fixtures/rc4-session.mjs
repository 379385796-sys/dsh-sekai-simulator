// DSH 0.3.0-rc.4 public session API adapter for the synchronous, in-memory
// sessions these legacy unit fixtures construct. It mirrors the old
// `Session.create(id, seed)` contract (unseeded header, snapshot validation,
// inherited end-seed marker on a non-empty copied seed) using rc.4 public
// `checkSessionLog`, `ArraySessionData`, and `Session.fromData`.
import { createRequire } from 'node:module'

const req = createRequire(process.env.D1B_RUNTIME_REQUIRE ?? new URL('../../../package.json', import.meta.url))
const { SessionId, buildSessionHeader, checkSessionLog } = req('@deepseek-ai/dsh-session')
const { Session } = req('@deepseek-ai/dsh-session-store')
const { ArraySessionData } = req('@deepseek-ai/dsh-session-data')

// These isolated fixtures never mount session state registrations. Declaring
// the read as unregistered is the same answer an empty `sessionData` service
// gives, without weakening the real rc.4 log validation above.
const unregisteredState = Object.freeze({
  getState: () => undefined,
  getStates: () => Object.freeze({}),
})

export function createSession(id, seed = []) {
  const sessionId = SessionId(id)
  const log = checkSessionLog(sessionId, buildSessionHeader(sessionId), seed, 0, 'snapshot')
  return Session.fromData(new ArraySessionData(log, unregisteredState), { mode: 'create' })
}
