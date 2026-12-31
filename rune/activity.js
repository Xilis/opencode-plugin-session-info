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

function time(info, observed = -1) {
  const raw = info?.time
  const latest = raw
    ? Math.max(observed, stamp(raw.busy), stamp(raw.idle))
    : Math.max(observed, stamp(info?.usageCreated))
  // A fork can contain work older than its creation.
  return latest >= 0 ? latest : Math.max(0, stamp(raw ? raw.created : info?.created))
}

function observe(entry, value) {
  if (stamp(value) <= (entry.latest ?? entry.discarded ?? -1)) return false
  entry.latest = value
  return true
}

function record(entry, type, data) {
  switch (type) {
    case "session.revert.committed":
      // Reject replay of discarded events without consulting wall time.
      entry.discarded = entry.latest ?? entry.discarded
      entry.latest = undefined
      return true
    case "session.execution.interrupted":
      return data.reason !== "shutdown" && observe(entry, data.eventCreated)
    case "session.execution.started":
    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.step.first-token":
    case "session.step.streamed":
      return observe(entry, data.eventCreated)
    case "session.step.started":
      return observe(entry, data.started)
    case "session.shell.started":
    case "session.shell.ended": {
      const shell = data.shell?.time
      return observe(entry, Math.max(stamp(shell?.started), stamp(shell?.completed)))
    }
  }
}

module.exports = { time, record, observe, messageTime }
