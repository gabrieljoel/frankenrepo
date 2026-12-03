// The control room app. Plain browser JavaScript with no dependencies and no network access in the static file.
// It reads three things the build embeds in the page:
//   #franken-state   the derived state (lib/state.mjs), the only data the page shows
//   #franken-config  { mode: 'static' | 'live', token, rules } ; live means served by ./franken ui, with saving;
//                    rules are compiler choices from lib/workflows.mjs (lib/dashboard.mjs, PAGE_RULES)
//   #franken-module-* the shared pure modules (lib/workflow-edit.mjs, lib/agent-edit.mjs) and the page's own
//                    pure helpers (ui/view-helpers.mjs), verbatim
// The page never signs anything. Where a signature is needed it shows the command for a human to run.
;(function controlRoom() {
  'use strict'

  // ---------------------------------------------------------------------------------------------------------
  // Boot: data, config and the shared modules

  const readJson = (id) => JSON.parse(document.getElementById(id).textContent)
  let STATE = readJson('franken-state')
  const CONFIG = readJson('franken-config')
  const LIVE = CONFIG.mode === 'live'

  // The modules are embedded byte for byte as the engine uses them. They have no imports, so dropping the
  // `export` keyword and returning the exported names gives the same functions the engine validates with.
  function loadModule(id) {
    const source = document.getElementById(id).textContent
    const names = [...source.matchAll(/^export\s+(?:const|let|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((match) => match[1])
    const body = source.replace(/^export\s+(?=(?:const|let|function|class)\b)/gm, '')
    return new Function(`'use strict'\n${body}\nreturn { ${names.join(', ')} }`)()
  }
  const WF = loadModule('franken-module-workflow-edit')
  const AG = loadModule('franken-module-agent-edit')
  const { MS, fmtDuration, axisLabelIndexes, dropClearedFields, humanMeaningPatch } = loadModule('franken-module-view-helpers')
  const RULES = CONFIG.rules || {}

  // ---------------------------------------------------------------------------------------------------------
  // Constants

  const WORKFLOW_SCHEMA = 'frankenrepo.workflow.v1'
  const GATE_FALLBACK = [
    ['record', 'Change record'], ['requirements', 'Requirements'], ['requirements_approval', 'Requirements approval'],
    ['risk', 'Risk assessment'], ['plan', 'Plan'], ['implementation', 'Implementation'],
    ['evidence', 'Verification evidence'], ['review', 'Independent review'], ['approval', 'Human approval'],
  ]
  const HUMAN_GATES = ['requirements_approval', 'approval'] // drawn as circles: a person signs here
  // Departments keep the same color everywhere: the fixed ids take the first five validated series slots.
  const FIXED_DEPARTMENTS = ['executive', 'engineering', 'quality', 'marketing', 'crm']
  const SERIES_SLOTS = 8
  const RECENT_WEEKS = 4 // the window lib/metrics.mjs uses for the stage critique; shown here so the two agree
  const PERCENT = 100
  const THOUSAND = 1000
  const MILLION = 1000000
  const COPY_FEEDBACK_MS = 1600
  const TOAST_MS = 7000
  const RESIZE_DEBOUNCE_MS = 120
  const CHART = { height: 260, top: 12, right: 16, bottom: 28, left: 56, ticks: 4, minWidth: 320 }
  const RAIL = { mark: 10, gap: 5 }
  const THEME_KEY = 'franken-theme'

  const VIEWS = [
    { id: 'inbox', label: 'Inbox', question: 'What needs me now?' },
    { id: 'changes', label: 'Changes', question: 'Where is every change?' },
    { id: 'trace', label: 'Trace', question: 'Does every requirement go back to something a person said, and forward to evidence?' },
    { id: 'audit', label: 'Audit', question: 'Who signed what, how long did it wait, and which agents get rejected?' },
    { id: 'allocation', label: 'Allocation', question: 'Where is the effort going, and is that where this stage needs it?' },
    { id: 'org', label: 'Org', question: 'Who does the work, who do they report to, and how well do they do it?' },
    { id: 'workflows', label: 'Workflows', question: 'Which steps does each workflow run, and in what order?' },
    { id: 'taxonomy', label: 'Taxonomy', question: 'What does this tier demand, and what enforces it?' },
    { id: 'human', label: 'Human record', question: 'What did people actually say, and have they signed for it?' },
  ]

  // ---------------------------------------------------------------------------------------------------------
  // Small helpers: DOM building (text only, never HTML from data), formatting

  // The SVG namespace, read from the parser instead of written out, so the page holds no URL of any kind and
  // a test can prove it with a plain search.
  const SVG_NS = (() => {
    const probe = document.createElement('div')
    probe.innerHTML = '<svg></svg>'
    return probe.firstChild.namespaceURI
  })()
  function build(ns, tag, attrs, children) {
    const el = ns ? document.createElementNS(ns, tag) : document.createElement(tag)
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue
      if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value)
      else if (key === 'class') el.setAttribute('class', value)
      else if (key === 'text') el.textContent = value
      else if (key === 'value' && !ns) el.value = value
      else if (key === 'checked' || key === 'selected' || key === 'disabled') el[key] = Boolean(value)
      else el.setAttribute(key, value === true ? '' : String(value))
    }
    for (const child of [].concat(children).flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue
      el.append(child instanceof Node ? child : document.createTextNode(String(child)))
    }
    return el
  }
  const h = (tag, attrs, ...children) => build(null, tag, attrs, children)
  // Replace an element's children, skipping empty values. Element.append would print null as "null".
  function fill(el, ...children) {
    el.replaceChildren()
    for (const child of children.flat(Infinity)) if (child !== null && child !== undefined && child !== false) el.append(child instanceof Node ? child : String(child))
    return el
  }
  const s = (tag, attrs, ...children) => build(SVG_NS, tag, attrs, children)

  const byId = (list) => new Map((list || []).map((item) => [item.id, item]))
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many || `${one}s`}`
  const fmtDate = (iso) => (iso ? String(iso).slice(0, 16).replace('T', ' ') : '')
  const fmtDay = (iso) => (iso ? String(iso).slice(0, 10) : '')
  const short = (hash) => (hash ? String(hash).slice(0, 12) : '')
  function fmtUnit(value, unit) {
    const n = Number(value) || 0
    if (unit !== 'tokens') return String(Math.round(n))
    if (n >= MILLION) return `${(n / MILLION).toFixed(1)}M`
    if (n >= THOUSAND) return `${Math.round(n / THOUSAND)}k`
    return String(Math.round(n))
  }
  const none = (text = 'none') => h('span', { class: 'muted' }, text)
  const clone = (value) => JSON.parse(JSON.stringify(value))
  const storage = {
    get(key) {
      try {
        return window.localStorage.getItem(key)
      } catch {
        return null
      }
    },
    set(key, value) {
      try {
        if (value === null) window.localStorage.removeItem(key)
        else window.localStorage.setItem(key, value)
      } catch {
        /* storage is a convenience; the page works without it */
      }
    },
  }

  // ---------------------------------------------------------------------------------------------------------
  // Indexes over the state, rebuilt whenever the state is replaced

  let IX = {}
  function indexState() {
    const statements = new Map()
    for (const record of STATE.human?.records || []) for (const statement of record.statements || []) statements.set(statement.id, { ...statement, record: record.id })
    const agents = STATE.org?.agents || []
    const departments = STATE.org?.departments || []
    const deptOrder = [...FIXED_DEPARTMENTS.filter((id) => departments.some((d) => d.id === id) || (STATE.allocation?.department_order || []).includes(id)), ...departments.map((d) => d.id).filter((id) => !FIXED_DEPARTMENTS.includes(id))]
    const citedBy = new Map()
    for (const row of STATE.trace?.rows || []) for (const source of row.sources || []) citedBy.set(source.id, [...(citedBy.get(source.id) || []), row])
    const gateOrder = STATE.changes?.[0]?.gates?.map((gate) => [gate.key, gate.label]) || GATE_FALLBACK
    IX = {
      changes: byId(STATE.changes),
      statements,
      agents: byId(agents),
      agentIds: agents.map((agent) => agent.id),
      departments: byId(departments),
      departmentIds: departments.map((d) => d.id),
      deptOrder,
      citedBy,
      gateOrder,
      cards: byId(STATE.scorecards?.agents),
    }
  }

  function deptColor(id) {
    const index = IX.deptOrder.indexOf(id)
    return index >= 0 && index < SERIES_SLOTS ? `var(--s${index + 1})` : 'var(--s-other)'
  }
  const deptName = (id) => IX.departments.get(id)?.name || (id === 'unassigned' ? 'Unassigned' : id)
  const agentDept = (id) => IX.agents.get(id)?.department || 'unassigned'

  // ---------------------------------------------------------------------------------------------------------
  // Shared pieces: commands with a copy button, status pills, the gate rail

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      const area = h('textarea', { 'aria-hidden': 'true', style: 'position:fixed;left:-9999px;top:0' })
      area.value = text
      document.body.append(area)
      area.select()
      let ok = false
      try {
        ok = document.execCommand('copy')
      } catch {
        ok = false
      }
      area.remove()
      return ok
    }
  }

  function command(text, label) {
    const button = h('button', { type: 'button', 'aria-label': `Copy the command${label ? ` to ${label}` : ''}` }, 'Copy')
    button.addEventListener('click', async () => {
      const ok = await copyText(text)
      button.textContent = ok ? 'Copied' : 'Select it'
      button.classList.toggle('done', ok)
      setTimeout(() => {
        button.textContent = 'Copy'
        button.classList.remove('done')
      }, COPY_FEEDBACK_MS)
    })
    return h('div', { class: 'cmd' }, h('code', { tabindex: '0' }, text), button)
  }

  const STATUS_CLASS = { released: 'good', approved: 'good', done: 'good', pass: 'good', approve: 'good', 'human-verified': 'good', rejected: 'bad', reject: 'bad', fail: 'bad', 'in-review': 'accent', stale: 'warn', 'web-checked': 'accent', unverified: 'warn', simulated: 'warn', comment: 'plain', cancelled: 'plain', none: 'plain', plain: 'plain' }
  const STATUS_WORD = { 'in-review': 'in review', 'in-progress': 'in progress', approve: 'approved', reject: 'rejected', pass: 'passed', fail: 'failed', none: 'no evidence', na: 'not required' }
  const pill = (status, word) => h('span', { class: `pill ${STATUS_CLASS[status] || ''}` }, word || STATUS_WORD[status] || status)

  function gateRail(change) {
    const gates = change.gates || []
    const width = gates.length * (RAIL.mark + RAIL.gap) - RAIL.gap
    const size = RAIL.mark
    const done = gates.filter((gate) => gate.status === 'done').length
    const required = gates.filter((gate) => gate.required).length
    const blocking = gates.filter((gate) => gate.status === 'rejected' || gate.status === 'stale').map((gate) => `${gate.label} ${gate.status}`)
    const summary = `${done} of ${required} required gates done${blocking.length ? `; ${blocking.join(', ')}` : ''}`
    const svg = s('svg', { class: 'gate-rail', width, height: size + 2, viewBox: `0 -1 ${width} ${size + 2}`, role: 'img', 'aria-label': summary })
    svg.append(s('line', { class: 'link', x1: 0, x2: width, y1: size / 2, y2: size / 2 }))
    gates.forEach((gate, index) => {
      const x = index * (size + RAIL.gap)
      const next = !change.closed && gate.key === change.phase && gate.status !== 'done'
      const cls = `g-${gate.status}${next ? ' g-next' : ''}`
      const title = s('title', {}, `${gate.label}: ${STATUS_WORD[gate.status] || gate.status}${gate.detail ? `. ${gate.detail}` : ''}${next ? ' (next)' : ''}`)
      const mark = HUMAN_GATES.includes(gate.key)
        ? s('circle', { class: cls, cx: x + size / 2, cy: size / 2, r: size / 2 - 0.5 }, title)
        : s('rect', { class: cls, x: x + 0.5, y: 0.5, width: size - 1, height: size - 1, rx: 1.5 }, title)
      svg.append(mark)
      const c = x + size / 2
      const m = size / 2
      if (gate.status === 'done') svg.append(s('path', { class: 'glyph', d: `M${c - 2.6} ${m} l1.8 1.9 l3.4 -3.6` }))
      if (gate.status === 'rejected') svg.append(s('path', { class: 'glyph', d: `M${c - 2.2} ${m - 2.2} l4.4 4.4 M${c + 2.2} ${m - 2.2} l-4.4 4.4` }))
      if (gate.status === 'stale') svg.append(s('path', { class: 'glyph dark', d: `M${c} ${m - 2.8} v3.2 M${c} ${m + 2.2} v0.4` }))
    })
    return svg
  }

  function railLegend() {
    const item = (cls, text, shape = 'rect') => {
      const svg = s('svg', { class: 'gate-rail', width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true' })
      svg.append(shape === 'circle' ? s('circle', { class: cls, cx: 6, cy: 6, r: 5 }) : s('rect', { class: cls, x: 1, y: 1, width: 10, height: 10, rx: 1.5 }))
      return h('span', {}, svg, text)
    }
    return h('div', { class: 'legend', 'aria-label': 'Gate legend' }, item('g-done', 'done'), item('g-open', 'open'), item('g-stale', 'out of date'), item('g-rejected', 'rejected'), item('g-na', 'not required'), item('g-open', 'a human signs', 'circle'), item('g-open g-next', 'next'))
  }

  const changeLink = (id) => (IX.changes.has(id) ? h('a', { href: `#/changes/${id}`, class: 'id' }, id) : h('span', { class: 'id' }, id))
  function recordLink(id) {
    if (!id) return null
    if (id.startsWith('CR-')) return changeLink(id)
    if (id.startsWith('HR-')) return h('a', { href: `#/human/${id}`, class: 'id' }, id)
    return h('span', { class: 'id' }, id)
  }
  function statementRef(id) {
    const statement = IX.statements.get(id)
    const attested = statement?.attested
    return h('span', { class: 'id', title: statement ? `${statement.speaker}: "${statement.text}"` : 'Not in the human record' }, attested ? '✓ ' : '○ ', id, statement ? null : ' (missing)')
  }

  function viewHead(view, tools) {
    return h('div', { class: 'view-head' }, h('div', {}, h('h2', { id: 'view-title', tabindex: '-1' }, view.label), h('p', {}, view.question)), tools ? h('div', { class: 'tools' }, tools) : null)
  }

  function toast(message) {
    const el = document.getElementById('toast')
    el.textContent = message
    el.hidden = false
    clearTimeout(toast.timer)
    toast.timer = setTimeout(() => {
      el.hidden = true
    }, TOAST_MS)
  }

  function download(name, value) {
    const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = h('a', { href: url, download: name })
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), COPY_FEEDBACK_MS)
  }

  // A server that is gone (Ctrl-C, a crash) makes fetch reject. The caller gets an ordinary refusal with the
  // next step, so the page shows a message and Save stays usable.
  const SERVER_DOWN = 'The control room server is not running. Start ./franken ui and save again.'
  async function api(method, path, body) {
    let response
    try {
      response = await fetch(path, { method, headers: { 'x-franken-token': CONFIG.token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' })
    } catch {
      return { ok: false, status: 0, data: { ok: false, message: SERVER_DOWN } }
    }
    let data = null
    try {
      data = await response.json()
    } catch {
      data = { ok: false, message: `The server answered ${response.status} with something that is not JSON.` }
    }
    return { ok: response.ok && data?.ok !== false, status: response.status, data }
  }

  // ---------------------------------------------------------------------------------------------------------
  // Chrome: integrity line, banner, navigation, theme

  function renderIntegrity() {
    const bar = document.getElementById('integrity')
    bar.replaceChildren()
    const integrity = STATE.integrity || { ok: true, streams: [], errors: [], warnings: [] }
    const events = (integrity.streams || []).reduce((total, stream) => total + (stream.events || 0), 0)
    const ok = integrity.ok && !(integrity.errors || []).length
    const glyph = s('svg', { width: 14, height: 14, viewBox: '0 0 14 14', 'aria-hidden': 'true' })
    glyph.append(s('circle', { cx: 7, cy: 7, r: 6, fill: ok ? 'var(--good)' : 'var(--bad)' }))
    glyph.append(s('path', { d: ok ? 'M4.2 7.2 l1.9 1.9 l3.7 -3.9' : 'M4.6 4.6 l4.8 4.8 M9.4 4.6 l-4.8 4.8', stroke: '#fff', 'stroke-width': 1.7, fill: 'none', 'stroke-linecap': 'round' }))
    const seal = h('span', { class: `seal${ok ? '' : ' broken'}` }, glyph, ok ? 'Every chain verifies' : `${plural((integrity.errors || []).length, 'integrity error')}`)
    const problems = [...(integrity.errors || []), ...(integrity.warnings || [])]
    const sealBox = problems.length
      ? h('details', {}, h('summary', {}, seal), h('ul', { class: 'problems' }, problems.map((problem) => h('li', {}, h('b', {}, problem.level === 'error' ? 'Error ' : 'Warning '), problem.message))))
      : seal
    const theme = h('button', { type: 'button', onclick: cycleTheme, 'aria-label': 'Change the color theme' }, themeLabel())
    fill(
      bar,
      sealBox,
      h('span', { class: 'wide-only' }, `${plural((integrity.streams || []).length, 'record')}, ${plural(events, 'event')}, every hash chain checked. Lines cut from the end of a record show only in check --base`),
      problems.length && ok ? h('span', {}, plural(problems.length, 'warning')) : null,
      h('span', { class: 'spacer' }),
      h('span', {}, LIVE ? `Live from this repo, read ${fmtDate(STATE.generated_at)} UTC` : `Snapshot of ${fmtDate(STATE.generated_at)} UTC`),
      LIVE ? h('button', { type: 'button', onclick: reloadState }, 'Reload') : null,
      h('span', { class: 'muted wide-only' }, `${STATE.engine?.name || 'frankenrepo'} ${STATE.engine?.version || ''}`),
      theme,
    )
    const banner = document.getElementById('banner')
    banner.replaceChildren()
    banner.hidden = !STATE.project?.demo
    if (STATE.project?.demo) banner.append('Simulated data. ', h('span', {}, 'The people, signatures and dates in this project are made up to show how the control room reads. Nothing here was signed by anyone.'))
  }

  function navCounts() {
    const changes = STATE.changes || []
    return {
      inbox: (STATE.inbox || []).filter((item) => item.priority !== 'info').length,
      changes: changes.filter((change) => !change.closed).length,
      trace: STATE.trace?.totals?.unaddressed || 0,
      workflows: (STATE.workflows || []).length,
      org: (STATE.org?.agents || []).length,
      human: (STATE.human?.records || []).length,
    }
  }

  function renderNav(active) {
    const nav = document.getElementById('nav')
    const project = STATE.project || {}
    const counts = navCounts()
    const loud = { inbox: true, trace: true }
    nav.replaceChildren(
      h(
        'div',
        { class: 'project' },
        h('div', { class: 'tier-badge', title: `${project.tier_name || ''}: ${project.tier_summary || ''}` }, h('b', {}, project.tier || '?'), h('span', { class: 'small' }, project.tier_name || '')),
        h('div', {}, h('h1', {}, project.title || project.name || 'Project'), h('p', { class: 'type' }, `${project.type_label || project.type || ''}${project.stage ? `, ${project.stage} stage` : ''}`)),
      ),
      h(
        'ul',
        {},
        VIEWS.map((view) => {
          const count = counts[view.id]
          return h('li', {}, h('a', { href: `#/${view.id}`, 'aria-current': view.id === active ? 'page' : null }, h('span', {}, view.label), count ? h('span', { class: `count${loud[view.id] ? '' : ' quiet'}` }, count) : null))
        }),
      ),
    )
  }

  const THEMES = [null, 'light', 'dark']
  const themeLabel = () => ({ light: 'Theme: light', dark: 'Theme: dark' })[document.documentElement.dataset.theme] || 'Theme: auto'
  function applyTheme(theme) {
    if (theme) document.documentElement.dataset.theme = theme
    else delete document.documentElement.dataset.theme
  }
  function cycleTheme(event) {
    const current = document.documentElement.dataset.theme || null
    const next = THEMES[(THEMES.indexOf(current) + 1) % THEMES.length]
    applyTheme(next)
    storage.set(THEME_KEY, next)
    event.currentTarget.textContent = themeLabel()
    if (route().view === 'allocation') render()
  }

  // ---------------------------------------------------------------------------------------------------------
  // Inbox

  function inboxCard(item) {
    const change = item.record && IX.changes.get(item.record)
    const cls = item.priority === 'alert' ? 'alert' : item.for === 'human' ? 'human' : 'agent'
    const forWord = { human: 'For you', agent: 'For an agent', anyone: 'For anyone' }[item.for] || item.for
    return h(
      'article',
      { class: `card ${cls}` },
      h('div', { class: 'meta' }, h('span', { class: 'tag' }, forWord), h('span', {}, item.kind.replace(/-/g, ' ')), item.record ? recordLink(item.record) : null),
      h('h4', {}, item.title),
      item.detail ? h('p', {}, item.detail) : null,
      change ? gateRail(change) : null,
      item.command ? command(item.command, item.title) : null,
    )
  }

  function viewInbox(view) {
    const items = STATE.inbox || []
    const groups = [
      { title: 'Needs you', test: (item) => item.priority !== 'info' && item.for === 'human', note: 'Only a person at a terminal can do these. Copy the command and run it yourself.' },
      { title: 'Waiting on an agent', test: (item) => item.priority !== 'info' && item.for === 'agent' },
      { title: 'Anyone can do it', test: (item) => item.priority !== 'info' && item.for !== 'human' && item.for !== 'agent' },
      { title: 'Worth knowing', test: (item) => item.priority === 'info' },
    ]
    const changes = STATE.changes || []
    const forHuman = items.filter(groups[0].test).length
    const headline = h(
      'ul',
      { class: 'headline' },
      h('li', {}, h('b', {}, forHuman), h('span', {}, 'waiting for you')),
      h('li', {}, h('b', {}, changes.filter((change) => change.awaiting === 'agent').length), h('span', {}, 'changes with an agent')),
      h('li', {}, h('b', {}, changes.filter((change) => !change.closed).length), h('span', {}, 'changes open')),
      h('li', {}, h('b', {}, `${STATE.human?.totals?.attested || 0}/${STATE.human?.totals?.statements || 0}`), h('span', {}, 'statements attested')),
    )
    const body = groups
      .map((group) => ({ ...group, list: items.filter(group.test) }))
      .filter((group) => group.list.length)
      .map((group) => h('section', { class: 'inbox-group' }, h('h3', {}, group.title), group.note ? h('p', { class: 'lede' }, group.note) : null, h('div', { class: 'cards' }, group.list.map(inboxCard))))
    return [viewHead(view), headline, body.length ? body : h('p', { class: 'empty' }, 'Nothing needs you right now. Every open change is with an agent or done.')]
  }

  // ---------------------------------------------------------------------------------------------------------
  // Changes: the register and one change in full

  let changeFilter = 'all'
  const CHANGE_FILTERS = [
    ['all', 'All', () => true],
    ['human', 'Waiting on a human', (change) => change.awaiting === 'human'],
    ['open', 'Open', (change) => !change.closed],
    ['rejected', 'Rejected', (change) => change.status === 'rejected'],
    ['closed', 'Closed', (change) => Boolean(change.closed)],
  ]

  function viewChanges(view) {
    const changes = STATE.changes || []
    if (!changes.length) return [viewHead(view), h('p', { class: 'empty' }, 'No change records yet. Raise one with ./franken open --title "<what>" --reason "<why>".')]
    const chips = h(
      'div',
      { class: 'chips', role: 'group', 'aria-label': 'Filter changes' },
      CHANGE_FILTERS.map(([id, label, test]) =>
        h('button', { type: 'button', class: 'chip', 'aria-pressed': String(changeFilter === id), onclick: () => { changeFilter = id; render() } }, `${label} ${changes.filter(test).length}`),
      ),
    )
    const test = CHANGE_FILTERS.find(([id]) => id === changeFilter)?.[2] || (() => true)
    const rows = changes.filter(test).slice().reverse()
    const table = h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Change'), h('th', {}, 'Status'), h('th', {}, 'Gates'), h('th', {}, 'With'), h('th', { class: 'num' }, 'Days open'), h('th', {}, 'Updated'))),
        h(
          'tbody',
          {},
          rows.map((change) =>
            h(
              'tr',
              { class: 'clickable', onclick: (event) => { if (event.target.tagName !== 'A') location.hash = `#/changes/${change.id}` } },
              h('td', {}, changeLink(change.id), ' ', h('span', { class: 'tag' }, change.kind), h('span', { class: 'sub' }, change.title)),
              h('td', {}, pill(change.status)),
              h('td', {}, gateRail(change), h('span', { class: 'sub' }, change.closed ? '' : (IX.gateOrder.find(([key]) => key === change.phase) || [null, change.phase])[1])),
              h('td', {}, change.awaiting === 'human' ? h('span', { class: 'pill accent' }, 'a human') : change.awaiting === 'agent' ? 'an agent' : none('')),
              h('td', { class: 'num' }, change.days_open),
              h('td', { class: 'small' }, fmtDay(change.updated_at)),
            ),
          ),
        ),
      ),
    )
    return [viewHead(view, railLegend()), chips, h('div', { style: 'height:10px' }), rows.length ? table : h('p', { class: 'empty' }, 'No change matches this filter.')]
  }

  function section(title, ...content) {
    return h('section', { class: 'section' }, h('h3', {}, title), ...content)
  }

  function viewChange(id) {
    const change = IX.changes.get(id)
    if (!change) return [h('p', { class: 'crumbs' }, h('a', { href: '#/changes' }, 'Changes')), h('p', { class: 'empty' }, `${id} is not in this state.`)]
    const head = h(
      'div',
      { class: 'detail-head' },
      h('div', { class: 'chips' }, h('span', { class: 'id' }, change.id), pill(change.status), h('span', { class: 'tag' }, change.kind), h('span', { class: 'tag' }, `tier ${change.tier}`)),
      h('h2', { id: 'view-title', tabindex: '-1' }, change.title),
      h('p', { class: 'lede' }, change.reason),
    )
    const kv = h(
      'dl',
      { class: 'kv' },
      h('dt', {}, 'Opened'), h('dd', {}, `${fmtDate(change.opened_at)} by ${change.opened_by}${change.requested_by && change.requested_by !== change.opened_by ? `, requested by ${change.requested_by}` : ''}`),
      h('dt', {}, 'Scope'), h('dd', {}, (change.scope || []).length ? change.scope.map((glob) => h('code', {}, glob, ' ')) : none()),
      h('dt', {}, 'Sources'), h('dd', {}, (change.sources || []).length ? change.sources.map((source) => [statementRef(source), ' ']) : none()),
      change.corrects ? [h('dt', {}, 'Corrects'), h('dd', {}, changeLink(change.corrects))] : null,
      h('dt', {}, 'Authors'), h('dd', {}, (change.authors || []).join(', ') || none()),
      h('dt', {}, 'Bound to'), h('dd', {}, change.currency === 'manifest' && change.manifest ? `${plural(change.manifest.files, 'file')} in scope, manifest ${short(change.manifest.sha256)}` : 'the record sequence (this tier does not hash the files)'),
      h('dt', {}, 'Record'), h('dd', {}, `${plural(change.events, 'event')}, head ${short(change.head)}`),
    )
    let next = null
    if (!change.closed && change.awaiting === 'human') next = h('div', { class: 'notice' }, h('p', { style: 'margin:0 0 8px' }, h('b', {}, 'Waiting for a human signature. '), 'The page cannot sign. Read the record below, then run this at your terminal:'), command(change.next_step || `./franken sign ${change.id}`, 'sign'), change.next_note ? h('p', { class: 'next-note', style: 'margin:8px 0 0' }, change.next_note) : null)
    else if (!change.closed && change.next_step) next = h('div', {}, h('p', { class: 'small muted', style: 'margin:0 0 6px' }, 'Next step, for whoever holds it:'), command(change.next_step, 'move this change on'), change.next_note ? h('p', { class: 'small muted', style: 'margin:6px 0 0' }, change.next_note) : null)

    const gates = h(
      'ul',
      { class: 'gate-list' },
      (change.gates || []).map((gate) => {
        const isNext = !change.closed && gate.key === change.phase && gate.status !== 'done'
        return h('li', { class: `${gate.status}${isNext ? ' next' : ''}` }, h('b', {}, gate.label, HUMAN_GATES.includes(gate.key) ? ' (human)' : ''), pill(gate.status === 'open' ? 'none' : gate.status, STATUS_WORD[gate.status] || gate.status), h('div', { class: 'detail' }, gate.detail), (gate.missing || []).length ? h('ul', {}, gate.missing.map((line) => h('li', {}, line))) : null)
      }),
    )

    const requirements = (change.requirements || []).length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Requirement'), h('th', {}, 'Sources'), h('th', {}, 'Clauses'), h('th', {}, 'Evidence'))),
            h(
              'tbody',
              {},
              change.requirements.map((req) =>
                h(
                  'tr',
                  { style: req.retired ? 'opacity:.6' : null },
                  h('td', {}, h('span', { class: 'id' }, req.id), req.priority ? [' ', h('span', { class: 'tag' }, req.priority)] : null, req.retired ? [' ', pill('cancelled', 'retired')] : null, h('div', {}, req.text), h('span', { class: 'sub' }, `Accepted when: ${req.acceptance}`), req.retired_reason ? h('span', { class: 'sub' }, `Retired: ${req.retired_reason}`) : null),
                  h('td', {}, (req.sources || []).length ? req.sources.map((source) => h('div', {}, statementRef(source))) : none(), (req.unattested_sources || []).length ? h('span', { class: 'sub' }, `${req.unattested_sources.length} not attested`) : null),
                  h('td', {}, (req.refs || []).length ? req.refs.map((ref) => h('div', { class: 'id' }, ref, req.unknown_refs?.includes(ref) ? ' (unknown)' : '')) : none()),
                  h('td', {}, pill(req.evidence?.status || 'none'), req.evidence?.id ? h('span', { class: 'sub' }, req.evidence.id) : null),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'empty' }, 'No requirements yet.')

    const risk = change.risk
      ? [
          h('p', { class: 'small muted' }, `Method ${change.risk.method}, overall ${change.risk.overall}, by ${change.risk.by} on ${fmtDate(change.risk.at)}.${change.risk.rationale ? ` ${change.risk.rationale}` : ''}`),
          h(
            'div',
            { class: 'table-wrap' },
            h(
              'table',
              {},
              h('thead', {}, h('tr', {}, h('th', {}, 'Risk'), h('th', { class: 'num', title: 'Severity, probability, detectability (1 to 5)' }, 'S P D'), h('th', { class: 'num', title: 'Risk priority number: S times P times D' }, 'RPN'), h('th', {}, 'Mitigation'), h('th', {}, 'Residual'))),
              h(
                'tbody',
                {},
                (change.risk.items || []).map((item) => {
                  const rpn = [item.severity, item.probability, item.detectability].every(Number.isFinite) ? item.severity * item.probability * item.detectability : null
                  return h('tr', {}, h('td', {}, h('span', { class: 'id' }, item.id || ''), ' ', item.hazard, item.cause ? h('span', { class: 'sub' }, `Cause: ${item.cause}`) : null, item.effect ? h('span', { class: 'sub' }, `Effect: ${item.effect}`) : null), h('td', { class: 'num' }, [item.severity, item.probability, item.detectability].filter((v) => v !== undefined).join(' ')), h('td', { class: 'num' }, rpn ?? ''), h('td', {}, item.mitigation || none()), h('td', {}, item.residual || none()))
                }),
              ),
            ),
          ),
        ]
      : h('p', { class: 'empty' }, 'No risk assessment recorded.')

    const plan = change.plan
      ? h('div', { class: 'panel panel-pad' }, h('p', { style: 'margin-top:0' }, change.plan.summary), h('ol', {}, (change.plan.steps || []).map((step) => h('li', {}, step))), h('dl', { class: 'kv' }, h('dt', {}, 'Rollback'), h('dd', {}, change.plan.rollback || none()), h('dt', {}, 'Test strategy'), h('dd', {}, change.plan.test_strategy || none()), h('dt', {}, 'By'), h('dd', {}, `${change.plan.by}, ${fmtDate(change.plan.at)}`)))
      : h('p', { class: 'empty' }, 'No plan recorded.')

    const work = (change.work || []).length
      ? h('ul', { class: 'timeline' }, change.work.map((entry) => h('li', {}, h('div', {}, entry.summary), h('div', { class: 'when' }, `${entry.by}${entry.agent_version ? ` v${entry.agent_version}` : ''}, ${fmtDate(entry.at)}${entry.commit ? `, commit ${short(entry.commit)}` : ''}`), (entry.files || []).length ? h('div', { class: 'small' }, entry.files.map((file) => h('code', {}, file, ' '))) : null)))
      : h('p', { class: 'empty' }, 'No work recorded.')

    const evidence = (change.evidence || []).length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Evidence'), h('th', {}, 'Result'), h('th', {}, 'Covers'), h('th', {}, 'What was run'), h('th', {}, 'By'))),
            h(
              'tbody',
              {},
              change.evidence.map((item) =>
                h(
                  'tr',
                  {},
                  h('td', {}, h('span', { class: 'id' }, item.id), h('div', {}, item.title), h('span', { class: 'sub' }, item.kind === 'run' ? 'executed by the engine' : item.kind)),
                  h('td', {}, pill(item.result), ' ', item.current ? null : pill('stale', 'out of date')),
                  h('td', { class: 'small' }, (item.covers || []).join(', ')),
                  h('td', { class: 'small' }, item.command ? h('code', {}, item.command) : item.text || none(), item.exit_code !== null && item.exit_code !== undefined ? h('span', { class: 'sub' }, `exit code ${item.exit_code}`) : null, item.artifact ? h('span', { class: 'sub' }, item.artifact) : null),
                  h('td', { class: 'small' }, item.by, h('span', { class: 'sub' }, fmtDate(item.at))),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'empty' }, 'No evidence yet.')

    const reviews = (change.reviews || []).length
      ? change.reviews.map((review) =>
          h(
            'div',
            { class: 'panel panel-pad', style: 'margin-bottom:8px' },
            h('div', { class: 'chips' }, h('span', { class: 'id' }, review.id), pill(review.verdict), review.current ? null : pill('stale', 'out of date'), review.inherited_from ? h('span', { class: 'tag' }, `carried from ${review.inherited_from}`) : null, h('span', { class: 'small muted' }, `${review.by}${review.model ? ` (${review.model})` : ''}, ${review.role}${review.lens ? `, lens ${review.lens}` : ''}, ${fmtDate(review.at)}`)),
            h('p', {}, review.reasoning),
            (review.findings || []).map((finding) => h('div', { class: 'finding' }, h('b', {}, `${finding.severity ? `${finding.severity}: ` : ''}${finding.claim}`), finding.proof ? h('span', { class: 'small' }, `Proof: ${finding.proof}`) : null)),
          ),
        )
      : h('p', { class: 'empty' }, 'No reviews yet.')

    const signatures = (change.signatures || []).length
      ? change.signatures.map((signature) =>
          h('div', { class: 'panel panel-pad', style: 'margin-bottom:8px' }, h('div', { class: 'chips' }, h('span', { class: 'id' }, signature.id), pill(signature.meaning === 'rejection' ? 'rejected' : 'done', signature.meaning), pill(signature.method === 'simulated' ? 'simulated' : 'plain', signature.method), h('span', { class: 'small muted' }, `${signature.name} as ${signature.role}, ${fmtDate(signature.at)}`)), h('blockquote', { style: 'margin-top:8px' }, signature.statement), signature.reason ? h('p', { class: 'small' }, `Reason: ${signature.reason}`) : null),
        )
      : h('p', { class: 'empty' }, 'No signatures yet.')

    const deviations = (change.deviations || []).length
      ? change.deviations.map((deviation) => h('div', { class: 'finding' }, h('b', {}, `${deviation.id} (${deviation.severity}): ${deviation.summary}`), h('div', { class: 'small' }, `Root cause: ${deviation.root_cause}`), h('div', { class: 'small' }, 'Detected by ', deviation.detected_by || 'unknown', deviation.attributed_to ? `, attributed to ${deviation.attributed_to}` : '', deviation.corrective ? [', corrected by ', changeLink(deviation.corrective)] : ', no corrective change yet')))
      : null

    const timeline = h(
      'ul',
      { class: 'timeline' },
      (change.timeline || []).map((event) => h('li', { class: event.by?.startsWith('human:') ? 'human' : /reject|deviation/.test(event.summary) && event.type !== 'cr.opened' ? 'bad' : '' }, h('div', {}, event.summary), h('div', { class: 'when' }, `#${event.seq} ${fmtDate(event.at)}, ${event.by}${event.model ? ` (${event.model})` : ''}`))),
    )

    return [
      h('p', { class: 'crumbs' }, h('a', { href: '#/changes' }, 'Changes'), ` / ${change.id}`),
      head,
      h('div', { class: 'grid-2' }, kv, h('div', { style: 'display:grid;grid-template-columns:minmax(0,1fr);gap:10px;align-content:start' }, next, change.closed ? h('div', { class: 'notice' }, `Closed ${fmtDate(change.closed.at)} as ${change.closed.outcome} by ${change.closed.by}.${change.closed.note ? ` ${change.closed.note}` : ''}`) : null)),
      section('Gates', railLegend(), gates),
      section('Requirements', requirements),
      section('Risk', risk),
      section('Plan', plan),
      section('Work', work),
      section('Evidence', evidence),
      section('Reviews', reviews),
      section('Signatures', signatures),
      deviations ? section('Deviations', deviations) : null,
      section('Timeline', timeline),
    ]
  }

  // ---------------------------------------------------------------------------------------------------------
  // Trace: statement to requirement to evidence

  let traceOpenOnly = false
  function viewTrace(view) {
    const trace = STATE.trace || { rows: [], unaddressed: [], totals: {} }
    const totals = trace.totals || {}
    const rows = traceOpenOnly ? trace.rows.filter((row) => !row.complete) : trace.rows
    const complete = totals.complete || 0
    const requirements = totals.requirements || 0
    const meter = h('div', { class: 'meter', role: 'img', 'aria-label': `${complete} of ${requirements} requirements complete` }, h('i', { style: `width:${requirements ? (complete / requirements) * PERCENT : 0}%;background:var(--good)` }))
    const toggle = h('button', { type: 'button', class: 'chip', 'aria-pressed': String(traceOpenOnly), onclick: () => { traceOpenOnly = !traceOpenOnly; render() } }, 'Only incomplete')
    const unaddressed = (trace.unaddressed || []).length
      ? h('section', { class: 'section' }, h('h3', {}, `Directives nothing addresses (${trace.unaddressed.length})`), h('p', { class: 'lede' }, 'A person asked for these and no change cites them. Each needs a change, or a note on why not.'), h('div', { class: 'cards' }, trace.unaddressed.map((item) => h('article', { class: 'card alert' }, h('div', { class: 'meta' }, statementRef(item.id), recordLink(item.record), item.attested ? pill('done', 'attested') : pill('unverified', 'not attested')), h('blockquote', {}, item.text)))))
      : h('p', { class: 'notice' }, 'Every directive in the human record is cited by at least one change.')
    const list = rows.length
      ? h(
          'div',
          { class: 'panel' },
          h('div', { class: 'trace-row trace-head' }, h('span', {}, 'What a person said'), h('span', {}), h('span', {}, 'Requirement'), h('span', {}), h('span', {}, 'Evidence')),
          rows.map((row) =>
            h(
              'div',
              { class: 'trace-row' },
              h('div', {}, (row.sources || []).length ? row.sources.map((source) => h('div', { class: 'src' }, h('span', { class: 'small' }, statementRef(source.id), ' ', source.attested ? h('span', { class: 'muted' }, 'attested') : h('b', { style: 'color:var(--warn-ink)' }, 'not attested')), h('span', { class: 'quote-s' }, `"${source.text}"`))) : h('span', { class: 'muted small' }, 'No statement cited'), (row.refs || []).map((ref) => h('div', { class: 'small' }, h('span', { class: 'id' }, ref.id), ` ${ref.title || ''} `, pill(ref.verification)))),
              h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'),
              h('div', {}, h('div', { class: 'small' }, h('span', { class: 'id' }, row.requirement), ' in ', changeLink(row.change), ' ', pill(row.change_status)), h('div', {}, row.text), h('span', { class: 'sub small muted' }, `Accepted when: ${row.acceptance}`)),
              h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'),
              h('div', {}, pill(row.evidence?.status || 'none'), row.evidence?.id ? h('div', { class: 'id small' }, row.evidence.id) : null, h('div', { class: 'small', style: 'margin-top:4px' }, row.complete ? h('b', { style: 'color:var(--good-ink)' }, '✓ complete') : h('span', { class: 'muted' }, 'not complete'))),
            ),
          ),
        )
      : h('p', { class: 'empty' }, trace.rows.length ? 'Every requirement is complete.' : 'No requirements yet.')
    return [
      viewHead(view, toggle),
      h('div', { class: 'panel panel-pad', style: 'display:grid;gap:8px;max-width:560px' }, h('div', { class: 'small' }, h('b', {}, `${complete} of ${requirements}`), ' requirements are complete (passing evidence on an approved or released change), from ', plural(totals.statements || 0, 'statement'), ' in the human record.'), meter),
      unaddressed,
      h('h3', {}, 'Requirements'),
      list,
    ]
  }

  // ---------------------------------------------------------------------------------------------------------
  // Audit: signatures and how long they waited, human and agent scorecards

  function signatureLog() {
    const rows = []
    for (const change of STATE.changes || []) {
      const timeline = (change.timeline || []).slice().sort((a, b) => a.seq - b.seq)
      for (const signature of change.signatures || []) {
        const at = Date.parse(signature.at)
        const before = timeline.filter((event) => event.type !== 'signature' && Date.parse(event.at) <= at).at(-1)
        rows.push({ at: signature.at, name: signature.name, role: signature.role, meaning: signature.meaning, method: signature.method, record: change.id, title: change.title, waited: before ? at - Date.parse(before.at) : null })
      }
    }
    for (const record of STATE.human?.records || []) {
      const groups = new Map()
      for (const statement of record.statements || []) {
        if (!statement.attested || !statement.attested_at) continue
        const key = `${statement.attested_by}|${statement.attested_at}`
        groups.set(key, [...(groups.get(key) || []), statement])
      }
      for (const list of groups.values()) {
        const signer = (STATE.signers || []).find((item) => item.id === list[0].attested_by)
        const recorded = Math.max(...list.map((statement) => Date.parse(statement.recorded_at)))
        rows.push({ at: list[0].attested_at, name: signer?.name || list[0].attested_by, role: 'attester', meaning: `attested ${plural(list.length, 'statement')}`, method: STATE.project?.demo ? 'simulated' : 'typed', record: record.id, title: record.title, waited: Date.parse(list[0].attested_at) - recorded })
      }
    }
    return rows.sort((a, b) => String(b.at).localeCompare(String(a.at)))
  }

  function yieldBar(value) {
    if (value === null || value === undefined) return none('not decided yet')
    return h('span', { class: 'yield', title: `${value}% approved on the first pass` }, h('span', { class: 'track' }, h('span', { class: 'fill', style: `display:block;width:${Math.max(0, Math.min(PERCENT, value))}%` })), `${value}%`)
  }

  function versionTrail(card) {
    const versions = Object.entries(card.by_version || {})
    if (versions.length < 2) return null
    return h('span', { class: 'sub' }, versions.map(([version, data]) => `v${version}: ${data.first_pass} of ${data.decided} first pass, ${plural(data.rejected, 'rejection')}`).join('; then '))
  }

  function viewAudit(view) {
    const log = signatureLog()
    const humans = STATE.scorecards?.humans || []
    const cards = (STATE.scorecards?.agents || []).slice().sort((a, b) => (b.rejections_received - a.rejections_received) || a.id.localeCompare(b.id))
    const sigTable = log.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, h('th', {}, 'When (UTC)'), h('th', {}, 'Who'), h('th', {}, 'What'), h('th', {}, 'Record'), h('th', {}, 'Method'), h('th', { class: 'num', title: 'From the last entry on the record before the signature to the signature' }, 'Waited'))),
            h('tbody', {}, log.map((row) => h('tr', {}, h('td', { class: 'small' }, fmtDate(row.at)), h('td', {}, row.name, h('span', { class: 'sub' }, `as ${row.role}`)), h('td', {}, row.meaning === 'rejection' ? pill('rejected', 'rejection') : row.meaning), h('td', {}, recordLink(row.record), h('span', { class: 'sub' }, row.title)), h('td', {}, pill(row.method === 'simulated' ? 'simulated' : 'plain', row.method)), h('td', { class: 'num' }, row.waited === null ? none('') : fmtDuration(row.waited))))),
          ),
        )
      : h('p', { class: 'empty' }, 'Nobody has signed anything yet.')
    const humanTable = humans.length
      ? h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Person'), h('th', { class: 'num' }, 'Signatures'), h('th', {}, 'By meaning'), h('th', { class: 'num' }, 'Statements attested'), h('th', { class: 'num' }, 'Changes'), h('th', { class: 'num' }, 'Median wait'))), h('tbody', {}, humans.map((person) => h('tr', {}, h('td', {}, person.name), h('td', { class: 'num' }, person.signatures), h('td', { class: 'small' }, Object.entries(person.by_meaning || {}).map(([meaning, n]) => `${meaning} ${n}`).join(', ')), h('td', { class: 'num' }, person.attestations), h('td', { class: 'num' }, person.changes), h('td', { class: 'num' }, person.median_hours_to_sign === null || person.median_hours_to_sign === undefined ? none('') : fmtDuration(person.median_hours_to_sign * MS.hour)))))))
      : null
    const agentTable = cards.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Agent'), h('th', { class: 'num' }, 'Changes'), h('th', {}, 'First-pass yield'), h('th', { class: 'num' }, 'Rejections'), h('th', { class: 'num' }, 'Deviations'), h('th', {}, 'Reviews given'), h('th', { class: 'num' }, 'Evidence'))),
            h(
              'tbody',
              {},
              cards.map((card) => {
                const agent = IX.agents.get(card.id)
                return h(
                  'tr',
                  {},
                  h('td', {}, h('span', { class: 'swatch', style: `background:${deptColor(agentDept(card.id))};margin-right:6px` }), card.id, agent ? h('span', { class: 'small muted' }, ` v${agent.version}`) : h('span', { class: 'small muted' }, ' (not in org/agents)'), versionTrail(card)),
                  h('td', { class: 'num' }, card.changes),
                  h('td', {}, yieldBar(card.first_pass_yield), card.decided ? h('span', { class: 'sub' }, `${card.first_pass} of ${card.decided} decided`) : null),
                  h('td', { class: 'num' }, card.rejections_received ? h('b', { style: 'color:var(--bad-ink)' }, card.rejections_received) : 0),
                  h('td', { class: 'num' }, card.deviations ? h('b', { style: 'color:var(--bad-ink)' }, card.deviations) : 0),
                  h('td', { class: 'small' }, ['approve', 'reject', 'comment'].filter((verdict) => card.reviews_given?.[verdict]).map((verdict) => `${card.reviews_given[verdict]} ${verdict}`).join(', ') || none()),
                  h('td', { class: 'num' }, card.evidence_added),
                )
              }),
            ),
          ),
        )
      : h('p', { class: 'empty' }, 'No agent has recorded work yet.')
    return [
      viewHead(view),
      h('h3', { style: 'margin-top:0' }, 'Signature log'),
      h('p', { class: 'lede' }, 'Every signature and attestation in the records, newest first. A typed signature is an attestation by a registered person at a terminal; an SSH signature can be checked against their key.'),
      sigTable,
      humanTable ? [h('h3', {}, 'People who sign'), humanTable] : null,
      h('h3', {}, 'Agent scorecards'),
      h('p', { class: 'lede' }, 'First-pass yield is the share of decided changes an agent worked on that were approved without a rejection. Rejections point at the step whose instructions need work; a refined version should do better.'),
      agentTable,
    ]
  }

  // ---------------------------------------------------------------------------------------------------------
  // Allocation: effort per department per week

  let allocationUnit = null
  const UNITS = [['tokens', 'Tokens'], ['runs', 'Runs'], ['activity', 'Activity']]

  function niceMax(value) {
    if (value <= 0) return 1
    const magnitude = 10 ** Math.floor(Math.log10(value))
    const steps = [1, 2, 2.5, 5, 10]
    for (const step of steps) if (step * magnitude >= value) return step * magnitude
    return 10 * magnitude
  }

  function stackedArea(weeks, order, unit, container) {
    const width = Math.max(CHART.minWidth, Math.floor(container.clientWidth || CHART.minWidth * 2))
    const innerW = width - CHART.left - CHART.right
    const innerH = CHART.height - CHART.top - CHART.bottom
    const value = (week, dept) => Number(week.departments?.[dept]?.[unit]) || 0
    const totals = weeks.map((week) => order.reduce((sum, dept) => sum + value(week, dept), 0))
    const max = niceMax(Math.max(0, ...totals))
    const single = weeks.length === 1
    const x = (i) => CHART.left + (single ? innerW / 2 : (i / (weeks.length - 1)) * innerW)
    const y = (v) => CHART.top + innerH - (v / max) * innerH
    const svg = s('svg', { viewBox: `0 0 ${width} ${CHART.height}`, width, height: CHART.height, role: 'img', tabindex: '0', 'aria-label': `Stacked area of ${unit} per department per week over ${plural(weeks.length, 'week')}. Use the left and right arrow keys to read each week.` })
    for (let t = 0; t <= CHART.ticks; t += 1) {
      const v = (max / CHART.ticks) * t
      svg.append(s('line', { class: t === 0 ? 'baseline' : 'gridline', x1: CHART.left, x2: width - CHART.right, y1: y(v), y2: y(v) }))
      svg.append(s('text', { class: 'axis', x: CHART.left - 8, y: y(v) + 4, 'text-anchor': 'end' }, fmtUnit(v, unit)))
    }
    for (const i of axisLabelIndexes(weeks.map((week, index) => x(index)))) {
      const week = weeks[i]
      svg.append(s('text', { class: 'axis', x: x(i), y: CHART.height - 8, 'text-anchor': single ? 'middle' : i === 0 ? 'start' : i === weeks.length - 1 ? 'end' : 'middle' }, week.key.replace(/^\d{4}-/, '')))
    }
    const base = weeks.map(() => 0)
    for (const dept of order) {
      const top = weeks.map((week, i) => base[i] + value(week, dept))
      if (single) {
        const barW = Math.min(80, innerW / 3)
        svg.append(s('rect', { x: x(0) - barW / 2, y: y(top[0]), width: barW, height: Math.max(0, y(base[0]) - y(top[0])), fill: deptColor(dept), stroke: 'var(--surface)', 'stroke-width': 2 }))
      } else {
        const upper = top.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ')
        const lower = base.map((v, i) => `L${x(i).toFixed(1)} ${y(v).toFixed(1)}`).reverse().join(' ')
        svg.append(s('path', { d: `${upper} ${lower} Z`, fill: deptColor(dept), stroke: 'var(--surface)', 'stroke-width': 1.5, 'stroke-linejoin': 'round' }))
      }
      top.forEach((v, i) => {
        base[i] = v
      })
    }
    const cross = s('line', { class: 'cross', y1: CHART.top, y2: CHART.top + innerH, visibility: 'hidden' })
    svg.append(cross)
    const tip = h('div', { class: 'tooltip', hidden: true })
    let current = -1
    const show = (i) => {
      current = Math.max(0, Math.min(weeks.length - 1, i))
      const week = weeks[current]
      cross.setAttribute('x1', x(current))
      cross.setAttribute('x2', x(current))
      cross.setAttribute('visibility', 'visible')
      fill(tip, h('b', {}, `${week.key}, from ${week.start}`), [...order].reverse().map((dept) => h('div', { class: 'row' }, h('span', {}, h('i', { class: 'swatch', style: `background:${deptColor(dept)}` }), deptName(dept)), h('span', {}, fmtUnit(value(week, dept), unit)))), h('div', { class: 'row', style: 'border-top:1px solid var(--rule);margin-top:4px;padding-top:4px' }, h('span', {}, 'Total'), h('b', { style: 'margin:0' }, fmtUnit(totals[current], unit))))
      tip.hidden = false
      const px = (x(current) / width) * (container.clientWidth || width)
      tip.style.left = `${Math.min(px + 12, (container.clientWidth || width) - 190)}px`
      tip.style.top = `${CHART.top}px`
    }
    const hide = () => {
      cross.setAttribute('visibility', 'hidden')
      tip.hidden = true
    }
    const hit = s('rect', { x: CHART.left - 10, y: CHART.top, width: innerW + 20, height: innerH, fill: 'transparent' })
    hit.addEventListener('pointermove', (event) => {
      const rect = svg.getBoundingClientRect()
      const px = ((event.clientX - rect.left) / rect.width) * width
      show(single ? 0 : Math.round(((px - CHART.left) / innerW) * (weeks.length - 1)))
    })
    hit.addEventListener('pointerleave', hide)
    svg.append(hit)
    svg.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault()
        show(current < 0 ? (event.key === 'ArrowRight' ? 0 : weeks.length - 1) : current + (event.key === 'ArrowRight' ? 1 : -1))
      } else if (event.key === 'Escape') hide()
    })
    svg.addEventListener('blur', hide)
    return [svg, tip]
  }

  function viewAllocation(view) {
    const allocation = STATE.allocation || { weeks: [], totals: { departments: {}, agents: {} }, department_order: [] }
    const unit = allocationUnit || allocation.unit || 'tokens'
    const order = (allocation.department_order || []).slice().sort((a, b) => {
      const ia = IX.deptOrder.indexOf(a)
      const ib = IX.deptOrder.indexOf(b)
      return (ia < 0 ? SERIES_SLOTS : ia) - (ib < 0 ? SERIES_SLOTS : ib)
    })
    const switcher = h('div', { class: 'seg', role: 'group', 'aria-label': 'Unit' }, UNITS.map(([id, label]) => h('button', { type: 'button', 'aria-pressed': String(unit === id), onclick: () => { allocationUnit = id; render() } }, label)))
    const weeks = allocation.weeks || []
    const out = [viewHead(view, switcher)]
    out.push(h('p', { class: 'lede' }, unit === 'tokens' ? 'Tokens come from the usage hook and are best effort: the transcript shape they are read from is not documented.' : unit === 'runs' ? 'Runs count agent sessions that ended, from the usage hook.' : 'Activity counts events agents wrote into the records, so it exists even without the usage hook.'))
    if (!weeks.length || !order.length) {
      out.push(h('p', { class: 'empty' }, 'No effort recorded yet. It shows up once agents record work or the usage hook has run.'))
    } else {
      const legend = h('div', { class: 'legend', style: 'margin-bottom:8px' }, order.map((dept) => h('span', {}, h('i', { style: `background:${deptColor(dept)}` }), deptName(dept))))
      const box = h('div', { class: 'chart-box' })
      const panel = h('div', { class: 'panel panel-pad' }, h('h3', { style: 'margin:0 0 8px' }, `${UNITS.find(([id]) => id === unit)[1]} per department per week`), legend, box)
      out.push(panel)
      requestAnimationFrame(() => box.replaceChildren(...stackedArea(weeks, order, unit, box)))
      out.push(h('details', { style: 'margin-top:8px' }, h('summary', { class: 'small' }, 'Show as a table'), h('div', { class: 'table-wrap', style: 'margin-top:6px' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Week'), order.map((dept) => h('th', { class: 'num' }, deptName(dept))), h('th', { class: 'num' }, 'Total'))), h('tbody', {}, weeks.map((week) => h('tr', {}, h('td', {}, week.key, h('span', { class: 'sub' }, week.start)), order.map((dept) => h('td', { class: 'num' }, fmtUnit(week.departments?.[dept]?.[unit] || 0, unit))), h('td', { class: 'num' }, fmtUnit(order.reduce((sum, dept) => sum + (week.departments?.[dept]?.[unit] || 0), 0), unit)))))))))

      const stage = STATE.taxonomy?.stages?.[STATE.project?.stage]
      const recent = weeks.slice(-RECENT_WEEKS)
      const recentTotal = recent.reduce((sum, week) => sum + order.reduce((acc, dept) => acc + (week.departments?.[dept]?.[unit] || 0), 0), 0)
      if (stage?.expected && recentTotal > 0) {
        const rows = Object.entries(stage.expected).map(([dept, [low, high]]) => {
          const share = Math.round((recent.reduce((sum, week) => sum + (week.departments?.[dept]?.[unit] || 0), 0) / recentTotal) * PERCENT)
          const where = share < low ? 'below' : share > high ? 'above' : 'inside'
          return h('div', { class: 'range-row' }, h('span', {}, deptName(dept)), h('span', { class: 'track', role: 'img', 'aria-label': `${deptName(dept)} ${share}%, expected ${low} to ${high}%` }, h('span', { class: 'band', style: `left:${low}%;width:${high - low}%` }), h('span', { class: 'dot', style: `left:${share}%;background:${deptColor(dept)}` })), h('span', { class: 'val' }, `${share}% `, where === 'inside' ? h('span', { class: 'muted' }, `of ${low} to ${high}`) : h('b', { style: 'color:var(--warn-ink)' }, `${where === 'below' ? '▼ below' : '▲ above'} ${low} to ${high}`)))
        })
        out.push(h('div', { class: 'panel panel-pad', style: 'margin-top:16px' }, h('h3', { style: 'margin:0 0 4px' }, `Share against the ${stage.label || STATE.project.stage} stage`), h('p', { class: 'lede' }, `Last ${plural(recent.length, 'week')}, in ${unit}. The shaded band is the range qms/taxonomy.json expects for this stage. ${stage.summary || ''}`), rows))
      }

      const agentTotals = Object.entries(allocation.totals?.agents || {}).map(([id, units]) => ({ id, value: Number(units[unit]) || 0 })).filter((row) => row.value > 0).sort((a, b) => b.value - a.value)
      const top = agentTotals[0]?.value || 1
      out.push(h('h3', {}, `Per agent, all weeks, in ${unit}`), agentTotals.length ? h('div', { class: 'panel panel-pad bars' }, agentTotals.map((row) => h('div', { class: 'bar-row', title: `${row.id}, ${deptName(agentDept(row.id))}: ${fmtUnit(row.value, unit)}` }, h('span', {}, row.id), h('span', { class: 'track' }, h('span', { class: 'fill', style: `width:${(row.value / top) * PERCENT}%;background:${deptColor(agentDept(row.id))}` })), h('span', { class: 'val' }, fmtUnit(row.value, unit))))) : h('p', { class: 'empty' }, `No agent has recorded ${unit}.`))
    }
    const critique = STATE.critique || []
    out.push(
      h('h3', {}, 'Critique'),
      h('p', { class: 'lede' }, 'Rules from lib/metrics.mjs applied to the allocation, in its default unit. The chief of staff reads this and says whether the effort is going where the stage needs it.'),
      critique.length
        ? h(
            'div',
            { class: 'critique' },
            critique.map((item) => {
              const icon = s('svg', { width: 18, height: 18, viewBox: '0 0 18 18', 'aria-hidden': 'true' })
              if (item.level === 'warn') {
                icon.append(s('path', { d: 'M9 2 L17 16 H1 Z', fill: 'var(--warn)' }), s('path', { d: 'M9 7 v4 M9 13.2 v.6', stroke: '#14201b', 'stroke-width': 1.8, 'stroke-linecap': 'round' }))
              } else {
                icon.append(s('circle', { cx: 9, cy: 9, r: 8, fill: 'none', stroke: 'var(--ink-2)', 'stroke-width': 1.5 }), s('path', { d: 'M9 8 v5 M9 5.2 v.6', stroke: 'var(--ink-2)', 'stroke-width': 1.8, 'stroke-linecap': 'round' }))
              }
              return h('div', { class: 'item' }, icon, h('div', {}, h('b', {}, item.level === 'warn' ? `Warning: ${item.title}` : item.title), h('p', {}, item.text)))
            }),
          )
        : h('p', { class: 'empty' }, 'No critique.'),
    )
    return out
  }

  // ---------------------------------------------------------------------------------------------------------
  // Org: departments, reporting lines, agent cards, and the new-agent form

  function agentCard(agent) {
    const card = agent.scorecard || IX.cards.get(agent.id)
    return h(
      'details',
      { class: `agent ${agent.role}${agent.status !== 'active' ? ` ${agent.status}` : ''}` },
      h(
        'summary',
        {},
        h('div', { class: 'top' }, h('span', { class: 'name' }, agent.name), h('span', { class: 'tag' }, agent.role)),
        h('div', { class: 'line' }, h('span', { class: 'id' }, agent.id), h('span', {}, `v${agent.version}`), h('span', {}, `${agent.model}${agent.effort ? `, ${agent.effort}` : ''}`), agent.status !== 'active' ? pill('unverified', agent.status) : null, agent.compiled ? null : h('span', { title: 'No generated file in .claude/agents/' }, 'not compiled')),
        card ? h('div', { class: 'line' }, card.first_pass_yield === null || card.first_pass_yield === undefined ? h('span', {}, 'yield not decided') : h('span', {}, `first pass ${card.first_pass_yield}%`), h('span', {}, plural(card.rejections_received || 0, 'rejection')), h('span', {}, `${(card.reviews_given?.approve || 0) + (card.reviews_given?.reject || 0) + (card.reviews_given?.comment || 0)} reviews given`), card.deviations ? h('b', { style: 'color:var(--bad-ink)' }, plural(card.deviations, 'deviation')) : null) : null,
      ),
      h(
        'div',
        { class: 'body' },
        h('p', {}, agent.mission),
        (agent.responsibilities || []).length ? [h('b', {}, 'Responsible for'), h('ul', {}, agent.responsibilities.map((line) => h('li', {}, line)))] : null,
        (agent.never || []).length ? [h('b', {}, 'Never'), h('ul', {}, agent.never.map((line) => h('li', {}, line)))] : null,
        h('div', {}, h('b', {}, 'Tools: '), (agent.tools || []).join(', ') || none()),
        (agent.qualification || []).length ? [h('b', {}, 'Qualification'), h('ul', {}, agent.qualification.map((item) => h('li', {}, item.scenario, h('span', { class: 'sub' }, `Expect: ${item.expect}`))))] : null,
        card && Object.keys(card.by_version || {}).length ? [h('b', {}, 'By version'), h('ul', {}, Object.entries(card.by_version).map(([version, data]) => h('li', {}, `v${version}: ${plural(data.changes, 'change')}, ${data.first_pass} of ${data.decided} first pass, ${plural(data.rejected, 'rejection')}`)))] : null,
      ),
    )
  }

  function reportsTree(parentId, members, seen) {
    const children = members.filter((agent) => agent.reports_to === parentId && !seen.has(agent.id))
    if (!children.length) return null
    return h('div', { class: 'reports' }, children.map((agent) => {
      seen.add(agent.id)
      return [agentCard(agent), reportsTree(agent.id, members, seen)]
    }))
  }

  let agentForm = { name: '', id: '', idEdited: false, department: '', role: 'specialist', reports_to: '', model: '', mission: '' }
  let agentResult = null

  function draftAgent() {
    return AG.newAgent({ id: agentForm.id || undefined, name: agentForm.name, department: agentForm.department, role: agentForm.role, reports_to: agentForm.reports_to || null, mission: agentForm.mission, model: agentForm.model || undefined })
  }
  // A warning (level 'warn') is shown but does not stop the save, as in ./franken agents check.
  const isBlocking = (problem) => problem.level !== 'warn'
  function agentFormProblems(draft) {
    const problems = []
    if (!agentForm.name.trim()) problems.push({ code: 'agent-name', message: 'give the agent a name' })
    if (!draft.department) problems.push({ code: 'agent-department', message: 'pick a department' })
    if (IX.agents.has(draft.id)) problems.push({ code: 'agent-exists', message: `an agent with id "${draft.id}" already exists` })
    // While the name or department is still empty, the engine's messages about them repeat the two above.
    const repeats = new Set([...(agentForm.name.trim() || draft.id ? [] : ['agent-id']), ...(draft.department ? [] : ['unknown-department'])])
    // The roster goes in too, so the warnings match ./franken agents check (a manager who is not a director, or in another department).
    return [...problems, ...AG.agentProblems(draft, { departmentIds: IX.departmentIds.length ? IX.departmentIds : null, agentIds: IX.agentIds, agents: [...IX.agents.values()] }).filter((problem) => !repeats.has(problem.code))]
  }

  function newAgentForm() {
    const departments = STATE.org?.departments || []
    const agents = STATE.org?.agents || []
    const problemsBox = h('ul', { class: 'problem-list', 'aria-live': 'polite' })
    const preview = h('pre', { class: 'preview', 'aria-label': 'The JSON that will be saved' })
    const saveButton = h('button', { type: 'button', class: 'btn primary' }, LIVE ? 'Save draft to org/agents/' : 'Download the draft JSON')
    const resultBox = h('div', { 'aria-live': 'polite' })
    const idInput = h('input', { value: agentForm.id, placeholder: 'from the name', autocomplete: 'off', spellcheck: 'false' })
    const reportsSelect = h('select', {})
    const roleHint = h('span', { class: 'hint' }, AG.ROLE_LABELS[agentForm.role] || '')
    const fillReports = () => {
      const pool = agents.filter((agent) => agent.status !== 'retired')
      const inDept = pool.filter((agent) => agent.department === agentForm.department)
      const rest = pool.filter((agent) => agent.department !== agentForm.department)
      fill(reportsSelect, h('option', { value: '' }, agentForm.role === 'director' ? 'nobody (directors report to the human)' : 'choose a manager'), inDept.length ? h('optgroup', { label: deptName(agentForm.department) }, inDept.map((agent) => h('option', { value: agent.id, selected: agent.id === agentForm.reports_to }, `${agent.name} (${agent.id})`))) : null, rest.length ? h('optgroup', { label: 'Other departments' }, rest.map((agent) => h('option', { value: agent.id, selected: agent.id === agentForm.reports_to }, `${agent.name} (${agent.id})`))) : null)
      reportsSelect.disabled = agentForm.role === 'director'
    }
    const refresh = () => {
      if (!agentForm.idEdited) {
        agentForm.id = AG.slugify(agentForm.name)
        idInput.value = agentForm.id
      }
      const draft = draftAgent()
      const problems = agentFormProblems(draft)
      const blocking = problems.filter(isBlocking)
      const listed = problems.map((problem) => h('li', {}, problem.level === 'warn' ? `Warning: ${problem.message}` : problem.message))
      problemsBox.replaceChildren(...listed, ...(blocking.length ? [] : [h('li', { class: 'ok' }, problems.length ? '✓ Valid by the rules in lib/agent-edit.mjs, with the warnings above' : '✓ Valid by the rules in lib/agent-edit.mjs')]))
      preview.textContent = JSON.stringify(draft, null, 2)
      saveButton.disabled = blocking.length > 0
    }
    const bind = (key, el, after) => {
      el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => {
        agentForm[key] = el.value
        if (after) after()
        refresh()
      })
      return el
    }
    idInput.addEventListener('input', () => {
      agentForm.id = idInput.value
      agentForm.idEdited = idInput.value !== ''
      refresh()
    })
    fillReports()
    saveButton.addEventListener('click', async () => {
      const draft = draftAgent()
      if (agentFormProblems(draft).some(isBlocking)) return
      if (!LIVE) {
        download(`${draft.id}.json`, draft)
        agentResult = { ok: true, message: `Downloaded ${draft.id}.json. Put it at org/agents/${draft.id}.json. It is a draft and a governed file: open a change record of kind agent, then compile it with ./franken agents build.` }
      } else {
        saveButton.disabled = true
        const result = await api('PUT', `/api/agents/${encodeURIComponent(draft.id)}`, draft)
        agentResult = { ok: result.ok, message: result.data?.message || `The server answered ${result.status}.`, problems: result.data?.problems }
        if (result.ok) {
          await reloadState({ quiet: true })
          agentForm = { name: '', id: '', idEdited: false, department: agentForm.department, role: 'specialist', reports_to: '', model: '', mission: '' }
        }
      }
      showAgentResult(resultBox)
      if (LIVE && agentResult.ok) render()
      else refresh()
    })
    const form = h(
      'div',
      { class: 'panel panel-pad' },
      h('h3', { style: 'margin-top:0' }, 'New agent'),
      h('p', { class: 'lede' }, 'Drafts a definition with the same function the engine uses (lib/agent-edit.mjs). A draft does nothing until a change record activates it and it is compiled.'),
      h(
        'div',
        { class: 'form-row' },
        h('label', { class: 'field' }, h('span', {}, 'Name'), bind('name', h('input', { value: agentForm.name, placeholder: 'Release notes writer', autocomplete: 'off' }))),
        h('label', { class: 'field' }, h('span', {}, 'Id'), idInput, h('span', { class: 'hint' }, 'Lowercase letters, digits, dots or dashes. Also the file name.')),
      ),
      h(
        'div',
        { class: 'form-row' },
        h('label', { class: 'field' }, h('span', {}, 'Department'), bind('department', h('select', {}, h('option', { value: '' }, 'choose'), departments.map((d) => h('option', { value: d.id, selected: d.id === agentForm.department }, d.name))), fillReports)),
        h('label', { class: 'field' }, h('span', {}, 'Role'), bind('role', h('select', {}, AG.AGENT_ROLES.map((role) => h('option', { value: role, selected: role === agentForm.role }, role))), () => { if (agentForm.role === 'director') agentForm.reports_to = ''; roleHint.textContent = AG.ROLE_LABELS[agentForm.role] || ''; fillReports() }), roleHint),
      ),
      h(
        'div',
        { class: 'form-row' },
        h('label', { class: 'field' }, h('span', {}, 'Reports to'), bind('reports_to', reportsSelect)),
        h('label', { class: 'field' }, h('span', {}, 'Model'), bind('model', h('select', {}, h('option', { value: '' }, 'default for the role'), AG.AGENT_MODELS.map((model) => h('option', { value: model, selected: model === agentForm.model }, model))))),
      ),
      h('label', { class: 'field' }, h('span', {}, 'Mission'), bind('mission', h('textarea', { rows: 2, placeholder: 'One sentence: what this agent is for.' }, agentForm.mission))),
      h('div', { class: 'chips', style: 'align-items:center' }, saveButton, h('span', { class: 'small muted' }, LIVE ? 'Writes a draft only. Existing agents are never overwritten.' : 'This file cannot write to the repo; run ./franken ui to save directly.')),
      resultBox,
    )
    const side = h('div', { class: 'panel panel-pad', style: 'display:grid;gap:10px;align-content:start' }, h('b', {}, 'Problems'), problemsBox, h('b', {}, 'Draft'), preview)
    refresh()
    showAgentResult(resultBox)
    return h('div', { class: 'grid-2', style: 'margin-top:12px' }, form, side)
  }

  function showAgentResult(box) {
    box.replaceChildren()
    if (!agentResult) return
    box.append(h('div', { class: `notice result${agentResult.ok ? '' : ' bad'}`, style: 'margin-top:10px' }, agentResult.message, (agentResult.problems || []).length ? h('ul', {}, agentResult.problems.map((problem) => h('li', {}, problem.message))) : null))
  }

  function viewOrg(view) {
    const departments = STATE.org?.departments || []
    const agents = STATE.org?.agents || []
    const out = [viewHead(view)]
    if (!departments.length && !agents.length) out.push(h('p', { class: 'empty' }, 'No org yet: org/departments.json and org/agents/ are empty.'))
    const seen = new Set()
    const columns = departments.map((dept) => {
      const members = agents.filter((agent) => agent.department === dept.id)
      const director = members.find((agent) => agent.id === dept.director) || members.find((agent) => agent.role === 'director')
      const body = []
      if (director) {
        seen.add(director.id)
        body.push(agentCard(director), reportsTree(director.id, members, seen))
      }
      const loose = members.filter((agent) => !seen.has(agent.id))
      for (const agent of loose) {
        if (seen.has(agent.id)) continue
        seen.add(agent.id)
        body.push(agentCard(agent), reportsTree(agent.id, members, seen))
      }
      return h('section', { class: 'dept', style: `--dept-color:${deptColor(dept.id)}` }, h('header', {}, h('h3', {}, dept.name), h('p', {}, dept.mission), h('p', {}, director ? `Director: ${director.name}` : h('b', { style: 'color:var(--bad-ink)' }, 'No director'), `, ${plural(members.length, 'agent')}`)), h('div', { class: 'members' }, body.length ? body : none('No agents yet')))
    })
    const orphans = agents.filter((agent) => !seen.has(agent.id))
    if (orphans.length) columns.push(h('section', { class: 'dept' }, h('header', {}, h('h3', {}, 'Not in a department'), h('p', {}, 'These agents name a department that org/departments.json does not list.')), h('div', { class: 'members' }, orphans.map(agentCard))))
    if (columns.length) out.push(h('div', { class: 'org' }, columns))
    if ((STATE.org?.unregistered || []).length) out.push(h('p', { class: 'notice bad', style: 'margin-top:12px' }, `Work was recorded by agents that are not in org/agents/: ${STATE.org.unregistered.join(', ')}.`))
    out.push(newAgentForm())
    return out
  }

  // ---------------------------------------------------------------------------------------------------------
  // Workflows: pick one, edit its steps with the shared rules, save

  const drafts = new Map() // name -> definition being edited
  const saved = new Map() // name -> JSON of the definition as it is on disk (or in the snapshot)
  let selectedWorkflow = null
  let openInsert = null // index of the plus button whose menu is open
  let workflowResult = null
  let focusAfterRender = null

  const definitionOf = (workflow) => {
    const copy = clone(workflow)
    delete copy.compiled // added by lib/state.mjs, not part of the file
    return copy
  }
  function syncDrafts() {
    for (const workflow of STATE.workflows || []) {
      const definition = definitionOf(workflow)
      const json = JSON.stringify(definition)
      const dirty = drafts.has(workflow.name) && JSON.stringify(drafts.get(workflow.name)) !== saved.get(workflow.name)
      saved.set(workflow.name, json)
      if (!dirty) drafts.set(workflow.name, definition)
    }
  }
  const isDirty = (name) => JSON.stringify(drafts.get(name)) !== saved.get(name)

  function definitionProblems(def) {
    const problems = []
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(def.name || '')) problems.push({ code: 'workflow-name', step: null, message: 'the name must be lowercase letters, digits, dots or dashes' })
    if (!String(def.title || '').trim()) problems.push({ code: 'workflow-title', step: null, message: 'the workflow needs a title' })
    if (!String(def.description || '').trim()) problems.push({ code: 'workflow-description', step: null, message: 'the workflow needs a description' })
    return [...problems, ...WF.stepProblems(def, { agentIds: IX.agentIds.length ? IX.agentIds : null })]
  }

  // Any edit makes the last save's answer stale, including the problems the server found in it.
  function setDraft(name, def) {
    drafts.set(name, def)
    workflowResult = null
  }

  // The page's own problems plus those of the last refused save (the compiler's rules, such as step order),
  // so the Problems panel and the step cards agree with the notice until the next edit.
  function shownProblems(def) {
    const own = definitionProblems(def)
    const server = workflowResult && !workflowResult.ok ? (workflowResult.problems || []).filter((problem) => problem && problem.level !== 'warn') : []
    const seen = new Set(own.map((problem) => `${problem.step}|${problem.message}`))
    return [...own, ...server.map((problem) => ({ code: problem.code, step: problem.step ?? null, message: problem.message })).filter((problem) => !seen.has(`${problem.step}|${problem.message}`))]
  }

  function listInput(value) {
    return (Array.isArray(value) ? value : []).join(', ')
  }
  const parseList = (text) => text.split(',').map((item) => item.trim()).filter(Boolean)

  function stepFields(name, step, onChange) {
    const field = (label, control, hint) => h('label', { class: 'field' }, h('span', {}, label), control, hint ? h('span', { class: 'hint' }, hint) : null)
    const bindText = (key, el, transform = (v) => v) => {
      el.dataset.field = key
      el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => onChange({ [key]: transform(el.value) }))
      return el
    }
    const agentSelect = ({ empty = 'choose an agent', transform } = {}) => {
      const ids = IX.agentIds
      if (!ids.length) return bindText('agent', h('input', { value: step.agent || '', placeholder: 'agent id from org/agents/', spellcheck: 'false' }), transform)
      const options = ids.includes(step.agent) || !step.agent ? ids : [step.agent, ...ids]
      return bindText('agent', h('select', {}, h('option', { value: '' }, empty), options.map((id) => h('option', { value: id, selected: id === step.agent }, IX.agents.get(id) ? `${id} (${IX.agents.get(id).role})` : `${id} (not in org)`))), transform)
    }
    const fields = []
    if (step.kind === 'task' || step.kind === 'review') {
      fields.push(h('div', { class: 'form-row' }, field('Agent', agentSelect()), step.kind === 'review' ? field('Votes', bindText('votes', h('input', { type: 'number', min: 1, step: 1, value: step.votes ?? 1 }), (v) => (v === '' ? undefined : Number(v)))) : null))
      fields.push(field('Instructions', bindText('instructions', h('textarea', { rows: 3 }, step.instructions || ''))))
      // An empty list is not a valid lenses value; clearing the field drops it, and the compiler's default applies.
      if (step.kind === 'review') fields.push(field('Lenses', bindText('lenses', h('input', { value: listInput(step.lenses), placeholder: 'correctness, security' }), (v) => (parseList(v).length ? parseList(v) : undefined)), 'One reviewer per lens, comma separated.'))
    }
    if (step.kind === 'gate') {
      const checks = WF.GATE_CHECKS.includes(step.check) || !step.check ? WF.GATE_CHECKS : [step.check, ...WF.GATE_CHECKS]
      fields.push(field('Check', bindText('check', h('select', {}, h('option', { value: '' }, 'choose a check'), checks.map((check) => h('option', { value: check, selected: check === step.check }, check)))), 'What the engine must say before the workflow goes on.'))
    }
    if (step.kind === 'human') {
      const current = step.meaning || 'approval'
      const listed = RULES.humanMeanings || []
      const meanings = listed.includes(current) ? listed : [current, ...listed]
      const optional = (v) => (v.trim() ? v : undefined)
      const meaningSelect = h('select', { 'data-field': 'meaning' }, meanings.map((meaning) => h('option', { value: meaning, selected: meaning === current }, meaning)))
      // A new meaning can show or hide the command field, so it redraws the step.
      meaningSelect.addEventListener('change', () => onChange(humanMeaningPatch(step, meaningSelect.value), { redraw: true }))
      fields.push(h('div', { class: 'form-row' }, field('Roles', bindText('roles', h('input', { value: listInput(step.roles), placeholder: 'owner, quality' }), parseList), 'Who must sign, from qms/signers.json.'), field('Meaning', meaningSelect)))
      if (current === 'decision') fields.push(field('Command', bindText('command', h('input', { value: step.command || '', spellcheck: 'false' }), optional), 'What the person runs to decide. It starts with ./franken'))
      fields.push(h('div', { class: 'form-row' }, field('Packet writer', agentSelect({ empty: 'chief-of-staff (default)', transform: optional }), 'The agent that assembles what the person reads.')))
      fields.push(field('Instructions', bindText('instructions', h('textarea', { rows: 3 }, step.instructions || ''), optional), 'What the packet must hold.'))
    }
    fields.push(field('Detail', bindText('detail', h('input', { value: step.detail || '', placeholder: 'One line on what this step is for' }))))
    const known = new Set(['id', 'title', 'kind', 'detail', 'agent', 'instructions', 'check', 'roles', 'meaning', 'lenses', 'votes', ...(step.kind === 'human' && step.meaning === 'decision' ? ['command'] : [])])
    const extra = Object.keys(step).filter((key) => !known.has(key))
    if (extra.length) fields.push(h('details', { class: 'small' }, h('summary', {}, `Other fields kept as they are: ${extra.join(', ')}`), h('pre', { class: 'preview' }, JSON.stringify(Object.fromEntries(extra.map((key) => [key, step[key]])), null, 2))))
    return fields
  }

  function viewWorkflows(view, param) {
    const names = [...drafts.keys()]
    if (param && drafts.has(param)) selectedWorkflow = param
    if (!selectedWorkflow || !drafts.has(selectedWorkflow)) selectedWorkflow = names[0] || null
    const out = [viewHead(view)]
    const newForm = h('form', { class: 'panel panel-pad wf-new', style: 'display:grid;gap:6px;margin-top:10px' })
    const newName = h('input', { placeholder: 'name, e.g. release-notes', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'New workflow name' })
    const newTitle = h('input', { placeholder: 'Title', autocomplete: 'off', 'aria-label': 'New workflow title' })
    const newError = h('div', { class: 'small', style: 'color:var(--bad-ink)', 'aria-live': 'polite' })
    newForm.append(h('b', { class: 'small' }, 'New workflow'), newName, newTitle, h('button', { type: 'submit', class: 'btn' }, 'Start a definition'), newError)
    newForm.addEventListener('submit', (event) => {
      event.preventDefault()
      const name = newName.value.trim()
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) return void (newError.textContent = 'Use lowercase letters, digits, dots or dashes.')
      if (drafts.has(name)) return void (newError.textContent = `A workflow named ${name} already exists.`)
      drafts.set(name, { schema: WORKFLOW_SCHEMA, name, title: newTitle.value.trim() || name, description: '', whenToUse: '', args: [], steps: [] })
      saved.set(name, JSON.stringify(null))
      selectedWorkflow = name
      workflowResult = null
      location.hash = `#/workflows/${name}`
      render()
    })
    const list = h(
      'div',
      {},
      h('div', { class: 'wf-list', role: 'list' }, names.length ? names.map((name) => {
        const def = drafts.get(name)
        const source = (STATE.workflows || []).find((workflow) => workflow.name === name)
        return h('button', { type: 'button', role: 'listitem', 'aria-current': String(name === selectedWorkflow), onclick: () => { selectedWorkflow = name; openInsert = null; workflowResult = null; location.hash = `#/workflows/${name}` } }, h('span', { class: 't' }, def.title || name), h('span', { class: 'n' }, `${name}${isDirty(name) ? ', unsaved' : ''}${source && !source.compiled ? ', not compiled' : ''}${!source ? ', new' : ''}`))
      }) : h('p', { class: 'small muted' }, 'No workflow definitions in workflows/ yet.')),
      newForm,
    )
    if (!selectedWorkflow) {
      out.push(h('div', { class: 'wf-layout' }, list, h('p', { class: 'empty' }, 'Start a new definition on the left, or add one with ./franken workflows new --name <name> --title "<title>".')))
      return out
    }
    out.push(h('div', { class: 'wf-layout' }, list, workflowEditor(selectedWorkflow), workflowSide(selectedWorkflow)))
    return out
  }

  // Elements refreshed in place while typing, so the field being edited keeps focus.
  let live = {}

  // A step id is data: it can hold a quote or a bracket, so it is escaped before it goes into a selector.
  const cssId = (id) => (window.CSS && CSS.escape ? CSS.escape(String(id)) : String(id).replace(/["\\]/g, '\\$&'))
  const stepSel = (id) => `[data-step="${cssId(id)}"]`

  function workflowEditor(name) {
    const def = drafts.get(name)
    const steps = def.steps || []
    const meta = h(
      'div',
      { class: 'panel panel-pad', style: 'margin-bottom:12px' },
      h('div', { class: 'form-row' }, h('label', { class: 'field' }, h('span', {}, 'Title'), metaInput(name, 'title', h('input', { value: def.title || '' }))), h('label', { class: 'field' }, h('span', {}, 'Name'), h('input', { value: name, disabled: true, title: 'The name is the file name: workflows/<name>.json' }))),
      h('label', { class: 'field' }, h('span', {}, 'Description'), metaInput(name, 'description', h('textarea', { rows: 2 }, def.description || ''))),
      h('label', { class: 'field' }, h('span', {}, 'When to use'), metaInput(name, 'whenToUse', h('input', { value: def.whenToUse || '' }))),
    )
    const pipeline = h('ol', { class: 'pipeline', 'aria-label': `Steps of ${def.title || name}` })
    const insertAt = (index) => {
      const open = openInsert === index
      const plus = h('button', { type: 'button', class: 'plus', 'aria-expanded': String(open), 'aria-label': `Insert a step at position ${index + 1}`, title: 'Insert a step here', 'data-insert': index }, '+')
      plus.addEventListener('click', () => {
        openInsert = open ? null : index
        focusAfterRender = open ? `[data-insert="${index}"]` : `[data-insert-menu="${index}"] button`
        render()
      })
      const menu = open
        ? h(
            'div',
            { class: 'menu', 'data-insert-menu': index, role: 'group', 'aria-label': 'Kind of step to insert' },
            WF.STEP_KINDS.map((kind) => h('button', { type: 'button', class: 'btn small', title: WF.STEP_KIND_LABELS[kind], onclick: () => insertStepAt(name, index, kind) }, `${kind[0].toUpperCase()}${kind.slice(1)}`)),
            h('button', { type: 'button', class: 'btn small ghost', onclick: () => { openInsert = null; focusAfterRender = `[data-insert="${index}"]`; render() } }, 'Cancel'),
          )
        : null
      if (menu) menu.addEventListener('keydown', (event) => { if (event.key === 'Escape') { openInsert = null; focusAfterRender = `[data-insert="${index}"]`; render() } })
      return h('li', { class: 'insert' }, plus, menu)
    }
    pipeline.append(insertAt(0))
    steps.forEach((step, index) => {
      const problemsList = h('ul', { class: 'problems', 'data-step-problems': step.id })
      const card = h(
        'li',
        { class: `step kind-${step.kind}`, 'data-step': step.id },
        h('span', { class: 'n', 'aria-hidden': 'true' }, index + 1),
        h(
          'div',
          {},
          h(
            'div',
            { class: 'head' },
            h('span', { class: 'tag', title: WF.STEP_KIND_LABELS[step.kind] || '' }, step.kind),
            (() => {
              const input = h('input', { value: step.title || '', 'aria-label': `Title of step ${index + 1}`, 'data-field': 'title' })
              input.addEventListener('input', () => changeStep(name, step.id, { title: input.value }))
              return input
            })(),
            h('span', { class: 'id small muted' }, step.id),
            h(
              'span',
              { class: 'controls' },
              h('button', { type: 'button', class: 'btn small', disabled: index === 0, 'aria-label': `Move step ${index + 1} up`, onclick: () => structural(name, WF.moveStep(drafts.get(name), step.id, index - 1), [`${stepSel(step.id)} [aria-label$=" up"]`, `${stepSel(step.id)} [aria-label$=" down"]`]) }, '↑'),
              h('button', { type: 'button', class: 'btn small', disabled: index === steps.length - 1, 'aria-label': `Move step ${index + 1} down`, onclick: () => structural(name, WF.moveStep(drafts.get(name), step.id, index + 1), [`${stepSel(step.id)} [aria-label$=" down"]`, `${stepSel(step.id)} [aria-label$=" up"]`]) }, '↓'),
              h('button', { type: 'button', class: 'btn small danger', 'aria-label': `Remove step ${index + 1}`, onclick: () => structural(name, WF.removeStep(drafts.get(name), step.id), `[data-insert="${index}"]`) }, 'Remove'),
            ),
          ),
          stepFields(name, step, (patch, options) => changeStep(name, step.id, patch, options)),
          problemsList,
        ),
      )
      pipeline.append(card, insertAt(index + 1))
    })
    if (!steps.length) pipeline.append(h('li', { class: 'empty', style: 'list-style:none' }, 'No steps yet. Use the plus button to add the first one.'))
    return h('div', {}, meta, pipeline)
  }

  function metaInput(name, key, el) {
    el.addEventListener('input', () => {
      setDraft(name, { ...drafts.get(name), [key]: el.value })
      refreshWorkflow(name)
    })
    return el
  }

  function changeStep(name, stepId, patch, { redraw = false } = {}) {
    // updateStep merges through JSON, which drops a field cleared to undefined; dropClearedFields removes it.
    setDraft(name, dropClearedFields(WF.updateStep(drafts.get(name), stepId, patch), stepId, patch))
    if (redraw) {
      focusAfterRender = `${stepSel(stepId)} [data-field="meaning"]`
      render()
    } else refreshWorkflow(name)
  }

  function insertStepAt(name, index, kind) {
    const def = drafts.get(name)
    const step = WF.newStep(kind, (def.steps || []).map((item) => item.id))
    const next = WF.insertStep(def, index, step)
    const inserted = next.steps[index]
    openInsert = null
    structural(name, next, `${stepSel(inserted.id)} [data-field="title"]`, inserted.id)
  }

  function structural(name, next, focusSelector, flashId) {
    setDraft(name, next)
    workflowResult = null
    focusAfterRender = focusSelector
    render()
    if (flashId) {
      const card = document.querySelector(stepSel(flashId))
      if (card) {
        card.classList.add('flash')
        card.scrollIntoView({ block: 'nearest' })
      }
    }
  }

  function workflowSide(name) {
    const problemsBox = h('ul', { class: 'problem-list', 'aria-live': 'polite' })
    const preview = h('pre', { class: 'preview', 'aria-label': 'The JSON that will be saved' })
    const status = h('div', { class: 'small' })
    const resultBox = h('div', { 'aria-live': 'polite' })
    const saveButton = h('button', { type: 'button', class: 'btn primary' }, LIVE ? `Save workflows/${name}.json` : 'Download the JSON')
    const resetButton = h('button', { type: 'button', class: 'btn' }, 'Discard changes')
    saveButton.addEventListener('click', () => saveWorkflow(name))
    resetButton.addEventListener('click', () => {
      const original = JSON.parse(saved.get(name))
      if (original) drafts.set(name, original)
      else {
        drafts.delete(name)
        saved.delete(name)
        selectedWorkflow = null
      }
      workflowResult = null
      render()
    })
    live = { name, problemsBox, preview, status, saveButton, resetButton, resultBox }
    const source = (STATE.workflows || []).find((workflow) => workflow.name === name)
    const side = h(
      'div',
      { class: 'sticky-side' },
      h('div', { class: 'panel panel-pad', style: 'display:grid;gap:10px' }, status, h('div', { class: 'chips' }, saveButton, resetButton), resultBox, h('p', { class: 'small muted', style: 'margin:0' }, `${LIVE ? 'Saving writes the definition only.' : 'This file cannot write to the repo, so saving downloads the JSON. Run ./franken ui to save directly.'} The definition is a governed file: it needs a change record, then ./franken workflows build compiles it to .claude/workflows/.`), source ? h('p', { class: 'small', style: 'margin:0' }, source.compiled ? `A compiled script exists in .claude/workflows/. It matches the definition only until the definition changes: after saving, rebuild it with ./franken workflows build.` : h('b', { style: 'color:var(--warn-ink)' }, 'Not compiled yet.')) : null),
      h('div', { class: 'panel panel-pad', style: 'display:grid;gap:8px' }, h('b', {}, 'Problems'), h('span', { class: 'small muted' }, `The step rules from stepProblems in lib/workflow-edit.mjs. The compiler applies more (step order, lenses, commands): ${LIVE ? 'saving checks them and refuses a definition that would not build.' : 'run ./franken workflows check once the file is in place.'}`), problemsBox),
      h('details', { class: 'panel panel-pad' }, h('summary', { class: 'small' }, 'The JSON'), preview),
    )
    refreshWorkflow(name)
    return side
  }

  function refreshWorkflow(name) {
    if (live.name !== name) return
    const def = drafts.get(name)
    const problems = shownProblems(def)
    live.problemsBox.replaceChildren(...(problems.length ? problems.map((problem) => h('li', {}, problem.step ? [h('span', { class: 'id' }, problem.step), ': '] : null, problem.message)) : [h('li', { class: 'ok' }, '✓ No problems')]))
    live.preview.textContent = JSON.stringify(def, null, 2)
    const dirty = isDirty(name)
    live.status.replaceChildren(dirty ? pill('stale', 'unsaved changes') : pill('done', 'saved'), ' ', h('span', { class: 'muted' }, plural((def.steps || []).length, 'step')))
    live.saveButton.disabled = problems.length > 0 || (!dirty && LIVE)
    live.resetButton.disabled = !dirty
    for (const box of document.querySelectorAll('[data-step-problems]')) {
      const stepId = box.getAttribute('data-step-problems')
      const mine = problems.filter((problem) => problem.step === stepId)
      box.replaceChildren(...mine.map((problem) => h('li', {}, problem.message)))
      box.closest('.step')?.classList.toggle('has-problem', mine.length > 0)
      const card = box.closest('.step')
      if (card) {
        for (const el of card.querySelectorAll('[data-field]')) {
          const key = el.getAttribute('data-field')
          const flagged = mine.some((problem) => (problem.code === `step-${key}` || (key === 'agent' && problem.code === 'unknown-agent')))
          el.setAttribute('aria-invalid', flagged ? 'true' : 'false')
        }
      }
    }
    if (workflowResult) live.resultBox.replaceChildren(h('div', { class: `notice result${workflowResult.ok ? '' : ' bad'}` }, workflowResult.message, (workflowResult.problems || []).length ? h('ul', {}, workflowResult.problems.map((problem) => h('li', {}, problem.message))) : null))
    else live.resultBox.replaceChildren()
  }

  async function saveWorkflow(name) {
    const def = drafts.get(name)
    if (definitionProblems(def).length) return
    if (!LIVE) {
      download(`${name}.json`, def)
      workflowResult = { ok: true, message: `Downloaded ${name}.json. Put it at workflows/${name}.json, open a change record that covers it, then compile it with ./franken workflows build.` }
      refreshWorkflow(name)
      return
    }
    live.saveButton.disabled = true
    const result = await api('PUT', `/api/workflows/${encodeURIComponent(name)}`, def)
    workflowResult = { ok: result.ok, message: result.data?.message || `The server answered ${result.status}.`, problems: result.data?.problems }
    if (result.ok) {
      saved.set(name, JSON.stringify(def))
      await reloadState({ quiet: true })
      render()
    } else refreshWorkflow(name)
  }

  // ---------------------------------------------------------------------------------------------------------
  // Taxonomy: tiers by gates, classification, controls, references

  let controlsApplyOnly = false
  function gateParams(key, gate) {
    if (!gate || !gate.required) return null
    const bits = []
    if (gate.min !== undefined) bits.push(`at least ${gate.min}`)
    if (gate.acceptance) bits.push('acceptance criteria')
    if (gate.trace) bits.push('traced to a source')
    if (gate.sources_attested) bits.push('sources attested')
    if (gate.roles) bits.push(`${gate.roles.join(gate.distinct ? ' and ' : ' or ')}`)
    if (gate.distinct) bits.push('different people')
    if (gate.distinct_from_author) bits.push('not an author')
    if (gate.method) bits.push(gate.method === 'fmea' ? 'FMEA' : gate.method)
    if (gate.rollback) bits.push('with rollback')
    if (gate.cover_requirements) bits.push('covers every requirement')
    if (gate.executed) bits.push('executed runs')
    if (gate.min_approvals !== undefined) bits.push(`${plural(gate.min_approvals, 'approval')}`)
    if (gate.independent) bits.push('independent')
    return bits.join(', ')
  }

  function clauseRow(clause) {
    const verification = clause.verification || {}
    return h(
      'tr',
      {},
      h('td', {}, h('span', { class: 'id' }, clause.id), ` ${clause.title}`, h('span', { class: 'sub' }, clause.summary)),
      h('td', {}, pill(verification.status || 'unverified'), verification.by ? h('span', { class: 'sub' }, `${verification.by}${verification.at ? `, ${fmtDay(verification.at)}` : ''}`) : null, verification.reason ? h('span', { class: 'sub' }, verification.reason) : null),
      h('td', { class: 'small' }, (clause.used_by || []).join(', ') || none()),
    )
  }

  function viewTaxonomy(view) {
    const tiers = STATE.tiers || []
    const project = STATE.project || {}
    const gateKeys = tiers.length ? Object.keys(tiers[0].gates || {}) : []
    const gateLabel = (key) => (IX.gateOrder.find(([k]) => k === key) || [key, key])[1]
    const enforcementRows = [['edit_guard', 'Edit guard (hook)'], ['manifest_binding', 'Bound to file hashes'], ['signature_method', 'Signature method']]
    const matrix = h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'matrix' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Gate'), tiers.map((tier) => h('th', { class: tier.current ? 'current' : '', scope: 'col' }, `${tier.id} ${tier.name}`, tier.current ? h('span', { class: 'sub' }, 'this project') : null)))),
        h(
          'tbody',
          {},
          gateKeys.map((key) => h('tr', {}, h('th', { scope: 'row' }, gateLabel(key)), tiers.map((tier) => {
            const gate = tier.gates?.[key]
            return gate?.required ? h('td', { class: `req${tier.current ? ' current' : ''}` }, '✓ required', h('span', { class: 'param' }, gateParams(key, gate))) : h('td', { class: `off${tier.current ? ' current' : ''}` }, 'not required')
          }))),
          enforcementRows.map(([key, label]) => h('tr', {}, h('th', { scope: 'row' }, label), tiers.map((tier) => {
            const value = tier.enforcement?.[key]
            return h('td', { class: tier.current ? 'current' : '' }, value === true ? 'yes' : value === false ? 'no' : String(value ?? ''))
          }))),
        ),
      ),
    )
    const taxonomy = STATE.taxonomy || {}
    const dims = Object.entries(taxonomy.dimensions || {})
    const classification = h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Question'), h('th', {}, 'Answer'), h('th', {}, 'Needs at least'))),
        h(
          'tbody',
          {},
          h('tr', {}, h('td', {}, 'Project type'), h('td', {}, project.type_label || project.type, h('span', { class: 'sub' }, project.type)), h('td', {}, taxonomy.project_types?.[project.type]?.tier || '')),
          dims.map(([dim, def]) => {
            const answers = [].concat(project.classification?.[dim] ?? [])
            return h('tr', {}, h('td', {}, def.question || def.label, h('span', { class: 'sub' }, def.label)), h('td', {}, answers.length ? answers.map((answer) => h('div', {}, def.values?.[answer]?.label || answer)) : none('not answered')), h('td', {}, answers.map((answer) => def.values?.[answer]?.min_tier).filter(Boolean).join(', ')))
          }),
        ),
      ),
    )
    const controls = (STATE.controls || []).filter((control) => !controlsApplyOnly || control.applies)
    const controlTable = (STATE.controls || []).length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Control'), h('th', {}, 'Tiers'), h('th', {}, 'Enforced by'), h('th', {}, 'Answers'))),
            h(
              'tbody',
              {},
              controls.map((control) =>
                h(
                  'tr',
                  { style: control.applies ? null : 'opacity:.7' },
                  h('td', {}, h('span', { class: 'id' }, control.id), ' ', h('b', {}, control.title), h('span', { class: 'sub' }, control.family), h('details', { class: 'small' }, h('summary', {}, 'Statement and evidence'), h('p', {}, control.statement), control.evidence_of_operation ? h('p', {}, h('b', {}, 'An auditor sees it working: '), control.evidence_of_operation) : null)),
                  h('td', {}, h('span', { class: 'tier-dots', 'aria-label': `Applies at ${control.tiers.join(', ')}` }, tiers.map((tier) => h('i', { class: `${control.tiers.includes(tier.id) ? 'on' : ''}${tier.current ? ' current' : ''}` }, tier.id)))),
                  h('td', {}, h('span', { class: 'tag' }, control.enforced_by?.kind), h('div', { class: 'id small' }, control.enforced_by?.where)),
                  h('td', { class: 'small' }, (control.refs || []).length ? control.refs.map((ref) => h('div', {}, h('span', { class: 'id' }, ref.id), ref.title ? ` ${ref.title}` : h('span', { style: 'color:var(--bad-ink)' }, ' (not in the library)'))) : none()),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'empty' }, 'No controls yet: qms/controls.json is empty or missing.')
    const references = STATE.references || []
    const allClauses = references.flatMap((reference) => reference.clauses || [])
    const countBy = (status) => allClauses.filter((clause) => clause.verification?.status === status).length
    const statuses = [['human-verified', 'var(--good)'], ['web-checked', 'var(--accent)'], ['unverified', 'var(--warn)']]
    const refMeter = allClauses.length ? h('div', { style: 'display:grid;gap:6px;max-width:560px;margin-bottom:10px' }, h('div', { class: 'meter', role: 'img', 'aria-label': statuses.map(([status]) => `${countBy(status)} ${status}`).join(', ') }, statuses.map(([status, color]) => (countBy(status) ? h('i', { style: `width:${(countBy(status) / allClauses.length) * PERCENT}%;background:${color}` }) : null))), h('div', { class: 'legend' }, statuses.map(([status, color]) => h('span', {}, h('i', { style: `background:${color}` }), `${countBy(status)} ${status}`)))) : null
    const refList = references.length
      ? references.map((reference) =>
          h(
            'details',
            { class: 'panel', style: 'margin-bottom:8px' },
            h('summary', { class: 'panel-pad', style: 'cursor:pointer' }, h('b', {}, reference.short), ` ${reference.title} (${reference.edition}) `, pill(reference.status === 'current' ? 'plain' : 'unverified', reference.status), h('span', { class: 'small muted' }, ` ${plural((reference.clauses || []).length, 'clause')}, ${reference.publisher}`)),
            h('div', { class: 'table-wrap', style: 'border:0;border-top:1px solid var(--rule);border-radius:0' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Clause'), h('th', {}, 'Verification'), h('th', {}, 'Used by'))), h('tbody', {}, (reference.clauses || []).map(clauseRow)))),
          ),
        )
      : h('p', { class: 'empty' }, 'The reference library is empty (qms/references/).')
    return [
      viewHead(view),
      h('p', { class: 'lede' }, `This project is tier ${project.tier}, ${project.tier_name}: ${project.tier_summary || ''} The source of every cell below is qms/taxonomy.json.`),
      h('h3', { style: 'margin-top:8px' }, 'Tiers by gates'),
      matrix,
      h('h3', {}, 'Classification'),
      h('p', { class: 'lede' }, 'The tier is the highest floor of the type and every answer. A project may choose a higher tier, never a lower one.'),
      classification,
      h('h3', {}, 'Controls'),
      h('div', { class: 'chips', style: 'margin-bottom:8px' }, h('button', { type: 'button', class: 'chip', 'aria-pressed': String(controlsApplyOnly), onclick: () => { controlsApplyOnly = !controlsApplyOnly; render() } }, `Only controls that apply at ${project.tier}`)),
      controlTable,
      h('h3', {}, 'References'),
      h('p', { class: 'lede' }, 'Pointers into standards, clause by clause. refs verify, which needs a human at a terminal, marks a clause human-verified. The mark is an edit to a library file, not a signature, and verify does not check it (SOP-007).'),
      refMeter,
      refList,
    ]
  }

  // ---------------------------------------------------------------------------------------------------------
  // Human record

  function viewHuman(view, param) {
    const records = STATE.human?.records || []
    const out = [viewHead(view)]
    if (!records.length) {
      out.push(h('p', { class: 'empty' }, 'Nothing recorded yet. Open a record with ./franken human new, then add what was said word for word.'))
      return out
    }
    out.push(h('p', { class: 'lede' }, `${STATE.human.totals.attested} of ${plural(STATE.human.totals.statements, 'statement')} attested. A statement someone else wrote down counts as attested only after a registered signer signs for it. The engine does not check that the signer is the person who said it (SOP-009).`))
    for (const record of records) {
      const pending = (record.statements || []).filter((statement) => !statement.attested && !statement.withdrawn).length
      out.push(
        h(
          'section',
          { class: 'section', id: `record-${record.id}` },
          h('h3', {}, h('span', { class: 'id' }, record.id), ` ${record.title}`),
          h('p', { class: 'small muted' }, `${record.kind}${record.occurred_at ? `, ${record.occurred_at}` : ''}${(record.participants || []).length ? `, with ${record.participants.join(', ')}` : ''}. Opened by ${record.opened_by}.${record.note ? ` ${record.note}` : ''}`),
          pending ? h('div', { style: 'max-width:560px;margin-bottom:10px' }, h('p', { class: 'small', style: 'margin:0 0 4px' }, h('b', {}, plural(pending, 'statement')), ' not attested. A registered signer attests them; the engine does not check that the signer is the speaker (SOP-009):'), command(`./franken human attest ${record.id}`, 'attest')) : null,
          h(
            'div',
            { class: 'table-wrap' },
            h(
              'table',
              {},
              h('thead', {}, h('tr', {}, h('th', {}, 'Statement'), h('th', {}, 'Said by'), h('th', {}, 'Attested'), h('th', {}, 'Cited by'))),
              h(
                'tbody',
                {},
                (record.statements || []).map((statement) => {
                  const cited = IX.citedBy.get(statement.id) || []
                  return h(
                    'tr',
                    { style: statement.withdrawn ? 'opacity:.55' : null },
                    h('td', {}, h('span', { class: 'id' }, statement.id), ' ', h('span', { class: 'tag' }, statement.kind), statement.lang ? [' ', h('span', { class: 'tag' }, statement.lang)] : null, h('blockquote', { style: `margin-top:6px;${statement.withdrawn ? 'text-decoration:line-through' : ''}` }, statement.text), statement.withdrawn ? h('span', { class: 'sub' }, 'Withdrawn: kept in the record, no longer counts.') : null),
                    h('td', { class: 'small' }, statement.speaker, statement.at ? h('span', { class: 'sub' }, `at ${statement.at}`) : null, h('span', { class: 'sub' }, `${statement.origin}, recorded by ${statement.recorded_by}`)),
                    h('td', { class: 'small' }, statement.attested ? [pill('done', 'attested'), h('span', { class: 'sub' }, `${statement.attested_by}, ${fmtDate(statement.attested_at)}`)] : pill('unverified', 'not attested')),
                    h('td', { class: 'small' }, cited.length ? cited.map((row) => h('div', {}, h('span', { class: 'id' }, row.requirement), ' in ', changeLink(row.change))) : statement.kind === 'directive' && !statement.withdrawn ? h('b', { style: 'color:var(--bad-ink)' }, 'nothing yet') : none()),
                  )
                }),
              ),
            ),
          ),
        ),
      )
    }
    if (param) requestAnimationFrame(() => document.getElementById(`record-${param}`)?.scrollIntoView({ block: 'start' }))
    return out
  }

  // ---------------------------------------------------------------------------------------------------------
  // Routing and rendering

  // An address that names no view (#main from an in-page link, a typo) keeps the view the user is on. Only the
  // first load, with nothing on screen yet, falls back to the Inbox.
  let current = null
  function route() {
    let parts
    try {
      parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent)
    } catch {
      parts = []
    }
    const known = VIEWS.some((item) => item.id === parts[0])
    if (!known && current && location.hash) return current
    current = known ? { view: parts[0], param: parts[1] || null } : { view: 'inbox', param: null }
    return current
  }

  let lastRoute = ''
  function render() {
    const { view, param } = route()
    const key = `${view}/${param || ''}`
    const changedRoute = key !== lastRoute
    lastRoute = key
    renderNav(view)
    const main = document.getElementById('main')
    const def = VIEWS.find((item) => item.id === view)
    const scroll = window.scrollY
    let content
    try {
      if (view === 'changes' && param) content = viewChange(param)
      else if (view === 'inbox') content = viewInbox(def)
      else if (view === 'changes') content = viewChanges(def)
      else if (view === 'trace') content = viewTrace(def)
      else if (view === 'audit') content = viewAudit(def)
      else if (view === 'allocation') content = viewAllocation(def)
      else if (view === 'org') content = viewOrg(def)
      else if (view === 'workflows') content = viewWorkflows(def, param)
      else if (view === 'taxonomy') content = viewTaxonomy(def)
      else content = viewHuman(def, param)
    } catch (error) {
      content = h('div', { class: 'notice bad' }, `This view failed to draw: ${error.message}. The state may come from a different engine version; run ./franken dashboard again.`)
      console.error(error)
    }
    main.replaceChildren(...[].concat(content).flat(Infinity).filter(Boolean))
    // The workflow side panel marks problems on step cards, which only exist once the view is in the page.
    if (view === 'workflows' && live.name && drafts.has(live.name)) refreshWorkflow(live.name)
    document.title = `${def.label}: ${STATE.project?.title || STATE.project?.name || 'control room'}`
    if (focusAfterRender) {
      // A list of selectors means "the first one that can take focus": a moved step's button may now be disabled.
      // A selector that still fails to parse must not end render() early: focus then simply stays where it is.
      const find = (selector) => {
        try {
          return main.querySelector(selector)
        } catch {
          return null
        }
      }
      const target = [].concat(focusAfterRender).map(find).find((el) => el && !el.disabled)
      focusAfterRender = null
      if (target) target.focus()
    } else if (changedRoute) {
      window.scrollTo(0, 0)
      if (render.booted) document.getElementById('view-title')?.focus({ preventScroll: true })
    } else window.scrollTo(0, scroll)
    render.booted = true
  }

  async function reloadState({ quiet = false } = {}) {
    if (!LIVE) return
    const result = await api('GET', '/api/state')
    if (!result.ok) {
      toast(result.data?.message || 'Could not reload the state.')
      return
    }
    STATE = result.data
    indexState()
    syncDrafts()
    renderIntegrity()
    if (!quiet) {
      render()
      toast('State reloaded from the records.')
    }
  }

  let resizeTimer = null
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      if (route().view === 'allocation') render()
    }, RESIZE_DEBOUNCE_MS)
  })
  // Skip to content moves focus to the main region and leaves the address, and so the view, alone.
  document.querySelector('a.skip')?.addEventListener('click', (event) => {
    event.preventDefault()
    document.getElementById('main')?.focus()
  })
  window.addEventListener('hashchange', () => {
    openInsert = null
    render()
  })
  window.addEventListener('beforeunload', (event) => {
    if ([...drafts.keys()].some(isDirty)) {
      event.preventDefault()
      event.returnValue = ''
    }
  })

  applyTheme(storage.get(THEME_KEY))
  indexState()
  syncDrafts()
  renderIntegrity()
  render()
})()
