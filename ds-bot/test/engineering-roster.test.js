import assert from 'node:assert/strict'
import test from 'node:test'
import { ensureRoster, ROSTER_ROLES, rosterBot, rosterView } from '../src/host/engineering-roster.js'

// A team small enough to check the roster rules: Bots with ids, a catalog that serves
// one model, and the project sections the roster puts the Bots in.
function team({ served = ['deepseek/deepseek-flash'] } = {}) {
  const state = { bots: {}, sections: [], mainBotIds: ['chief'] }
  let created = 0
  const rt = {
    state,
    botOf: id => state.bots[id],
    findBot: (ref) => {
      if (ref === undefined) return undefined
      if (state.bots[ref] !== undefined) return state.bots[ref]
      const wanted = String(ref).trim().toLowerCase()
      return Object.values(state.bots).find(bot => bot.name.toLowerCase() === wanted)
    },
    chatOf: id => state.bots[id]?.sessionId ?? id,
    isUsable: ref => served.includes(ref),
    async saveSection({ id, name, add = [] }) {
      let section = state.sections.find(entry => entry.id === id)
      if (!section) {
        const label = name.trim().replace(/\s+/g, ' ').slice(0, 32)
        if (state.sections.some(entry => entry.name.toLowerCase() === label.toLowerCase())) throw new Error('Duplicate section')
        section = { id: `sec-${state.sections.length + 1}`, name: label }
        state.sections.push(section)
      }
      for (const botId of add) state.bots[botId].sectionId = section.id
      return section
    },
    async createBot(options) {
      created += 1
      const id = `bot-${created}`
      const section = options.sectionId ?? state.sections.find(entry => entry.name === options.section)?.id
      state.bots[id] = {
        id, name: options.name, role: options.role ?? '', instructions: options.instructions ?? '',
        model: options.model ?? served[0], sessionId: `chat-${id}`, createdAt: created,
        ...(section ? { sectionId: section } : {}),
        ...(options.quiet === true ? { quiet: true } : {}),
        tasks: [],
      }
      return state.bots[id]
    },
    warn() {},
  }
  state.bots.chief = { id: 'chief', name: 'Chief', role: 'Lead', model: 'deepseek/deepseek-flash', sessionId: 'chat-chief', instructions: 'Run the project.' }
  return { rt, state, created: () => created }
}

const project = name => ({ repo: `/tmp/${name}`, name })

test('a project start prepares every roster role as a real Bot in its own section', async () => {
  const { rt, state, created } = team()
  const one = await ensureRoster(rt, { owner: 'chief', project: project('issue-code-lab') })
  assert.equal(created(), ROSTER_ROLES.length)
  assert.deepEqual(Object.keys(one.bots), ROSTER_ROLES.map(entry => entry.role))
  // Every Bot is a team Bot with the role's duty and the project's section.
  for (const entry of ROSTER_ROLES) {
    const bot = state.bots[one.bots[entry.role]]
    assert.equal(bot.role, entry.label)
    assert.equal(bot.instructions, entry.duty)
    assert.equal(bot.sectionId, one.sectionId)
    // Quiet: preparing the roster sends no greeting the user did not ask for.
    assert.equal(bot.quiet, true)
    assert.equal(bot.model, 'deepseek/deepseek-flash')
  }
  assert.equal(state.sections.length, 1)
  assert.equal(state.sections[0].name, 'issue-code-lab')
})

test('a second start reuses every identity and creates nothing', async () => {
  const { rt, created } = team()
  const first = await ensureRoster(rt, { owner: 'chief', project: project('issue-code-lab') })
  const before = created()
  const again = await ensureRoster(rt, { owner: 'chief', project: project('issue-code-lab'), roster: first })
  assert.deepEqual(again.bots, first.bots)
  assert.deepEqual(again.created, [])
  assert.equal(created(), before)
})

test('a long project name prepares and reuses the actual sidebar section', async () => {
  const { rt, state } = team()
  const item = project('packaged-engineering-project-with-a-long-directory-name')
  const one = await ensureRoster(rt, { owner: 'chief', project: item })
  assert.equal(one.sectionId, state.sections[0].id)
  const two = await ensureRoster(rt, { owner: 'chief', project: item, roster: one })
  assert.equal(two.sectionId, one.sectionId)
  assert.deepEqual(two.bots, one.bots)
  assert.equal(state.sections.length, 1)
  for (const id of Object.values(two.bots)) assert.equal(state.bots[id].sectionId, two.sectionId)
})

