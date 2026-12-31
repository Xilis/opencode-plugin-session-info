const ui = require("@opencode/ui")
const { clock, timestamp } = require("./time")

const estimate = "OpenCode’s reported estimate in USD, not a bill."
const titleStyle = Object.freeze({ size: 13, weight: "medium", lineHeight: 20, tracking: -0.04, color: "text-strong" })
const small = Object.freeze({ size: 12, lineHeight: 16, tracking: -0.02, tabular: true })
const muted = Object.freeze({ ...small, color: "text-muted" })
const line = Object.freeze({ w: "full", gap: 6, align: "center", wrap: true })

function cost(value) {
  if (!Number.isFinite(value)) return "—"
  if (value > 0 && value < 0.0001) return "<$0.0001"
  const amount = value > 0 && value < 1 ? value.toFixed(4).replace(/0{1,2}$/, "") : value.toFixed(2)
  return `$${amount}`
}

function shortTokens(value) {
  return value < 1000 ? String(value) : `${Math.round(value / 100) / 10}k`
}

function contextUsage(i18n, context) {
  if (!context || !(context.limit > 0)) return null
  const percent = `${Math.round(100 * context.used / context.limit)}%`
  return {
    summary: `${percent} ${shortTokens(context.used)}/${shortTokens(context.limit)}`,
    text: `${i18n.Number(context.used)} / ${i18n.Number(context.limit)} · ${percent}`,
  }
}

function statusLabel(status) {
  if (status === "waiting-permission") return "Waiting for permission"
  if (status === "waiting-question") return "Waiting for an answer"
  return status ? status[0].toUpperCase() + status.slice(1) : "Unknown"
}

function statusTag(status, width) {
  const tone = status === "running" ? "info"
    : status === "succeeded" ? "success"
    : status === "failed" ? "danger"
    : ["interrupted", "waiting-permission", "waiting-question"].includes(status) ? "warning" : null
  return ui.row({
    align: "center", gap: 4, px: 6, py: 2, radius: 4, maxW: width, fill: tone ? `status-${tone}-bg` : "surface-2",
  }, [
    ui.box({ w: 6, h: 6, radius: 3, shrink: false, fill: tone ? `status-${tone}` : "icon-weak" }),
    ui.text(statusLabel(status), small, { weight: "medium", color: "text-strong", minW: 0, shrink: true, wrap: true }),
  ])
}

