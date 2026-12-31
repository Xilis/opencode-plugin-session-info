// Keep only display data. In particular, never retain inline file bodies, reasoning
// or provider state from a message page in the plugin VM.
const pageSize = 24
const maxRows = 192
const maxText = 32768

function clip(text) {
  if (typeof text !== "string") return ""
  return text.length > maxText ? `${text.slice(0, maxText)}\n… (truncated)` : text
}

function input(value) {
  return clip(typeof value === "string" ? value : JSON.stringify(value ?? {}, null, 2))
}

function result(state) {
  const lines = []
  if (state.error) lines.push(state.error.message || state.error.type || "Tool failed")
  for (const part of state.content || []) {
    lines.push(part.type === "text" ? part.text : `[${part.name || part.mime || "file"}]`)
  }
  return clip(lines.join("\n\n"))
}

function message(raw) {
  const created = raw.time?.created
  if (raw.type === "user") {
    const files = (raw.files || []).map((file) => file.name || file.mime || "File")
    return { id: raw.id, type: "user", created, text: clip([raw.text, ...files].join("\n")) }
  }
  if (raw.type === "shell") {
    return {
      id: `shell:${raw.shellID}`, type: "shell", created, name: clip(raw.command),
      status: raw.status, output: clip(raw.output?.output),
    }
  }
  if (raw.type !== "assistant") return
  const parts = []
  let ordinal = 0
  for (const part of raw.content) {
    if (part.type === "text") {
      parts.push({ key: `text:${ordinal++}`, type: "text", text: clip(part.text) })
    } else if (part.type === "tool") {
      parts.push({
        key: `tool:${part.id}`, type: "tool", name: part.name, status: part.state.status,
        input: input(part.state.input), output: result(part.state),
      })
    }
  }
  return { id: raw.id, type: "assistant", created, agent: raw.agent, parts, error: clip(raw.error?.message) }
}

function streaming(part) {
  return part.rev && (part.type === "text" ? !part.ended : part.status === "streaming")
}

// On opening mid-reply, the snapshot may include some of the first batch of
// deltas. There are no offsets. Bound the overlap scan until text.ended arrives.
function joinText(prefix, delta) {
  if (prefix.startsWith(delta) || prefix.endsWith(delta)) return prefix
  let overlap = Math.min(prefix.length, delta.length, 1024)
  while (overlap && !prefix.endsWith(delta.slice(0, overlap))) overlap--
  return clip(prefix + delta.slice(overlap))
}

// A GET can race the first token, a tool transition, or a full text. Preserve
// parts changed since the request, while still backfilling the rest of the step.
function reconcile(row, live, since) {
  if (!live) return row
  if (row.type !== "assistant") {
    if (row.type === "shell") row.open = live.open
    return live.rev > since ? live : row
  }
  if (live.rev > since) {
    row.rev = live.rev
    row.agent = live.agent || row.agent
    row.created = live.created ?? row.created
    row.error = live.error
  }
  for (const part of live.parts) {
    const i = row.parts.findIndex((item) => item.key === part.key)
    const saved = row.parts[i]
    if (saved && part.open) saved.open = true
    if (!part.rev) continue
    if (!saved) {
      if (part.rev > since || streaming(part)) row.parts.push(part)
      continue
    }
    if (part.type === "text") {
      if (part.partial && saved.text) {
        part.text = part.rev <= since && saved.text.includes(part.text)
          ? saved.text
          : joinText(saved.text, part.text)
        part.partial = false
      }
      if (part.ended || part.text.startsWith(saved.text) ||
          (part.rev > since && !saved.text.startsWith(part.text))) row.parts[i] = part
    } else if (part.rev > since) {
      row.parts[i] = { ...part, name: part.name || saved.name, input: part.input || saved.input }
    } else if (saved.status === "streaming" && streaming(part) && !saved.input) row.parts[i] = part
  }
  return row
}

// A page can grow a full window even when a request began below the limit.
// Keep disclosure state on the retained shells and tools so it expires with them.
function trim(state) {
  if (state.rows.length <= maxRows) return
  state.rows = state.rows.slice(-maxRows)
  state.limited = true
  state.cursor = undefined
}

