const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { createActivity } = require("./activity")
const { createFamily } = require("./family")
const { createPanel } = require("./panel")
const { createTranscript } = require("./transcript")
const { registerNavigation } = require("./navigation")
const { registerArchive } = require("./archive")

const tab = "session-info"
const title = "Session info"
const setting = {
  id: "session-info-auto-open",
  title: "Automatically open Session info",
  description: "Show the panel when entering a session on a wide screen.",
}

module.exports = plugin.defineWindow((ctx) => {
  // Earlier hosts run row actions on the active server, even for a remote row.
  const version = /^1\.([1-9]\d*)$/.exec(ctx.contract)
  if (!version || Number(version[1]) < 23) throw new Error("Session info requires Desktop contract 1.23 or later")

  const app = ctx.GetService("App")
  const sessions = ctx.GetService("Sessions")
  const layout = ctx.GetService("Layout")
  const prefs = ctx.GetService("Store").Value("prefs", { autoOpen: false })
  const activity = createActivity(ctx)
  const family = createFamily(ctx, activity)
  const transcript = createTranscript(ctx, activity)
  const panel = createPanel(ctx, family, transcript, activity, tab, show)

  let visit = ""
  let handled = false

  function show(sessionId, owner) {
    const server = panel.currentServer(sessionId)
    if (!server || (owner && owner !== server)) return
    layout.OpenPanel(tab, { sessionId, mode: layout.Narrow() ? "open" : "select" })
  }

  ctx.AddPanel({
    id: tab,
    title,
    description: "Session activity, costs and worker conversations",
    icon: "info",
    launcher: false,
    pane: "side",
    mobile: { kind: "menu", title, icon: "info", order: 100 },
    render: panel.render,
    onClose(props) {
      if (panel.currentServer(props?.sessionId)) handled = true
      panel.close(props)
    },
  })
  ctx.AddSlot({ id: "metrics", at: "session.header", render: panel.header })
  ctx.AddCommand({
    id: "open",
    title,
    section: "session",
    slash: { name: "session-info" },
    requiresSession: true,
    run: () => show(sessions.Routed()?.id),
  })
  ctx.AddMenuItem({
    menu: "session.panel",
    id: "open",
    title,
    icon: "info",
    keybind: `${ctx.id}.open`,
    opened: (id) => layout.PanelState(tab, id) !== "closed",
    run: (id) => show(id || sessions.Routed()?.id),
  })
  ctx.AddSettingsPage({
    id: tab,
    page: "general",
    title,
    entries: [setting],
    render(view) {
      return view.Memo("preferences", prefs.Version(), () =>
        ui.settingsList({ key: "session-info-settings", title }, [
          ui.settingsRow(setting, ui.switch({
            key: setting.id,
            label: setting.title,
            checked: prefs.Get().autoOpen === true,
            onChange: view.Handler((event) => prefs.Set({ autoOpen: event.checked === true })),
          })),
        ])
      )
    },
  })

  registerNavigation(ctx)
  registerArchive(ctx)

  function enter() {
    if (!panel.windowVisible) return
    const route = app.Route()
    // Settings covers the session without ending the visit.
    if (route.kind === "settings") return panel.leave()

    // A restored panel can already be watching a route before Sessions.Routed
    // has metadata. Only changing the route ends that visit.
    const next = route.kind === "session" ? `${route.server}\n${route.sessionId}` : ""
    if (visit !== next) {
      panel.leave()
      visit = next
      handled = false
    }
    if (!visit || handled) return
    const session = sessions.Routed()
    if (!session?.serverId || session.serverId !== panel.currentServer(session.id, route)) return
    handled = true
    if (prefs.Get().autoOpen === true && !layout.Narrow()) {
      show(session.id)
    } else if (layout.PanelState(tab, session.id) === "closed") {
      // Rune's append mode alone still selects the tab; background keeps focus.
      layout.OpenPanel(tab, { sessionId: session.id, mode: "append", background: true })
    }
  }
  app.VisibilityChanged.Connect((shown) => {
    panel.setWindowVisible(shown)
    if (shown) enter()
  })
  app.RouteChanged.Connect(enter)
  sessions.RoutedChanged.Connect(enter)
  enter()
})
