const ui = require("@opencode/ui")
const { timestamp } = require("./time")
const { pageSize, maxRows, mergePage, update } = require("./transcript-model")

function createTranscript(ctx, activity) {
  const Server = ctx.GetService("Server")
  const changed = ctx.CreateSignal()
  let disposed = false
  let selected
  let scrollKey = 0
  let pendingOpen

  function cancelOpen() {
    if (pendingOpen) task.cancel(pendingOpen.handle)
    pendingOpen = undefined
  }

  // Sessions.Routed() is null until Desktop indexes the route. Servers.Current
  // gives the plugin key ("local" for the route's "sidecar").
  function routed(server) {
    if (ctx.GetService("Servers").Current() === server) return ctx.GetService("App").Route().sessionId
  }

  // Desktop needs the parent links to reuse the main tab. Each native visit
  // loads the next level. Sessions.Changed skips newly discovered sessions.
  function openSession({ server, path }) {
    cancelOpen()
    const sessions = ctx.GetService("Sessions")
    const tabs = ctx.GetService("Tabs")
    const open = (sessionId) => tabs.Open({ server, sessionId, focus: true })
    const failed = () => ctx.GetService("Toast").Error("Could not open session")
    let current
    let waiting
    let remaining = 80
    // A family read can know more than the Desktop index. Start with the
    // first available ancestor, or let Desktop look up a fully cold target.
    const start = path.findIndex((id) => sessions.Get(id, server))
    let index = start < 0 ? path.length : start + 1

    // Visiting an intermediate parent clears the panel too. Record arrival
    // immediately so going back before the next timer abandons the visit.
    function onClear() {
      if (current === waiting || routed(server) !== waiting) return cancelOpen()
      current = waiting
    }

    function advance() {
      pendingOpen = undefined
      const id = routed(server)
      if (!id || (current && id !== current && id !== waiting)) return
      current = id
      if (!waiting || current === waiting) {
        while (index < path.length && sessions.Get(path[index], server)) index++
        waiting = path[index - 1]
        if (current !== waiting && !open(waiting)) return failed()
        if (index === path.length) return
      }
      if (remaining-- <= 0) {
        // Desktop can index a worker without ever discovering its parent.
        const target = path.at(-1)
        if (current !== waiting || !sessions.Get(target, server) || !open(target)) return failed()
        return
      }
      const handle = task.delay(0.1, () => {
        if (pendingOpen?.handle === handle) advance()
      })
      pendingOpen = { handle, onClear }
    }
    advance()
  }

  function stop(state) {
    state.generation++
    state.pendingSince = undefined
    for (const key of ["request", "redraw", "sync"]) {
      if (state[key]) task.cancel(state[key])
      state[key] = undefined
    }
  }

  function clear() {
    const state = selected
    if (!state) return
    pendingOpen?.onClear()
    selected = undefined
    for (const connection of state.events) connection.Disconnect()
    stop(state)
  }
  ctx.Disposing.Connect(() => {
    disposed = true
    cancelOpen()
    clear()
  })

  // A reconnect may have missed a revert. Neither the old cursor nor a
  // response in flight can vouch for the current history.
  function resync(state) {
    stop(state)
    state.rows = []
    state.cursor = undefined
    state.limited = false
    state.follow = true
    state.scroll = ++scrollKey
    state.error = undefined
    state.pendingSince = state.rev
    changed.Fire()
  }

  function load(state, earlier) {
    if (selected !== state || state.request) return
    if (earlier && !state.cursor) return
    // Keep deltas received between invalidation and the next visible preview.
    const since = state.pendingSince ?? state.rev
    if (!earlier) state.pendingSince = undefined
    const generation = state.generation
    const query = earlier ? `cursor=${Server.EncodeUri(state.cursor)}` : "order=desc"
    const path = `/api/session/${Server.EncodeUri(state.id)}/message?limit=${pageSize}&${query}`
    state.error = undefined
    state.request = task.spawn(async () => {
      // The pane can hide between a render and its deferred read, before
      // the header observes the new panel state.
      if (selected !== state || state.generation !== generation || !state.canAct()) return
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
      changed.Fire()
    })
    changed.Fire()
  }

  // Coalesce adjacent delivery/settlement events. Completing an in-flight
  // request also invalidates the view, so a pending refresh can wait for it.
  function refresh(state) {
    if (state.sync || state.pendingSince !== undefined) return
    const since = state.rev
    const generation = state.generation
    state.sync = task.delay(0.15, () => {
      if (state !== selected || state.generation !== generation) return
      state.sync = undefined
      state.pendingSince = since
      changed.Fire()
    })
  }

  function receive(state, event) {
    if (selected !== state || event.serverId !== state.server || event.data?.sessionID !== state.id) return
    switch (event.type) {
      case "session.revert.committed":
        return resync(state)
      case "session.deleted":
        cancelOpen()
        clear()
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
    // Keep receiving deltas, but request only one redraw until the preview renders.
    if (state.redraw || state.awaitingRender) return
    const generation = state.generation
    state.redraw = task.delay(0.08, () => {
      if (selected !== state || state.generation !== generation) return
      state.redraw = undefined
      state.awaitingRender = true
      changed.Fire()
    })
  }

  function select(server, path, canAct = () => true, resume = false) {
    if (disposed) return
    const id = path.at(-1)
    if (selected && selected.server === server && selected.id === id) return
    cancelOpen()
    clear()
    if (!server || !id) return
    const state = { server, id, path, activity, canAct, rows: [], rev: 0, generation: 0, scroll: ++scrollKey, follow: true }
    selected = state
    // Activity shares each prefix. Listen only for the selected preview.
    state.events = [
      "text.", "tool.", "step.started", "step.failed", "shell.",
      "execution.", "inbox.delivered", "revert.committed", "deleted",
    ].map((name) => activity.sessionEvent(name).Connect((event) => receive(state, event)))
    state.events.push(Server.Connected.Connect((up) => {
      if (selected === state && up) resync(state)
    }))
    // Resume happens during render. Use the same deferred read as reconnect.
    if (resume) state.pendingSince = state.rev
    else load(state, false)
  }

  function render(view, props) {
    const state = selected
    if (!state || props.server !== state.server || props.id !== state.id) return null
    state.awaitingRender = false
    // The narrow menu can disappear without a hide signal. Only a render
    // after invalidation authorizes an automatic read, outside the render.
    if (state.pendingSince !== undefined && !state.request) {
      const generation = state.generation
      state.request = task.defer(() => {
        if (selected !== state || state.generation !== generation) return
        state.request = undefined
        load(state, false)
      })
    }
    const version = `${state.scroll}:${changed.Version()}:${props.width}:${props.height}:${props.title}:${view.dark}`
    return view.Memo("worker-transcript", version, () => {
      const I18n = ctx.GetService("I18n")
      const system = ctx.GetService("System")
      const generation = state.generation
      const handle = (action) => view.Handler((event) => {
        if (selected === state && state.generation === generation && state.canAct()) action(event)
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
      header.push(button("Open session", () => openSession(state), "arrow-up-right"))
      header.push(button("Close", () => {
        cancelOpen()
        props.close()
      }, "close"))

      const controls = []
      if (state.error) {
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
