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
function createFamily(ctx, activity) {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Models = ctx.GetService("Models")
  const revisions = new Map()
  const summaries = new Map()
  let epoch = 0
  let sequence = 0
  let busy = false
  let activeVersion = 0
  let runningFamily
  const parents = new Map()

  function edit(server, id) {
    const key = `${server}\n${id}`
    const entry = revisions.get(key) || {}
    revisions.delete(key)
    revisions.set(key, entry)
    if (revisions.size > 1024) revisions.delete(revisions.keys().next().value)
    return entry
  }

  function update({ type, serverId, data }) {
    if (!data?.sessionID) return
    const entry = edit(serverId, data.sessionID)
    if (type === "session.created") {
      entry.deleted = false
      if (data.parentID) {
        entry.parent = data.parentID
        edit(serverId, data.parentID).children = ++sequence
      }
    } else if (type === "session.deleted") {
      entry.deleted = true
      // Deletes omit parentID. Refresh just the page set that contained this
      // worker, keeping the tombstone while Rune returns a stale body.
      const parent = parents.get(data.sessionID) || entry.parent
      if (parent) edit(serverId, parent).children = ++sequence
      summaries.delete(`${serverId}\n${data.sessionID}`)
    } else if (type === "session.usage.updated") {
      // The event already carries cumulative, per-session spend and usage.
      entry.usage = { epoch, cost: data.cost, tokens: data.tokens }
    } else if (type === "session.inbox.delivered") {
      entry.users = ++sequence
    } else {
      entry.detail = ++sequence
      if (type.startsWith("session.execution.")) entry.running = type === "session.execution.started"
      if (type === "session.revert.committed") {
        entry.users = sequence
        entry.usage = undefined
        summaries.delete(`${serverId}\n${data.sessionID}`)
      }
    }
    const lifecycle = type.startsWith("session.execution.") || type === "session.deleted" || type === "session.created"
    if (lifecycle) activeVersion = ++sequence
    activity.invalidate(data.sessionID, lifecycle)
  }

  for (const name of [
    "created", "deleted", "usage.updated", "execution.", "inbox.delivered", "revert.committed",
    "renamed", "model.selected", "agent.selected", "metadata.updated",
  ]) activity.sessionEvent(name).Connect(update)

  function retry() {
    epoch++
    runningFamily = undefined
    activity.invalidate()
  }

  // Events may have been missed while the panel or connection was inactive.
  function reset(panelOnly = false) {
    // The header can keep observing the current session while the panel is
    // hidden. Its usage survives stale bodies until a fresh response arrives.
    const current = activity.reset(panelOnly)
    const key = current && `${current.server}\n${current.id}`
    const usage = revisions.get(key)?.usage
    revisions.clear()
    if (usage) revisions.set(key, { usage })
    summaries.clear()
    parents.clear()
    runningFamily = undefined
    busy = false
    epoch++
  }

  function resume({ panelOnly = false } = {}) {
    reset(panelOnly)
    activity.invalidate()
  }

  Server.Connected.Connect((up) => {
    if (up && activity.watching()) resume()
  })

  function read(server, id, expanded) {
    if (activity.watch(server, id, expanded)) reset()
    activity.version()
    const state = { rows: [], tree: undefined, loading: false, partial: false, error: undefined, retryable: false }
    const revision = (key) => revisions.get(`${server}\n${key}`) || {}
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
        state.error ??= "Large family: some sessions or details may be missing."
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
    function remember(info, result, fromDetail) {
      // Prefer a fresh response from either endpoint. At equal freshness
      // the session's own detail takes precedence over a list entry.
      const ready = result.status === "ready"
      const previous = raw.get(info.id)
      if (previous?.ready && !ready) return
      if (!fromDetail && previous?.ready === ready) return
      // Loading and failed reads may still carry the pre-Retry body. A
      // successful refresh supersedes only events from before that Retry.
      const rev = revision(info.id)
      if (ready && rev.usage?.epoch < epoch) rev.usage = undefined
      raw.set(info.id, { info, ready })
    }

    function detail(key) {
      const result = get(path(key), revision(key).detail)
      const info = result?.json?.data
      if (info?.id === key) remember(info, result, true)
    }

    const ancestors = new Set()
    let root = id
    while (true) {
      ancestors.add(root)
      const session = Sessions.Get(root, server)
      if (session) host.set(root, session)
      if (root === id || (expanded && (!session?.parentId || revision(root).detail))) detail(root)
      const parent = raw.get(root)?.info.parentID || session?.parentId
      if (!parent || (!expanded && !session) || ancestors.has(parent)) break
      root = parent
    }

    // Rune's busy flag covers the whole subtree. Only /active distinguishes
    // a running parent from one that just has a running child.
    const busyTree = host.get(root)?.busy
    if (busyTree && !busy) activeVersion = ++sequence
    busy = busyTree
    const active = busyTree ? get("/api/session/active", activeVersion) : undefined
    const direct = active?.json?.data
    let cacheHeader = false
    if (!expanded && direct) {
      // Resolve ancestry once per active response. Later header redraws only
      // subscribe to this family. Retry IDs the host hasn't indexed yet.
      const known = runningFamily?.root === root && runningFamily.version === activeVersion
      cacheHeader = !known && active.status === "ready"
      for (let key of known ? runningFamily.ids : Object.keys(direct)) {
        while (key && !host.has(key)) {
          const session = Sessions.Get(key, server)
          if (!session) {
            cacheHeader = false
            break
          }
          host.set(key, session)
          key = session.parentId
        }
      }
    }
    const children = new Map()
    if (expanded) parents.clear()
    function link(parent, child) {
      if (!parent || revision(child).deleted) return
      if (expanded) parents.set(child, parent)
      if (!children.has(parent)) children.set(parent, new Set())
      children.get(parent).add(child)
    }
    for (const session of host.values()) link(session.parentId, session.id)
    for (const { info } of raw.values()) link(info.parentID, info.id)

    // The list endpoint filters direct children, independent of worktree.
    // A short page ends the walk even though the server still supplies next.
    function listChildren(key, version) {
      let url = `/api/session?parentID=${Server.EncodeUri(key)}&limit=${pageSize}`
      for (let page = 0; page < 4; page++) {
        const result = get(url, version)
        const pageData = result?.json
        if (!Array.isArray(pageData?.data)) return
        for (const item of pageData.data) {
          if (item.parentID !== key) continue
          link(key, item.id)
          remember(item, result, false)
        }
        if (pageData.data.length < pageSize || !pageData.cursor?.next) return
        url = `/api/session?cursor=${Server.EncodeUri(pageData.cursor.next)}&limit=${pageSize}`
      }
      state.error ??= "Some child sessions may be outside the page limit."
    }

    // Discover the tree before spending any spare reads on user messages.
    const visited = new Set()
    function discover(key) {
      if (visited.has(key) || revision(key).deleted) return
      visited.add(key)
      const rev = revision(key)
      listChildren(key, rev.children)
      if (!ancestors.has(key) && rev.detail) detail(key)
      for (const child of children.get(key) || []) discover(child)
    }
    if (expanded) {
      discover(root)
      // Join indexed workers after discovery so provisional rows cost no
      // extra child pages. Never enumerate the server's other sessions.
      for (const key of activity.pendingMembers(state.loading)) {
        if (ancestors.has(key) || raw.has(key) || revision(key).deleted) continue
        const session = Sessions.Get(key, server)
        if (!session) continue
        host.set(key, session)
        link(session.parentId, key)
      }
    }
    for (const key of ancestors) activity.include(key)

    // Keep only the derived fields. An evicted message page must not trigger
    // another GET until delivery, revert, reconnect or an explicit retry.
    let slots = state.loading ? 0 : remaining
    function summary(key, users) {
      const cacheKey = `${server}\n${key}`
      const previous = summaries.get(cacheKey)
      const version = `${epoch}:${users || 0}`
      const available = slots-- > 0
      if (previous?.version === version) {
        if (previous.failed) failed()
        return previous.hint
      }
      if (!available) {
        if (!state.loading) state.partial = true
        return state.loading ? previous?.hint || {} : {}
      }
      const result = get(`${path(key)}/message?type=user&order=asc&limit=${pageSize}`, users)
      if (!result || result.status === "loading") return previous?.hint || {}
      const hint = result.status === "ready" ? assignment(result.json?.data) : previous?.hint || {}
      summaries.delete(cacheKey)
      summaries.set(cacheKey, { version, hint, failed: result.status === "error" })
      if (summaries.size > 128) summaries.delete(summaries.keys().next().value)
      return hint
    }

    const seen = new Set()
    function collect(key, depth) {
      if (seen.has(key) || revision(key).deleted) return
      seen.add(key)
      const rev = revision(key)
      const info = raw.get(key)?.info
      // Parent-filtered pages discover siblings. Read native status only
      // for those rows; listing the host index subscribes to every session.
      const session = expanded && !ancestors.has(key) && !host.has(key) ? Sessions.Get(key, server) : host.get(key)
      if (!info && !session) return
      activity.include(key)
      const parentID = info?.parentID || session?.parentId
      const time = info?.time
      // A fork's inherited prompts aren't assignments. Only read them if
      // they may be the sole activity clock, or a new message was delivered.
      const needsUsers = !info?.fork || rev.users || (time?.busy == null && time?.idle == null && session?.usageCreated == null)
      const evidence = expanded && parentID && needsUsers
        ? summary(key, rev.users)
        : summaries.get(`${server}\n${key}`)?.hint || {}
      const hint = info?.fork ? {} : evidence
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
      const listed = direct?.[key]?.type === "running"
      const busy = session?.busy !== false && time?.busy > (time?.idle ?? -1)
      const running = direct && active.status === "ready" ? listed : rev.running ?? (direct ? listed : busy)
      const status = session?.status
      const waiting = status === "waiting-permission" || status === "waiting-question"
      // Work inherited by a fork may be older than the fork itself.
      const work = Math.max(session?.usageCreated ?? -1, evidence.latest ?? -1)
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
        updated: Math.max(activity.time(server, clock), work),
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
    const tree = collect(root, 0) || (id !== root ? collect(id, 0) : undefined)
    if (expanded) state.tree = tree
    else if (cacheHeader) runningFamily = { root, version: activeVersion, ids: seen }
    if (tree) append(tree)
    const rows = state.rows
    if (expanded && rows.length > 1 && !rows[0].parentID && !state.loading && !state.error &&
        rows.every((row) => row.cost != null)) {
      rows[0].treeCost = rows.reduce((sum, row) => sum + row.cost, 0)
    }
    return state
  }

  return { read, retry, resume }
}

module.exports = { createFamily }
