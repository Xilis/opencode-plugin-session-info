const limit = 1024

function stamp(value) {
  return Number.isFinite(value) && value >= 0 ? value : -1
}

// A fork can contain work older than its creation.
function persistedTime(time, observed = -1) {
  const latest = Math.max(observed, stamp(time?.busy), stamp(time?.idle))
  return latest >= 0 ? latest : Math.max(0, stamp(time?.created))
}

function messageTime(message) {
  const time = message?.time
  let latest = stamp(time?.created)
  switch (message?.type) {
    case "user":
    case "idle":
    case "compaction":
      break
    case "shell":
      latest = Math.max(latest, stamp(time?.completed))
      break
    case "assistant":
      latest = Math.max(latest, stamp(time?.firstToken), stamp(time?.streamed), stamp(time?.completed))
      // A tool can finish after the step streamed. Only read the part's own clock.
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part?.type !== "tool" && part?.type !== "reasoning") continue
        latest = Math.max(latest, stamp(part.time?.created), stamp(part.time?.completed))
        if (part.type === "tool") latest = Math.max(latest, stamp(part.time?.ran))
      }
      break
    default:
      return undefined
  }
  return latest >= 0 ? latest : undefined
}

function key(server, id) {
  return `${server}\0${id}`
}

/** @param {WindowContext} ctx */
function createActivity(ctx) {
  const clocks = new Map()
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")

  // Each surface consumes its own pending redraw. A header read must neither
  // acknowledge the panel's changes nor replace the workers it watches.
  const header = { changed: ctx.CreateSignal(), dirty: false }
  const panel = { changed: ctx.CreateSignal(), dirty: false }
  let current = header

  function wake(view) {
    if (view.dirty) return
    view.dirty = true
    view.changed.Fire()
  }

  function invalidate(id, lifecycle = false) {
    if (focus?.panel) wake(panel)
    if (focus?.header && (!id || id === focus.id || lifecycle)) wake(header)
  }

  function version() {
    current.dirty = false
    return current.changed.Version()
  }

  // Rune pins each OnEvent signal until disposal. Register each prefix once,
  // on first demand. The default scope follows the active server (or remote origin).
  const events = new Map()
  let focus

  function member(id) {
    return focus.header?.has(id) || focus.panel?.has(id) || focus.pending.has(id)
  }

  function interested(event) {
    if (!focus || event.serverId !== focus.server) return false
    let id = event.data?.sessionID
    if (!id) return false
    if (event.type === "session.created") {
      if (!member(id) && !member(event.data.parentID)) return false
      // The next render can still see the old child page. Keep accepting
      // usage and execution events until discovery catches up.
      focus.pending.add(id)
      if (focus.pending.size > limit) focus.pending.delete(focus.pending.values().next().value)
      return true
    }
    if (member(id)) {
      if (event.type === "session.deleted") {
        focus.pending.delete(id)
        focus.panel?.delete(id)
        focus.header?.delete(id)
        return true
      }
      return id === focus.id || focus.panel?.has(id) || (focus.panel && focus.pending.has(id)) ||
        event.type.startsWith("session.execution.")
    }
    if (event.type !== "session.execution.started") return false

    // An idle sibling can start while the root is already busy. Check only
    // Desktop's session index; the next family read decides which IDs to keep.
    const seen = new Set()
    while (id && !seen.has(id)) {
      seen.add(id)
      id = Sessions.Get(id, focus.server)?.parentId
      if (member(id)) return true
    }
    return false
  }

  function sync(name, entry) {
    if (!focus || !entry.listeners.size) {
      entry.connection?.Disconnect()
      entry.connection = undefined
    } else if (!entry.connection) {
      entry.signal ??= Server.OnEvent(`session.${name}`)
      entry.connection = entry.signal.Connect((event) => {
        if (!interested(event)) return
        for (const listener of entry.listeners) listener(event)
      })
    }
  }

  function sessionEvent(name) {
    let entry = events.get(name)
    if (!entry) {
      entry = { listeners: new Set() }
      events.set(name, entry)
    }
    return {
      Connect(fn) {
        entry.listeners.add(fn)
        sync(name, entry)
        return {
          Disconnect() {
            entry.listeners.delete(fn)
            sync(name, entry)
          },
        }
      },
    }
  }

  function watch(server, id, expanded) {
    const start = !focus
    const sameServer = !start && focus.server === server
    const sameSession = sameServer && focus.id === id
    // Only the open panel observes a worker's usage and assignment. Its
    // evidence remains valid when navigating directly to that worker.
    const stale = sameSession ? focus.closed && (expanded || !focus.header) : !sameServer || !focus.panel?.has(id)
    if (!sameSession) focus = { server, id, pending: new Set() }
    current = expanded ? panel : header
    if (expanded) focus.panel ??= new Set([id])
    else focus.header = new Set([id])
    if (start) for (const [name, entry] of events) sync(name, entry)
    return stale
  }

  // Until child discovery settles, keep watching known workers even if a
  // header redraw no longer shows them or Desktop hasn't indexed them yet.
  function pendingMembers(loading) {
    const previous = focus.panel
    focus.panel = new Set()
    if (!loading) return focus.panel
    // Bound provisional lookups even if creation events outpace the list.
    // Confirmed rows rejoin through include() independently of this cap.
    for (const ids of [focus.pending, focus.header, previous]) {
      for (const id of ids || []) {
        focus.panel.add(id)
        if (focus.panel.size === limit) return focus.panel
      }
    }
    return focus.panel
  }

  function include(id) {
    if (!id || !focus) return
    if (current === panel) focus.panel.add(id)
    else focus.header.add(id)
    if (current === panel || !focus.panel) focus.pending.delete(id)
  }

  function hidePanel() {
    if (!focus?.panel) return
    focus.panel = undefined
    focus.closed = true
    focus.pending.clear()
  }

  function reset(panelOnly) {
    const keep = panelOnly && focus?.header?.has(focus.id) ? key(focus.server, focus.id) : undefined
    const clock = clocks.get(keep)
    clocks.clear()
    if (!focus) return
    focus.closed = false
    if (keep) {
      if (clock) clocks.set(keep, clock)
      return { server: focus.server, id: focus.id }
    }
    focus.pending.clear()
    for (const ids of [focus.header, focus.panel]) {
      if (!ids) continue
      ids.clear()
      ids.add(focus.id)
    }
  }

  function clearWatch() {
    if (!focus) return false
    focus = undefined
    for (const [name, entry] of events) sync(name, entry)
    return true
  }
  ctx.Disposing?.Connect(clearWatch)

  function time(server, info) {
    const observed = clocks.get(key(server, info?.id))?.latest ?? -1
    if (info?.time) return persistedTime(info.time, observed)
    const latest = Math.max(observed, stamp(info?.usageCreated))
    return latest >= 0 ? latest : Math.max(0, stamp(info?.created))
  }

  function record(server, id, value, streaming = false) {
    if (!server || !id || stamp(value) < 0) return
    const k = key(server, id)
    const clock = clocks.get(k) ?? { latest: -1, notified: -1, discarded: -1 }
    if (value <= clock.discarded || value < clock.latest || value === clock.notified) return
    clock.latest = value
    clocks.delete(k)
    clocks.set(k, clock)
    if (clocks.size > limit) clocks.delete(clocks.keys().next().value)

    // Keep millisecond precision for sorting. A boundary at the same millisecond
    // must still publish the last coalesced update.
    if (streaming && Math.floor(value / 1000) === Math.floor(clock.notified / 1000)) return
    clock.notified = value
    invalidate(id)
  }

  function observe(server, id, epochMs) {
    if (focus?.panel?.has(id) && focus.server === server) record(server, id, epochMs)
  }

  function onEvent(event) {
    const server = event.serverId
    const data = event.data
    const id = data?.sessionID
    if (!server || !id) return
    switch (event.type) {
      case "session.deleted":
      case "session.revert.committed": {
        const clock = clocks.get(key(server, id))
        if (!clock || clock.latest < 0) return
        // Rune gives these events no timestamp. Reject replay of discarded
        // observations up to the last known activity, without using wall time.
        clock.discarded = clock.latest
        clock.latest = -1
        clock.notified = -1
        invalidate(id)
        return
      }
      case "session.execution.interrupted":
        if (data.reason !== "shutdown") record(server, id, data.eventCreated)
        return
      case "session.execution.started":
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.step.streamed":
        return record(server, id, data.eventCreated)
      case "session.step.first-token":
        return record(server, id, data.eventCreated, true)
      case "session.step.started":
        return record(server, id, data.started)
      case "session.shell.started":
      case "session.shell.ended": {
        const shell = data.shell?.time
        return record(server, id, Math.max(stamp(shell?.started), stamp(shell?.completed)))
      }
    }
  }

  // Rune 2.6.1 drops envelope.created. Its SSE parser copies it to
  // data.eventCreated only for selected events. Avoid materializing untimed
  // token deltas and tool metadata in the plugin VM.
  for (const name of [
    "execution.",
    "step.started",
    "step.first-token",
    "step.streamed",
    "shell.",
    "deleted",
    "revert.committed",
  ]) {
    sessionEvent(name).Connect(onEvent)
  }

  return {
    watch, include, pendingMembers, hidePanel, clearWatch, reset, watching: () => !!focus,
    sessionEvent, time, observe, messageTime, invalidate, version,
  }
}

module.exports = { createActivity, persistedTime }