function card(i18n, system, row, current, selected, width, onPress) {
  const pad = width < 310 ? 8 : 12
  const content = Math.max(1, width - 2 * pad)
  const title = row.title || "Untitled session"
  const role = ui.row({
    px: 6, py: 2, radius: 4, maxW: content, border: "border-base", fill: "surface-2",
    help: row.role === "Main" ? "Main session" : `Agent type: ${row.role}`,
  }, [ui.text(row.role, small, { weight: "medium", color: "text-strong", minW: 0, shrink: true, wrap: true })])
  const activity = [
    statusTag(row.status, content),
    ui.text(`Updated ${timestamp(i18n, system, row.updated)}`, small, {
      color: "text-strong", weight: "medium", maxW: content, wrap: true, help: "Last activity (local time)",
    }),
  ]
  if (current || selected) {
    activity.push(ui.text(current ? "Current" : "Transcript open", small, { weight: "medium", color: "text-strong" }))
  }
  if (row.origin) activity.push(ui.text(row.origin, muted))
  if (row.depth > 3) activity.push(ui.text(`Level ${row.depth + 1}`, muted))
  if (row.handoffs > 0) {
    const n = row.handoffs - 1
    activity.push(ui.text(n === 0 ? "New" : n === 1 ? "Reused once" : `Reused ${n} times`, muted, {
      help: "User handoffs to this child session minus the initial assignment.",
    }))
  }
  const tokens = row.tokens
  const totals = [
    ui.text(`Tokens ${tokens && tokens.total != null ? i18n.Number(tokens.total) : "—"}`, small, {
      help: "Cumulative tokens for this session",
    }),
    ui.text(`Cost ${cost(row.cost)}`, small, { help: estimate }),
  ]
  if (row.depth === 0 && row.treeCost != null) {
    totals.push(ui.text(`Tree cost ${cost(row.treeCost)}`, small, {
      help: `${estimate} Includes the main session and each descendant once.`,
    }))
  }
  const children = [
    ui.row(line, [
      role,
      ui.text(title, titleStyle, { maxW: content, minW: 0, shrink: true, wrap: true }),
    ]),
    ui.row(line, activity),
    ui.text(`Model  ${row.model || "—"}`, small, { wrap: true, w: "full" }),
    ui.row(line, totals),
  ]
  if (current && tokens) {
    const detail = []
    function add(label, value) {
      if (value != null) detail.push(ui.text(`${label} ${i18n.Number(value)}`, muted))
    }
    add("Input", tokens.input)
    add("Output", tokens.output)
    add("Reasoning", tokens.reasoning)
    add("Cache read", tokens.cacheRead)
    add("Cache write", tokens.cacheWrite)
    children.push(ui.row(line, detail))
  }
  const context = current && contextUsage(i18n, row.context)
  if (context) children.push(ui.text(`Context ${context.text}`, small, { wrap: true, help: "Current context window" }))
  children.push(ui.row({ w: "full", justify: "end" }, [
    ui.text(`Created ${timestamp(i18n, system, row.created)}`, muted, { wrap: true, maxW: content }),
  ]))
  return ui.col({
    key: `session-${row.id}`, role: "button", focusable: true, onPress,
    label: `${row.role}: ${title}, ${statusLabel(row.status)}${current ? ", current" : selected ? ", hide transcript" : ", show transcript"}`,
    w: "full", gap: 4, pad, radius: 6, selected,
    fill: current ? "accent-subtle" : "surface-1", border: selected ? "border-strong" : current ? "border-base" : "border-weak",
    hover: "surface-hover", press: "surface-press", hoverTransition: "instant",
  }, children)
}

// Each branch carries its own vertical rail through the full height of its
// descendants. Only the last sibling ends the rail at its title.
function branches({ tree, rows }, width, draw) {
  if (!tree) return []
  const levels = rows.reduce((max, row) => Math.max(max, row.depth), 1)
  const step = Math.max(2, Math.min(width < 340 ? 16 : 22, Math.floor(width / (4 * levels))))
  const arm = Math.floor(step / 2)
  function branchNode({ row, group }, last, parents) {
    const path = [...parents, row.id]
    const children = [draw(row, width - row.depth * step, path)]
    group.forEach((child, i) => {
      children.push(branchNode(child, i === group.length - 1, path))
    })
    const body = ui.col({ w: "full", pl: row.depth ? step : 0, pt: row.depth ? 10 : 0 }, children)
    if (!row.depth) return body
    const vertical = last ? { pin: { left: arm, top: 0 }, h: 31 } : { pin: { left: arm, top: 0, bottom: 0 } }
    return ui.col({ w: "full", key: `branch-${row.id}` }, [
      ui.box({ ...vertical, w: 1, fill: "border-base" }),
      ui.box({ pin: { left: arm, top: 30 }, w: step - arm, h: 1, fill: "border-base" }),
      body,
    ])
  }
  return [branchNode(tree, true, [])]
}

