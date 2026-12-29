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

function createActivity(ctx) {
  const changed = ctx.CreateSignal()
  const clocks = new Map()
  const Server = ctx.GetService("Server")
  // Desktop only lists the origin server for a remote plugin. Leave those
  // subscriptions unqualified so the host binds them to that server.
  const local = ctx.GetService("Servers").List().some((s) => s.key === "local" && s.isLocal)

  function sessionEvent(name) {
    const prefix = `session.${name}`
    return local ? Server.OnEvent(prefix, { server: "*" }) : Server.OnEvent(prefix)
  }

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
    changed.Fire()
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
        changed.Fire()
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

  return { sessionEvent, time, observe, messageTime, version: () => changed.Version() }
}

module.exports = { createActivity }
