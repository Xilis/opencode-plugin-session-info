const ui = require("@opencode/ui")
const { timestamp } = require("./time")
const { pageSize, maxRows, mergePage, update } = require("./transcript-model")

function createTranscript(ctx, activity) {
  const Server = ctx.GetService("Server")
  const changed = ctx.CreateSignal()
  let selected
  let events
  let scrollKey = 0
  let pendingOpen

  function cancelOpen() {
    if (pendingOpen) task.cancel(pendingOpen)
    pendingOpen = undefined
  }
  ctx.Disposing.Connect(cancelOpen)

  // Desktop needs the parent links to reuse the main tab. Each native visit
  // loads the next level. Sessions.Changed skips newly discovered sessions.
  function openSession({ server, path }) {
    cancelOpen()
    const sessions = ctx.GetService("Sessions")
    const tabs = ctx.GetService("Tabs")
    const failed = () => ctx.GetService("Toast").Error("Could not open session")
    let current = sessions.Routed()?.id
    let waiting
    let remaining = 80
    let index = 0

    function advance() {
      pendingOpen = undefined
      const route = sessions.Routed()
      if (!route || route.serverId !== server || (route.id !== current && route.id !== waiting)) return
      current = route.id
      if (!waiting || current === waiting) {
        while (index < path.length && sessions.Get(path[index], server)) index++
        if (!index) return failed()
        waiting = path[index - 1]
        if (current !== waiting && !tabs.Open({ server, sessionId: waiting, focus: true })) return failed()
        if (index === path.length) return
      }
      if (remaining-- <= 0) return failed()
      pendingOpen = task.delay(0.1, advance)
    }
    advance()
  }

  function clear() {
    const state = selected
    if (!state) return
    selected = undefined
    for (const connection of state.events || []) connection.Disconnect()
    state.connection?.Disconnect()
    for (const handle of [state.request, state.redraw, state.sync]) {
      if (handle) task.cancel(handle)
    }
  }
  ctx.Disposing.Connect(clear)

  function load(state, earlier) {
    if (selected !== state || state.request || state.deleted) return
    if (earlier && !state.cursor) return
    const since = state.rev
    const generation = state.generation
    const query = earlier ? `cursor=${Server.EncodeUri(state.cursor)}` : "order=desc"
    const path = `/api/session/${Server.EncodeUri(state.id)}/message?limit=${pageSize}&${query}`
    state.error = undefined
    state.request = task.spawn(async () => {
      try {
        const response = await Server.RequestAsync("GET", path, null, {
          server: state.server, timeout: 20, headers: { "x-opencode-capabilities": "experimental-media-uri" },
        })
        if (selected !== state || state.generation !== generation) return
        if (!response.ok || !Array.isArray(response.json?.data)) {
          state.error = earlier ? "earlier" : "latest"
        } else {
          mergePage(state, response.json, earlier, since)
          if (earlier) {
            state.follow = false
            state.scroll = ++scrollKey
          }
        }
      } catch {
        if (selected !== state || state.generation !== generation) return
        state.error = earlier ? "earlier" : "latest"
      }
      state.request = undefined
      if (state.pending) {
        state.pending = false
        refresh(state)
      }
      changed.Fire()
    })
    changed.Fire()
  }

  // Coalesce adjacent delivery/settlement events and serialize reads. Deltas
  // themselves never fetch a page, even when the first request is still in flight.
  function refresh(state) {
    if (state.sync || state.deleted) return
    if (state.request) {
      state.pending = true
      return
    }
    state.sync = task.delay(0.15, () => {
      if (state !== selected) return
      state.sync = undefined
      if (state.request) state.pending = true
      else load(state, false)
    })
  }

  function receive(state, event) {
    if (selected !== state || state.deleted || event.serverId !== state.server || event.data?.sessionID !== state.id) return
    switch (event.type) {
      case "session.revert.committed":
        // A request sent before the cut can still return the discarded rows.
        if (state.request) task.cancel(state.request)
        state.request = undefined
        state.rows = []
        state.cursor = undefined
        state.limited = false
        state.error = undefined
        state.generation++
        state.pending = false
        refresh(state)
        changed.Fire()
        return
      case "session.deleted":
        cancelOpen()
        clear()
        selected = { server: state.server, id: state.id, deleted: true, rows: [], follow: true }
        changed.Fire()
        return
      case "session.inbox.delivered":
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
      case "session.shell.ended":
        refresh(state)
        break
    }
    if (!update(state, event.type, event.data)) return
    if (state.redraw) return
    state.redraw = task.delay(0.08, () => {
      if (selected !== state) return
      state.redraw = undefined
      changed.Fire()
    })
  }

  function select(server, path) {
    const id = path.at(-1)
    if (selected && selected.server === server && selected.id === id) return
    cancelOpen()
    clear()
    if (!server || !id) return
    const state = { server, id, path, activity, rows: [], rev: 0, generation: 0, scroll: ++scrollKey, follow: true }
    selected = state
    // Rune pins OnEvent signals until disposal. Reuse them across selections,
    // and avoid asking the host to materialize reasoning and usage events.
    if (!events) events = [
      "text.", "tool.", "step.started", "step.failed", "shell.",
      "execution.", "inbox.delivered", "revert.committed", "deleted",
    ].map((prefix) => Server.OnEvent(`session.${prefix}`, { server: "*" }))
    state.events = events.map((signal) => signal.Connect((event) => receive(state, event)))
    state.connection = Server.Connected.Connect((up) => {
      if (selected === state && up) refresh(state)
    })
    load(state, false)
  }

  function render(view, props) {
    const state = selected
    if (!state || props.server !== state.server || props.id !== state.id) return null
    const version = `${changed.Version()}:${props.width}:${props.height}:${props.title}:${view.dark}`
    return view.Memo("worker-transcript", version, () => {
      const I18n = ctx.GetService("I18n")
      const system = ctx.GetService("System")
      const handle = (action) => view.Handler((event) => {
        if (selected === state) action(event)
      })
      const padding = 10
      const contentWidth = Math.max(1, props.width - 2 * padding)
      const narrow = contentWidth < 180
      const compactActions = contentWidth < (state.follow ? 260 : 340)
      function button(text, action, icon = "") {
        const control = { key: text, shrink: false, onPress: handle(action) }
        if (compactActions && icon) return ui.iconButton({ ...control, icon, size: "small", variant: "ghost-muted", label: text, help: text })
        return ui.button({ ...control, text, size: "small" })
      }
      const note = (text) => ui.text(text, {
        size: 12, lineHeight: 18, color: "text-weak", wrap: true, maxW: contentWidth,
      })
      const latest = () => {
        state.follow = true
        state.scroll = ++scrollKey
        changed.Fire()
      }
      const scroll = state.scroll
      const onScroll = handle((event) => {
        if (state.scroll !== scroll || !Number.isFinite(event.maxY) || !Number.isFinite(event.y)) return
        const follow = event.maxY - event.y < 16
        if (state.follow === follow) return
        state.follow = follow
        changed.Fire()
      })
      function disclosure(key, part) {
        const open = part.open
        const toggle = handle(() => {
          part.open = !part.open
          changed.Fire()
        })
        const label = `${open ? "▾" : "▸"} ${part.name || "Tool"} · ${part.status}`
        const content = [ui.row({
          role: "button", label, focusable: true, onPress: toggle, w: "full", minW: 0, pad: 6, radius: 5,
          hover: "surface-hover", press: "surface-press",
        }, [
          ui.text(label, {
            size: 12, lineHeight: 18, weight: "medium", color: "text-chrome", wrap: true, shrink: true, minW: 0,
          }),
        ])]
        if (open) {
          if (part.input) content.push(note("Input"), body(part.input, true))
          if (part.output) content.push(note("Result"), body(part.output, true))
        }
        return ui.col({ key, w: "full", minW: 0, gap: 5, px: 6, pb: open ? 8 : 0, fill: "surface-1", radius: 5 }, content)
      }

      // Native markdown activates links (including session links). Keep this
      // pane strictly read-only, with selectable literal text throughout.
      function body(text, mono = false) {
        return ui.text(text, {
          w: "full", minW: 0, wrap: true, selectable: true, dir: mono ? "ltr" : "auto",
          mono, size: mono ? 12 : 13, lineHeight: 20, color: "text-chrome",
        })
      }

      const rows = []
      for (const row of state.rows) {
        const parts = []
        if (row.type === "user") parts.push(body(row.text))
        if (row.type === "shell") parts.push(disclosure(row.id, row))
        if (row.type === "assistant") {
          for (const part of row.parts) {
            if (part.type === "text" && part.text) parts.push(body(part.text))
            if (part.type === "tool") parts.push(disclosure(`${row.id}:${part.key}`, part))
          }
          if (row.error) parts.push(ui.text(row.error, { color: "status-danger", wrap: true }))
        }
        if (!parts.length) continue
        const author = row.type === "user" ? "Assignment" : row.type === "shell" ? "Shell" : row.agent || "Assistant"
        const byline = [ui.text(author, {
          weight: "semibold", size: 12, lineHeight: 18, color: "text-strong", wrap: true, maxW: contentWidth,
        })]
        if (Number.isFinite(row.created)) byline.push(note(timestamp(I18n, system, row.created)))
        rows.push(ui.col({ key: row.id, w: "full", gap: 6, py: 6 }, [
          ui.row({ w: "full", align: "center", gap: 8, wrap: true }, byline), ...parts,
        ]))
      }

      const header = [ui.text(props.title || "Untitled session", {
        grow: 1, shrink: true, minW: 0, size: 13, weight: "semibold", color: "text-strong",
        noWrap: true, truncate: true, help: props.title,
      })]
      if (!state.follow) header.push(button("Latest ↓", latest, "chevron-down"))
      if (!state.deleted) header.push(button("Open session", () => openSession(state), "arrow-up-right"))
      header.push(button("Close", () => {
        cancelOpen()
        props.close()
      }, "close"))

      const controls = []
      if (state.deleted) controls.push(note("Session deleted."))
      else if (state.error) {
        const earlier = state.error === "earlier"
        controls.push(note("Could not load messages."), button("Retry", () => load(state, earlier)))
      } else if (state.request) controls.push(note("Loading messages…"))
      else {
        if (state.cursor && state.rows.length + pageSize <= maxRows) {
          controls.push(button(narrow ? "Load earlier" : "Load earlier messages", () => load(state, true)))
        } else if (state.cursor || state.limited) controls.push(note("History limit reached."))
        if (!rows.length) controls.push(note("No messages yet."))
      }
      // The split can shrink to the height of a single small Rune button.
      const spacing = props.height < 60 ? 0 : 6
      return ui.col({ key: "worker", w: "full", h: props.height, minH: 0, clip: true, gap: spacing, px: padding, py: spacing }, [
        ui.row({ w: "full", align: "center", gap: 6, shrink: false }, header),
        ui.col({ key: `worker-scroll-${scroll}`, w: "full", grow: 1, minH: 0, scrollY: true, stickBottom: state.follow, onScroll }, [
          ui.col({ w: "full", gap: 8, pb: 8, shrink: false }, [...controls, ...rows]),
        ]),
      ])
    })
  }

  return { select, clear, render }
}

module.exports = { createTranscript }