/** @param {WindowContext} ctx */
function createPanel(ctx, family, transcript, activity, tab, open) {
  const servers = ctx.GetService("Servers")
  const layout = ctx.GetService("Layout")
  const app = ctx.GetService("App")
  const changed = ctx.CreateSignal()
  let selection = null
  let fraction = 0.5
  let windowVisible = true
  let owner
  let composer

  function withdraw() {
    composer?.Withdraw()
    composer = undefined
  }

  // The mobile menu has no hide callback. The session composer renders when
  // the conversation returns, so watch for it only during a mobile visit.
  function watchComposer(id, server) {
    if (composer) return
    const slot = ctx.AddSlot({
      id: "mobile-return", at: "composer.before",
      render(_view, props) {
        if (composer !== slot) return null
        if (!layout.Narrow()) withdraw()
        else if (!props.draft && props.sessionId === id &&
            serverKey(props.server) === server && currentServer(id) === server) leave()
        return null
      },
    })
    composer = slot
  }

  function clear() {
    if (!selection) return
    if (!selection.paused) transcript.clear()
    selection = null
    changed.Fire()
  }

  // Only a hidden desktop tab can resume. Drop all live work, including
  // handlers from this appearance of the pane, and keep just the worker ID.
  function hide(remember = true) {
    withdraw()
    if (selection && !selection.paused) {
      selection.paused = true
      transcript.clear()
    }
    if (!remember || owner?.pane === "mobile") selection = null
    if (!owner?.visible) return
    owner.visible = false
    activity.hidePanel()
    changed.Fire()
  }

  function close(props) {
    if (props?.sessionId && props.sessionId !== owner?.id) return
    if (props?.pane && props.pane !== owner?.pane) return
    hide(false)
  }

  function leave() {
    hide(false)
    owner = undefined
    if (activity.clearWatch() && windowVisible) family.resume()
  }

  function setWindowVisible(shown) {
    windowVisible = shown
    if (shown) family.resume()
    else leave()
    changed.Fire()
  }

  // App.Route and the composer use "sidecar"; plugin services use "local".
  function serverKey(key) {
    return key === "sidecar" ? "local" : key
  }

  function currentServer(id, route = app.Route()) {
    if (!windowVisible || !id || route.kind !== "session" || route.sessionId !== id) return null
    const server = servers.Current()
    return server === serverKey(route.server) ? server : null
  }

  function panelStatus(id, mobile) {
    if (mobile !== layout.Narrow()) return "closed"
    return mobile ? "visible" : layout.PanelState(tab, id)
  }

  function render(view, props) {
    changed.Version()
    const id = props.sessionId
    const server = currentServer(id)
    const mobile = props.placement === "mobile"
    const pane = mobile ? "mobile" : props.pane ?? "side"
    if (owner && currentServer(owner.id) !== owner.server) leave()
    if (!server) return null
    const same = owner?.id === id && owner.server === server && owner.pane === pane
    const status = panelStatus(id, mobile)
    if (props.active === false || status !== "visible") {
      if (same) hide(status !== "closed")
      return null
    }
    if (owner && !same) hide(false)
    if (mobile) watchComposer(id, server)
    else withdraw()
    if (!owner?.visible) {
      if (owner) family.resume({ panelOnly: true })
      owner = { server, id, pane, visible: true }
    }
    const shown = owner
    function canAct() {
      if (owner !== shown || !shown.visible) return false
      if (server !== currentServer(id)) {
        leave()
        return false
      }
      const status = panelStatus(id, mobile)
      if (status === "visible") return true
      // A queued action can observe a hide before the next header render.
      hide(status !== "closed")
      return false
    }
    const i18n = ctx.GetService("I18n")
    const system = ctx.GetService("System")
    const state = family.read(server, id, true)
    const worker = selection && state.rows.find((row) => row.id === selection.id)
    if (!worker && !state.loading && !state.error) clear()
    const pad = props.width < 320 ? 8 : props.width < 400 ? 12 : 16
    const content = branches(state, props.width - pad * 2, (row, width, path) => {
      const current = row.id === id
      const selected = !!worker && worker.id === row.id
      // The family may still be loading on the first render after a hide.
      // Resume once the worker and its current ancestry are available.
      if (selected && selection.paused) {
        selection.paused = false
        transcript.select(server, path, canAct, true)
      }
      return card(i18n, system, row, current, selected, width, view.Handler(() => {
        if (!canAct()) return
        if (current || (selection && selection.id === row.id)) return clear()
        if (selection && !selection.paused) transcript.clear()
        selection = { id: row.id, paused: false }
        transcript.select(server, path, canAct)
        changed.Fire()
      }))
    })
    if (state.partial) {
      content.unshift(ui.text("Large family: some assignments and handoff counts are missing.", muted, {
        w: "full", wrap: true,
      }))
    }
    if (state.error) {
      const { retryable } = state
      const notice = [ui.text(state.error, {
        role: "alert", color: retryable ? "status-danger-strong" : "text-base",
        size: 13, lineHeight: 20, wrap: true, minW: 0, shrink: true, maxW: Math.max(1, props.width - pad * 2),
      })]
      if (retryable) {
        notice.push(ui.button({ text: "Retry", size: "small", onPress: view.Handler(() => { if (canAct()) family.retry() }) }))
      }
      content.unshift(ui.row(line, notice))
    } else if (!state.rows.length) {
      content.push(ui.text(state.loading ? "Loading session info…" : "No session details", muted))
    }
    const tree = ui.col({ key: "session-tree", w: "full", h: "full", minH: 0, scrollY: true }, [
      ui.col({ w: "full", pad, gap: 10, shrink: false, role: "list", label: "Sessions" }, content),
    ])
    if (!worker) return tree

    // Reserve six logical points for the draggable divider.
    const available = Math.max(48, props.height - 6)
    const size = Math.round(available * fraction)
    const minSize = Math.max(24, Math.floor(available * 0.2))
    const detail = transcript.render(view, {
      server, id: worker.id, title: worker.title, width: props.width, height: available - size, close: clear,
    })
    return ui.splitPane({
      key: "session-transcript", dir: "vertical", size, minSize, maxSize: available - minSize,
      onResize: view.Handler((event) => {
        if (!canAct()) return
        fraction = Math.max(0.2, Math.min(0.8, event.size / available))
        changed.Fire()
      }),
    }, [tree, detail])
  }

  function header(view, props) {
    if (!windowVisible) changed.Version()
    const id = props.sessionId
    if (!id || props.active === false) return null
    const server = currentServer(id)
    if (!server) return null
    // A tab switch need not render the old panel or call onClose. PanelState
    // is reactive here; narrow drawers render independently of the side strip.
    if (!layout.Narrow()) {
      withdraw()
      const status = layout.PanelState(tab, id)
      if (owner?.pane === "mobile" || status !== "visible") hide(status !== "closed")
    } else if (owner?.pane !== "mobile") hide(false)
    const i18n = ctx.GetService("I18n")
    const state = family.read(server, id, false)
    const row = state.rows.find((item) => item.id === id)
    const running = state.rows.filter((item) => item.role !== "Main" && (item.running ?? (item.status === "running"))).length
    const context = contextUsage(i18n, row?.context)
    const amount = cost(row?.cost)
    const time = clock(ctx.GetService("System"), row?.updated)
    const model = row?.model || "—"
    const help = [
      "Open Session info", `Model: ${model}`, `Context: ${context ? context.text : "—"}`,
      `Session cost: ${amount} (excludes workers)`, `${running} ${running === 1 ? "agent" : "agents"} running`,
      `Updated: ${time} (last activity, local time)`,
      state.error,
    ].filter(Boolean).join("\n")
    const action = { key: "session-info-header", label: "Open Session info", help, onPress: view.Handler(() => open(id, server)) }
    if (props.compact) return ui.iconButton({ ...action, icon: "info", size: "small" })
    return ui.row({
      ...action, role: "button", focusable: true, h: 24, maxW: 492, px: 8, gap: 8, align: "center",
      radius: 4, hover: "surface-hover", press: "surface-press", hoverTransition: "instant",
    }, [
      ui.icon("info", { size: 16, color: "icon-base" }),
      ui.text(model, titleStyle, { color: "text-chrome", lineHeight: 16, maxW: 144, minW: 0, shrink: true, truncate: true }),
      ui.text(`Ctx ${context ? context.summary : "—"}`, small, { noWrap: true }),
      ui.text(`Session ${amount}`, small, { noWrap: true }),
      ui.text(`${running} running`, small, { noWrap: true, color: running ? "text-interactive" : "text-muted" }),
      ui.text(time, muted, { noWrap: true }),
    ])
  }

  return { render, header, currentServer, hide, close, leave, setWindowVisible, get windowVisible() { return windowVisible } }
}

module.exports = { createPanel }
