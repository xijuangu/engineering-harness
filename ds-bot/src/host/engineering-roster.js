// The engineering roster: the real Bot identities one project works with.
//
// Chief is the Main Bot the user already talks to. Every other role is a Bot of its
// own, created once for a project and its owner, put in the project's sidebar section,
// and reused by every Ticket and batch of that project. The Bots are ordinary team
// Bots: the user can open each one, set its model and instructions, and read its chat.
import { createHash } from 'node:crypto'
import { normalize, sectionNameOf } from './text.js'

// Duty and permission boundary of each role, as confirmed for the first roster.
export const ROSTER_ROLES = [
  {
    role: 'implementer', name: 'Implementer', label: 'Implementer',
    duty: 'Build approved Tickets in isolated worktrees. Choose applicable Skills such as implement and tdd, and record actual checks and results for the Host.',
  },
  {
    role: 'standards', name: 'Standards', label: 'Standards',
    duty: 'Use the Standards axis of code-review to check a fixed candidate against the repository standards. Report blocking findings with a file and line.',
  },
  {
    role: 'spec', name: 'Spec', label: 'Spec',
    duty: 'Use the Spec axis of code-review to check a fixed candidate against the approved behavior. Report mismatches with evidence.',
  },
  {
    role: 'verifier', name: 'Verifier', label: 'Verifier',
    duty: 'Use verify-candidate on a fixed, user-approved local candidate in its isolated worktree. Report actual checks and results.',
  },
  {
    role: 'merger', name: 'Merger', label: 'Merger',
    duty: 'Check how a batch fits together. Use verify-candidate on the integrated commit and hand the evidence back to Chief.',
  },
  {
    role: 'researcher', name: 'Researcher', label: 'Researcher',
    duty: 'Investigate facts that matter to the decision. Use research or other relevant Skills and hand back findings with primary sources.',
  },
  {
    role: 'prototyper', name: 'Prototyper', label: 'Prototyper',
    duty: 'Use the prototype Skill when actual behavior will inform a decision. Work in a disposable location and hand back what the prototype shows.',
  },
  {
    role: 'debugger', name: 'Debugger', label: 'Debugger',
    duty: 'Use diagnosing-bugs or other relevant Skills to reproduce a failure and establish its cause. Hand back the minimal repro and findings.',
  },
  {
    role: 'architect', name: 'Architect', label: 'Architect',
    duty: 'Investigate concrete structural friction with Skills such as codebase-design. Hand back alternatives and trade-offs for the decision.',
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
async function sectionFor(rt, name, id) {
  const sections = rt.state.sections ?? []
  const label = sectionNameOf(name) || 'Engineering'
  const wanted = normalize(label)
  return sections.find(entry => entry.id === id)
    ?? sections.find(entry => normalize(entry.name) === wanted)
    ?? rt.saveSection({ name: label })
}

// Creates the missing Bots of the roster and returns the recorded map. An entry that
// still names a live Bot is reused as it is, so a second start, a restart, or a switch
// back to the project keeps every identity and every setting the user gave it.
export async function ensureRoster(rt, { owner, project, roster, persist }) {
  const section = await sectionFor(rt, project.name, roster?.sectionId)
  const bots = { ...roster?.bots }
  const created = []
  const replaced = []
  const unsectioned = []
  const chief = rt.botOf(owner)
  for (const entry of ROSTER_ROLES) {
    const known = bots[entry.role]
    const live = known === undefined ? undefined : rt.botOf(known)
    if (live !== undefined) {
      if (roster?.sectionId === undefined && live.sectionId === undefined) unsectioned.push(live.id)
      continue
    }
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
  if (unsectioned.length > 0) await rt.saveSection({ id: section.id, add: unsectioned })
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