test('a project roster without a section id recovers its unsectioned Bots in place', async () => {
  const { rt, state } = team()
  const item = project('project-before-section-fix')
  const old = await ensureRoster(rt, { owner: 'chief', project: item })
  const bots = Object.values(old.bots).map(id => state.bots[id])
  for (const bot of bots) delete bot.sectionId
  delete old.sectionId
  const repaired = await ensureRoster(rt, { owner: 'chief', project: item, roster: old })
  assert.equal(repaired.sectionId, state.sections[0].id)
  assert.deepEqual(repaired.bots, old.bots)
  for (const bot of bots) assert.equal(bot.sectionId, repaired.sectionId)
})

test('a deleted role is prepared again and the replacement is reported', async () => {
  const { rt, state } = team()
  const first = await ensureRoster(rt, { owner: 'chief', project: project('issue-code-lab') })
  const gone = first.bots.standards
  delete state.bots[gone]
  const again = await ensureRoster(rt, { owner: 'chief', project: project('issue-code-lab'), roster: first })
  assert.notEqual(again.bots.standards, gone)
  assert.deepEqual(again.replaced.map(entry => entry.role), ['standards'])
  assert.equal(state.bots[again.bots.standards].role, 'Standards')
  // Every other role keeps the Bot it had.
  for (const entry of ROSTER_ROLES) {
    if (entry.role === 'standards') continue
    assert.equal(again.bots[entry.role], first.bots[entry.role])
  }
})

test('a second project gets its own Bots while the first keeps its identities', async () => {
  const { rt, state } = team()
  const lab = await ensureRoster(rt, { owner: 'chief', project: project('issue-code-lab') })
  const shop = await ensureRoster(rt, { owner: 'chief', project: project('storefront') })
  assert.notEqual(shop.bots.implementer, lab.bots.implementer)
  assert.notEqual(shop.sectionId, lab.sectionId)
  // A name already taken gets its next free number, so both Bots stay addressable.
  assert.equal(state.bots[shop.bots.implementer].name, 'Implementer 2')
  // Switching back reuses the first project's Bots untouched.
  const back = await ensureRoster(rt, { owner: 'chief', project: project('issue-code-lab'), roster: lab })
  assert.deepEqual(back.bots, lab.bots)
})

test('the roster view names the real Bot behind each role and the problem it has', async () => {
  const { rt, state } = team()
  let stored
  const roster = await ensureRoster(rt, { owner: 'chief', project: project('issue-code-lab'), persist: async next => { stored = next } })
  assert.deepEqual(stored, { sectionId: roster.sectionId, sectionName: 'issue-code-lab', bots: roster.bots, preparedAt: stored.preparedAt })
  const view = rosterView(rt, { owner: 'chief', project: project('issue-code-lab'), roster })
  assert.equal(view.items.length, ROSTER_ROLES.length + 1)
  assert.deepEqual(view.items.map(item => item.role), ['chief', ...ROSTER_ROLES.map(entry => entry.role)])
  assert.equal(view.items[0].name, 'Chief')
  assert.equal(view.items[1].name, state.bots[roster.bots.implementer].name)
  assert.equal(view.section.name, 'issue-code-lab')
  assert.equal(view.items.every(item => item.problem === undefined), true)
  // A model that is no longer served is named with the role it affects.
  state.bots[roster.bots.spec].model = 'deepseek/retired'
  const after = rosterView(rt, { owner: 'chief', project: project('issue-code-lab'), roster })
  assert.equal(after.items.find(item => item.role === 'spec').problem, 'deepseek/retired is not served right now.')
  assert.equal(rosterBot(rt, { owner: 'chief', roster, role: 'chief' }).id, 'chief')
  assert.equal(rosterBot(rt, { owner: 'chief', roster, role: 'verifier' }).id, roster.bots.verifier)
  assert.equal(rosterBot(rt, { owner: 'chief', roster, role: 'nobody' }), undefined)
})
