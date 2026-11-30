// The engineering roster: the real Bot identities one project works with.
//
// Chief is the Main Bot the user already talks to. Every other role is a Bot of its
// own, created once for a project and its owner, put in the project's sidebar section,
// and reused by every Ticket and batch of that project. The Bots are ordinary team
// Bots: the user can open each one, set its model and instructions, and read its chat.
import { createHash } from 'node:crypto'
import { normalize } from './text.js'

// Duty and permission boundary of each role, as confirmed for the first roster.
export const ROSTER_ROLES = [
  {
    role: 'implementer', name: 'Implementer', label: 'Implementer',
    duty: 'Build each approved Ticket in its own isolated worktree. Follow the Matt Skills (tdd, implement), record the real test commands and results, and leave the candidate commit for the Host.',
  },
  {
    role: 'standards', name: 'Standards', label: 'Standards',
    duty: 'Review a fixed candidate against the repository’s documented coding standards, in a new read-only Session. Give blocking findings with a file and line.',
  },
  {
    role: 'spec', name: 'Spec', label: 'Spec',
    duty: 'Check a fixed candidate against the approved Spec and Ticket, in a new read-only Session. Report what is missing, extra, or wrong.',
  },
  {
    role: 'verifier', name: 'Verifier', label: 'Verifier',
    duty: 'Re-run the project’s own verification on a fixed local candidate in an isolated worktree after the user confirms bringing it back to a Ticket. Report the real commands and results.',
  },
  {
    role: 'merger', name: 'Merger', label: 'Merger',
    duty: 'Integrate the ready candidates of a batch by dependency on the engineering branch, and hand the combined verification evidence back to Chief.',
  },
  {
    role: 'researcher', name: 'Researcher', label: 'Researcher',
    duty: 'Investigate technical, domain and decision facts when a decision needs independent checking. Hand back findings with sources.',
  },
  {
    role: 'prototyper', name: 'Prototyper', label: 'Prototyper',
    duty: 'Build an observable prototype in an isolated environment when a design decision needs behavior to be seen.',
  },
  {
    role: 'debugger', name: 'Debugger', label: 'Debugger',
    duty: 'Build a repeatable reproduction of a failure or performance regression in an isolated task, and hand back the diagnosis. Formal code changes go through an approved Ticket.',
  },
  {
    role: 'architect', name: 'Architect', label: 'Architect',
    duty: 'Read the relevant code when structural or quality friction shows, and propose evidence-based improvements. Approved changes go through a formal Ticket.',
  },
]

export const ROSTER_BY_ROLE = Object.fromEntries(ROSTER_ROLES.map(entry => [entry.role, entry]))

export const rosterDigest = text => createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16)

// A Bot name the team does not use yet: the role name, else the next free number.
function freeName(rt, base) {
  if (rt.findBot(base) === undefined) return base
  let index = 2
  while (rt.findBot(`${base} ${index}`) !== undefined) index += 1
  return `${base} ${index}`
}

// The project's sidebar section, created on first use and shared by later runs.
async function sectionFor(rt, name) {
  const wanted = normalize(name)
  const found = (rt.state.sections ?? []).find(entry => normalize(entry.name) === wanted)
  if (found !== undefined) return found
  await rt.saveSection({ name })
  return (rt.state.sections ?? []).find(entry => normalize(entry.name) === wanted) ?? { id: undefined, name }
}

// Creates the missing Bots of the roster and returns the recorded map. An entry that
// still names a live Bot is reused as it is, so a second start, a restart, or a switch
// back to the project keeps every identity and every setting the user gave it.
export async function ensureRoster(rt, { owner, project, roster, persist }) {
  const section = await sectionFor(rt, project.name || 'Engineering')
  const bots = { ...roster?.bots }
  const created = []
  const replaced = []
  const chief = rt.botOf(owner)
  for (const entry of ROSTER_ROLES) {
    const known = bots[entry.role]
    const live = known === undefined ? undefined : rt.botOf(known)
    if (live !== undefined) continue
    if (known !== undefined) replaced.push({ role: entry.role, name: rt.state.bots?.[known]?.name })
    const bot = await rt.createBot({
      name: freeName(rt, entry.name),
      role: entry.label,
      instructions: entry.duty,
      sectionId: section.id,
      quiet: true,
      ...(chief?.model ? { model: chief.model } : {}),
    })
    bots[entry.role] = bot.id
    created.push({ role: entry.role, botId: bot.id, name: bot.name })
  }
  const next = { sectionId: section.id, sectionName: section.name, bots, preparedAt: Date.now() }
  if (persist !== undefined && (created.length > 0 || replaced.length > 0 || roster?.sectionId !== section.id
    || ROSTER_ROLES.some(entry => roster?.bots?.[entry.role] !== bots[entry.role]))) {
    await persist(next)
  }
  return { ...next, created, replaced }
}

// Why a role cannot start work right now, in one line; undefined when it can. A
// project whose roster was never prepared (an old project, a read-only window) does
// not claim every role is broken: the next writable selection prepares it.
export function rosterProblem(rt, bot, roster) {
  if (bot === undefined) return roster === undefined ? undefined : 'This Bot is gone from the team; select the project again to prepare it.'
  if (bot.blocked !== undefined) return 'This Bot cannot reach its model right now.'
  if (!bot.model) return 'No model is set for this Bot.'
  if (rt.isUsable?.(bot.model) === false) return `${bot.model} is not served right now.`
  return undefined
}

// The roster as the panel and the Chief see it: every role with its real Bot, the
// model and instructions it will use, and a problem when it cannot work.
export function rosterView(rt, { owner, project, roster }) {
  const chief = rt.botOf?.(owner)
  const items = [{
    role: 'chief', botId: owner, name: chief?.name ?? owner, label: chief?.role ?? 'Main Bot',
    model: chief?.model ?? null, instructions: chief?.instructions ?? '',
    ...(chief === undefined ? {} : { sessionId: rt.chatOf?.(owner) }),
    problem: chief === undefined ? 'The Main Bot is missing.' : undefined,
  }]
  for (const entry of ROSTER_ROLES) {
    const botId = roster?.bots?.[entry.role]
    const bot = botId === undefined ? undefined : rt.botOf?.(botId)
    items.push({
      role: entry.role, botId: botId ?? null, name: bot?.name ?? entry.name, label: bot?.role ?? entry.label,
      model: bot?.model ?? null, instructions: bot?.instructions ?? entry.duty,
      duty: entry.duty, problem: rosterProblem(rt, bot, roster),
      ...(bot?.tasks === undefined ? {} : { tasks: bot.tasks }),
    })
  }
  return {
    repo: project.repo, name: project.name,
    section: roster?.sectionId === undefined ? null : { id: roster.sectionId, name: roster.sectionName },
    items,
  }
}

// The Bot a role works as. The Chief is the owner itself.
export function rosterBot(rt, { owner, roster, role }) {
  if (role === 'chief' || role === 'main') return rt.botOf(owner)
  const id = roster?.bots?.[role]
  return id === undefined ? undefined : rt.botOf(id)
}
