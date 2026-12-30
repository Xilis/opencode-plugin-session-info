const limit = 1024

function stamp(value) {
  return Number.isFinite(value) && value >= 0 ? value : -1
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
  const changed = ctx.CreateSignal()
  const clocks = new Map()
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")

  // Family and clock events keep updating their data while a redraw is pending.
  let dirty = false
  function invalidate() {
    if (dirty) return
    dirty = true
    changed.Fire()
  }

  function version() {
    dirty = false
    return changed.Version()
  }

  // Rune pins each OnEvent signal until disposal. Register each prefix once,
  // on first demand. The default scope follows the active server (or remote origin).
  const events = new Map()
  let focus

  function interested(event) {
    if (!focus || event.serverId !== focus.server) return false
    let id = event.data?.sessionID
    if (!id) return false
    if (focus.ids.has(id)) return true
    if (event.type === "session.created") return focus.ids.has(event.data.parentID)
    if (event.type !== "session.execution.started") return false

    // An idle sibling can start while the root is already busy. Check only
    // Desktop's session index; the next family read decides which IDs to keep.
    const seen = new Set()
    while (id && !seen.has(id)) {
      seen.add(id)
      id = Sessions.Get(id, focus.server)?.parentId
      if (focus.ids.has(id)) return true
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
    // A header redraw must not drop the workers of a visible panel.
    if (!expanded && focus?.expanded && focus.server === server && focus.id === id) return
    const start = !focus
    focus = { server, id, expanded, ids: new Set([id]) }
    if (start) for (const [name, entry] of events) sync(name, entry)
  }

  function include(id) {
    if (id) focus?.ids.add(id)
  }

  function hidePanel() {
    if (!focus?.expanded) return
    focus.expanded = false
    focus.ids.clear()
    focus.ids.add(focus.id)
  }

  function clearWatch() {
    if (!focus) return false
    focus = undefined
    for (const [name, entry] of events) sync(name, entry)
    return true
  }
  ctx.Disposing?.Connect(clearWatch)

  function time(server, info) {
    const raw = info?.time
    const observed = clocks.get(key(server, info?.id))?.latest ?? -1
    const latest = raw
      ? Math.max(observed, stamp(raw.busy), stamp(raw.idle))
      : Math.max(observed, stamp(info?.usageCreated))
    // A fork can contain work older than its creation.
    return latest >= 0 ? latest : Math.max(0, stamp(raw ? raw.created : info?.created))
  }

  function record(server, id, value, streaming) {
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
    invalidate()
  }

  function observe(server, id, epochMs) {
    record(server, id, epochMs, false)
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
        invalidate()
        return
      }
      case "session.execution.interrupted":
        if (data.reason !== "shutdown") observe(server, id, data.eventCreated)
        return
      case "session.execution.started":
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.step.streamed":
        return observe(server, id, data.eventCreated)
      case "session.step.first-token":
        return record(server, id, data.eventCreated, true)
      case "session.step.started":
        return observe(server, id, data.started)
      case "session.shell.started":
      case "session.shell.ended": {
        const shell = data.shell?.time
        return observe(server, id, Math.max(stamp(shell?.started), stamp(shell?.completed)))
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
    watch, include, hidePanel, clearWatch, watching: () => !!focus,
    sessionEvent, time, observe, messageTime, invalidate, version,
  }
}

module.exports = { createActivity }
