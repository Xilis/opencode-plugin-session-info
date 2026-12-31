const activity = require("./activity")
const pageSize = 100
// Leave space in Rune's 64-entry cache for other surfaces and route changes.
const readLimit = 48
const generic = /^(?:(?:new|child|untitled) session(?: - \d{4}-\d\d-\d\dT[\d:.]+Z)?|subagent|code mode(?: agent)?)$/i
const reminder = "You ended without calling structured_output. Call it now with your result, and do nothing else."

function label(value) {
  return typeof value === "string" ? value.trim() : ""
}

function assignment(messages) {
  if (!messages?.length) return {}
  const first = messages[0].text || ""
  const codeMode = first.startsWith("You are a subagent started by a Code Mode script.")
  const task = codeMode
    ? first.split("\nTask:\n")[1]
    : first.replace(/^You are a subagent spawned by another session\.\s*/, "")
  const line = label(task).split("\n", 1)[0]
  let count = 0
  let latest = -1
  for (const message of messages) {
    if (message.type !== "user") continue
    latest = Math.max(latest, message.time?.created ?? -1)
    if (codeMode && count && (message.text === first || message.text === reminder)) continue
    count++
  }
  // The API sets both cursors even for a single message.
  return {
    codeMode, latest,
    prompt: line.length > 100 ? `${line.slice(0, 99)}…` : line,
    handoffs: messages.length < pageSize && count ? count : undefined,
  }
}

function tokens(usage) {
  if (!usage) return
  const { input, output, reasoning } = usage
  const cacheRead = usage.cache?.read ?? usage.cacheRead
  const cacheWrite = usage.cache?.write ?? usage.cacheWrite
  const total = input + output + reasoning + cacheRead + cacheWrite
  if (Number.isFinite(total)) return { input, output, reasoning, cacheRead, cacheWrite, total }
}