function mergePage(state, page, earlier, since) {
  const current = new Map()
  for (const row of state.rows) current.set(row.id, row)
  const incoming = []
  let latest
  for (let i = page.data.length - 1; i >= 0; i--) {
    const raw = page.data[i]
    const time = state.activity.messageTime(raw)
    if (Number.isFinite(time) && (latest === undefined || time > latest)) latest = time
    const row = message(raw)
    if (row && (!earlier || !current.has(row.id))) incoming.push(reconcile(row, current.get(row.id), since))
  }
  const cursor = page.data.length === pageSize ? page.cursor?.next : undefined
  if (earlier) {
    state.rows = incoming.concat(state.rows)
    state.cursor = cursor
  } else {
    const ids = new Set(incoming.map((row) => row.id))
    // Only a previously paged boundary proves the older rows are contiguous.
    // Live events can skip messages, and a short page reaches the beginning.
    const overlap = cursor ? state.rows.findIndex((row) => row.paged && row.id === incoming[0]?.id) : -1
    const prefix = overlap > 0 ? state.rows.slice(0, overlap) : []
    const tail = state.rows.slice(prefix.length).filter((row) => {
      if (ids.has(row.id)) return false
      if (row.rev > since) return true
      // A full page can push a previously loaded reply into older history.
      return (!cursor || !row.paged) && row.parts?.some(streaming)
    })
    state.rows = prefix.concat(incoming, tail)
    if (!prefix.length) {
      state.cursor = cursor
      state.limited = false
    }
  }
  for (const row of incoming) row.paged = true
  trim(state)
  if (latest !== undefined) state.activity.observe(state.server, state.id, latest)
}

// The Rune event payload is event.data, not a copy of the SSE envelope.
// Text ordinals count text parts only. A complete text replaces all deltas.
function update(state, type, data) {
  if (type === "session.shell.started" || type === "session.shell.ended") {
    const shell = data.shell
    const id = `shell:${shell.id}`
    let row = state.rows.find((item) => item.id === id)
    if (!row) {
      row = { id, type: "shell", name: clip(shell.command) }
      state.rows.push(row)
      trim(state)
    }
    row.created = shell.time?.started ?? row.created
    row.rev = ++state.rev
    row.status = shell.status
    row.output = clip(data.output?.output)
    return true
  }
  if (!data.assistantMessageID) return false
  const text = type.startsWith("session.text.")
  const tool = type.startsWith("session.tool.") && type !== "session.tool.durable"
  if (!text && !tool && type !== "session.step.started" && type !== "session.step.failed") return false
  const id = data.assistantMessageID
  let row = state.rows.find((item) => item.id === id)
  if (!row) {
    row = { id, type: "assistant", parts: [] }
    state.rows.push(row)
    trim(state)
  }
  row.rev = ++state.rev
  if (type === "session.step.started") {
    row.created = data.started
    row.agent = data.agent
    row.error = undefined
    return true
  }
  if (type === "session.step.failed") {
    row.error = clip(data.error?.message || data.error?.type || "Step failed")
    return true
  }
  const key = text ? `text:${data.ordinal ?? 0}` : `tool:${data.id}`
  let part = row.parts.find((item) => item.key === key)
  if (!part) {
    part = text
      ? { key, type: "text", text: "", partial: type === "session.text.delta" }
      : { key, type: "tool", input: "", status: "streaming" }
    row.parts.push(part)
  }
  part.rev = row.rev
  switch (type) {
    case "session.text.started":
      part.partial = false
      part.ended = false
      part.text = ""
      break
    case "session.text.delta":
      if (part.ended) return false
      if (part.text.length > maxText) return false
      part.text = clip(part.text + data.delta)
      break
    case "session.text.ended":
      part.partial = false
      part.ended = true
      part.text = clip(data.text)
      break
    case "session.tool.input.started":
      part.name = data.name
      break
    case "session.tool.input.delta":
      if (part.input.length > maxText) return false
      part.input = clip(part.input + data.delta)
      break
    case "session.tool.input.ended":
      part.input = clip(data.text)
      break
    case "session.tool.called":
      part.status = "running"
      part.input = input(data.input)
      break
    case "session.tool.progress":
      part.status = "running"
      part.output = clip(data.metadata?.output)
      break
    case "session.tool.success":
    case "session.tool.failed":
      part.status = type === "session.tool.success" ? "completed" : "error"
      part.output = result(data)
      break
    default:
      return false
  }
  return true
}

module.exports = { pageSize, maxRows, mergePage, update }