/** @param {WindowContext} ctx */
function createFamily(ctx) {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Models = ctx.GetService("Models")
  const header = ctx.CreateSignal()
  const panel = ctx.CreateSignal()
  const signals = new Map()
  const revisions = new Map()
  let view
  let epoch = 0
  let sequence = 0

  // Desktop retains signals for the window. Its default scope follows the
  // active server locally and stays on the originating server for remote copies.
  function sessionEvent(name) {
    if (!signals.has(name)) signals.set(name, Server.OnEvent(`session.${name}`))
    return signals.get(name)
  }

  function edit(id) {
    if (!revisions.has(id)) revisions.set(id, {})
    return revisions.get(id)
  }

  function observe(server, id, value) {
    if (server === view?.server && view.panel?.has(id) && activity.observe(edit(id), value)) panel.Fire()
  }

  function update({ type, serverId, data }) {
    const id = data?.sessionID
    if (!id || !view || serverId !== view.server) return
    const created = type === "session.created"
    const target = created && data.parentID ? data.parentID : id
    const execution = type.startsWith("session.execution.")
    const lifecycle = created || execution || type === "session.deleted"
    // The header shows the current session's metrics and a running worker count.
    const inHeader = id === view.id || (lifecycle && (target === view.id || view.header?.has(target)))
    const inPanel = view.panel?.has(target)
    if (!inHeader && !inPanel) return

    const entry = edit(id)
    const advanced = activity.record(entry, type, data)
    if (created) {
      entry.deleted = false
      if (inHeader) view.header?.add(id)
      if (inPanel && data.parentID) {
        edit(data.parentID).children = ++sequence
        view.panel.add(id)
      }
    } else if (type === "session.deleted") {
      entry.deleted = true
      entry.summary = undefined
    } else if (type === "session.usage.updated") {
      entry.usage = { cost: data.cost, tokens: data.tokens }
    } else if (type === "session.inbox.delivered") {
      entry.users = ++sequence
    } else if (type.startsWith("session.step.") || type.startsWith("session.shell.")) {
      if (!advanced) return
    } else {
      entry.detail = ++sequence
      if (execution) entry.running = type === "session.execution.started"
      if (type === "session.revert.committed") {
        entry.users = sequence
        entry.usage = undefined
        entry.summary = undefined
      }
    }
    if (lifecycle) view.active = ++sequence
    if (inHeader) header.Fire()
    if (inPanel) panel.Fire()
  }

  for (const name of [
    "created", "deleted", "usage.updated", "execution.", "inbox.delivered", "revert.committed",
    "renamed", "model.selected", "agent.selected", "metadata.updated",
    "step.started", "step.first-token", "step.streamed", "shell.",
  ]) sessionEvent(name).Connect(update)

  function retry() {
    epoch++
    header.Fire()
    panel.Fire()
  }

  Server.Connected.Connect((up) => {
    if (!up || !view) return
    reset()
    retry()
  })

  function close() {
    if (!view?.panel) return
    view.panel = undefined
    for (const id of revisions.keys()) {
      if (id !== view.id) revisions.delete(id)
    }
  }

  function reset() {
    view = undefined
    revisions.clear()
  }

  function read(server, id, expanded) {
    if (view?.server !== server || view.id !== id) {
      reset()
      view = { server, id }
      epoch++
    } else if (expanded && !view.panel) {
      epoch++
    }
    if (expanded) panel.Version()
    else header.Version()
    const state = { rows: [], loading: false, error: undefined, retryable: false }
    const revision = (key) => revisions.get(key) || {}
    const path = (key) => `/api/session/${Server.EncodeUri(key)}`
    let pending = 0
    let remaining = readLimit

    function failed() {
      state.error = "Some session details could not be refreshed."
      state.retryable = true
    }

    // Charge warm and cold reads alike so a redraw never expands the budget.
    function get(url, version) {
      if (!remaining) {
        state.error = "Large family: some sessions or details may be missing."
        state.retryable = false
        return
      }
      if (pending >= 6) return
      remaining--
      const result = Server.Resource(url, `${epoch}:${version || 0}`, false, { server })
      if (result.status === "loading") {
        pending++
        state.loading = true
      }
      if (result.status === "error") failed()
      // Rune attaches the last successful JSON even during refresh or failure.
      return result
    }

    // Rune's root cost includes descendants; only a raw summary has the
    // session's own cost, cumulative tokens and execution timestamps.
    const host = new Map()
    const raw = new Map()
    const ancestors = new Set()
    let root = id
    while (true) {
      ancestors.add(root)
      const session = Sessions.Get(root, server)
      if (session) host.set(root, session)
      if (root === id || (expanded && (!session?.parentId || revision(root).detail))) {
        const info = get(path(root), revision(root).detail)?.json?.data
        if (info?.id === root) raw.set(root, info)
      }
      const parent = raw.get(root)?.parentID || session?.parentId
      if (!parent || (!expanded && !session) || ancestors.has(parent)) break
      root = parent
    }

    // Rune's busy flag covers the whole subtree. Only /active distinguishes
    // a running parent from one that just has a running child.
    const busyTree = host.get(root)?.busy
    if (busyTree && !view.busy) view.active = ++sequence
    view.busy = busyTree
    const active = busyTree ? get("/api/session/active", view.active) : undefined
    const direct = active?.json?.data
    const known = expanded ? view.panel : view.header
    if (expanded || busyTree) {
      // List watches every session. Use it for discovery, then depend only on
      // this family. Creation events and child pages supply new IDs.
      if (known?.has(root)) {
        for (const key of known) {
          if (host.has(key)) continue
          const session = Sessions.Get(key, server)
          if (session) host.set(key, session)
        }
      } else {
        for (const session of Sessions.List({ server })) host.set(session.id, session)
      }
    }
    const children = new Map()
    function link(parent, child) {
      if (!parent || revision(child).deleted) return
      if (!children.has(parent)) children.set(parent, new Set())
      children.get(parent).add(child)
    }
    for (const session of host.values()) link(session.parentId, session.id)
    for (const info of raw.values()) link(info.parentID, info.id)

    // The list endpoint filters direct children, independent of worktree.
    // A short page ends the walk even though the server still supplies next.
    function listChildren(key, version) {
      let url = `/api/session?parentID=${Server.EncodeUri(key)}&limit=${pageSize}`
      for (let page = 0; page < 4; page++) {
        const result = get(url, version)?.json
        if (!Array.isArray(result?.data)) return
        for (const item of result.data) {
          if (item.parentID !== key) continue
          link(key, item.id)
          if (!raw.has(item.id)) raw.set(item.id, item)
        }
        if (result.data.length < pageSize || !result.cursor?.next) return
        url = `/api/session?cursor=${Server.EncodeUri(result.cursor.next)}&limit=${pageSize}`
      }
      state.error = "Some child sessions may be outside the page limit."
      state.retryable = false
    }

    // Discover the tree before spending any spare reads on user messages.
    const visited = new Set()
    function discover(key) {
      if (visited.has(key) || revision(key).deleted) return
      visited.add(key)
      const rev = revision(key)
      listChildren(key, rev.children)
      if (!ancestors.has(key) && (rev.detail || (!raw.has(key) && !state.loading))) {
        const detail = get(path(key), rev.detail)?.json?.data
        if (detail?.id === key) raw.set(key, detail)
      }
      for (const child of children.get(key) || []) discover(child)
    }
    if (expanded) discover(root)

    // Keep only the derived fields. An evicted message page must not trigger
    // another GET until delivery, revert, reconnect or an explicit retry.
    let slots = state.loading ? 0 : remaining
    function summary(key, rev) {
      const previous = rev.summary?.epoch === epoch ? rev.summary : undefined
      if (!expanded) return previous?.hint || {}
      const available = slots-- > 0
      if (previous && previous.users === rev.users) {
        if (previous.failed) failed()
        return previous.hint
      }
      if (!available) {
        if (!state.loading) state.partial = true
        return previous?.hint || {}
      }
      const result = get(`${path(key)}/message?type=user&order=asc&limit=${pageSize}`, rev.users)
      if (!result || result.status === "loading") return previous?.hint || {}
      const hint = result.status === "ready" ? assignment(result.json?.data) : previous?.hint || {}
      edit(key).summary = { epoch, users: rev.users, hint, failed: result.status === "error" }
      return hint
    }

    const seen = new Set()
    function collect(key, depth) {
      if (seen.has(key) || revision(key).deleted) return
      seen.add(key)
      const rev = revision(key)
      const info = raw.get(key)
      const session = host.get(key)
      if (!info && !session) return
      const parentID = info?.parentID || session?.parentId
      const hint = parentID ? summary(key, rev) : {}
      const agent = label(info?.agent) || label(session?.agent)
      const title = label(info?.title) || label(session?.title)
      const fallback = !title || generic.test(title) || (parentID && title.toLowerCase() === agent?.toLowerCase())
      const meta = info?.metadata
      const task = label(meta?.label) || label(meta?.description) || hint.prompt
      const model = info?.model?.id || session?.modelId || session?.usageModelId
      const variant = info?.model ? info.model.variant : session?.variant
      const provider = info?.model?.providerID || session?.providerId || session?.usageProviderId
      const modelName = expanded && provider ? `${provider}/${model}` : model
      const cost = rev.usage?.cost ?? info?.cost
      const time = info?.time
      const listed = direct?.[key]?.type === "running"
      const busy = session?.busy !== false && time?.busy > (time?.idle ?? -1)
      const running = direct && active.status === "ready" ? listed : rev.running ?? (direct ? listed : busy)
      const status = session?.status
      const waiting = status === "waiting-permission" || status === "waiting-question"
      // Work inherited by a fork may be older than the fork itself.
      const work = Math.max(session?.usageCreated ?? -1, hint.latest ?? -1)
      const clock = time?.busy == null && time?.idle == null && work >= 0
        ? { id: key, usageCreated: work }
        : info || session
      const group = []
      const row = {
        id: key, parentID, depth,
        title: (fallback && task) || title || (parentID ? "Child session" : "New session"),
        role: parentID ? agent || "Child" : "Main",
        origin: parentID && (hint.codeMode || meta?.codemodeAgent?.childID === key) ? "Code Mode" : undefined,
        model: model && (variant && variant !== "default" ? `${modelName} · ${variant}` : modelName),
        created: time?.created ?? session?.created,
        updated: Math.max(activity.time(clock, rev.latest), work),
        cost: Number.isFinite(cost) ? cost : undefined,
        tokens: tokens(rev.usage?.tokens ?? info?.tokens),
        handoffs: hint.handoffs,
        running,
        status: waiting ? status : running ? "running" : status === "error" ? "failed" : info?.outcome || "idle",
      }
      if (key === id && session?.usage && session.usageProviderId && session.usageModelId) {
        const limit = Models.Get(session.usageProviderId, session.usageModelId)?.contextLimit
        const used = tokens(session.usage)?.total
        if (limit > 0 && used != null) row.context = { used, limit }
      }
      for (const child of children.get(key) || []) {
        const branch = collect(child, depth + 1)
        if (branch) group.push(branch)
      }
      group.sort((a, b) => b.row.updated - a.row.updated || (a.row.id < b.row.id ? -1 : 1))
      return { row, group }
    }

    function append(branch) {
      state.rows.push(branch.row)
      for (const child of branch.group) append(child)
    }
    const tree = collect(root, 0)
    if (tree) append(tree)
    else if (id !== root) {
      const current = collect(id, 0)
      if (current) append(current)
    }
    const rows = state.rows
    if (expanded && rows.length > 1 && !rows[0].parentID && !state.loading && !state.error &&
        rows.every((row) => row.cost != null)) {
      rows[0].treeCost = rows.reduce((sum, row) => sum + row.cost, 0)
    }
    for (const key of ancestors) seen.add(key)
    // Creation can precede both the host index and the updated children page.
    for (const key of known || []) {
      if (!revision(key).deleted && (state.loading || !host.has(key))) seen.add(key)
    }
    if (expanded) view.panel = seen
    else view.header = busyTree ? seen : undefined
    return state
  }

  return { read, retry, close, reset, sessionEvent, observe }
}

module.exports = { createFamily }
