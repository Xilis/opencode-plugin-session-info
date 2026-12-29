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
  const sessions = ctx.GetService("Sessions")
  const layout = ctx.GetService("Layout")
  const prefs = ctx.GetService("Store").Value("prefs", { autoOpen: false })
  const activity = createActivity(ctx)
  const family = createFamily(ctx, activity)
  const transcript = createTranscript(ctx, activity)
  const panel = createPanel(ctx, family, transcript, show)

  function show(sessionId) {
    if (!sessionId) return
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
    onClose: () => panel.clear(),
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

  registerNavigation(ctx, activity)
  registerArchive(ctx)

  // RoutedChanged can also report metadata loading or a move. A manual close
  // lasts for the rest of the visit, including a change to the preference.
  let visit = ""
  function enter() {
    // The change payload omits serverId in 2.6.1. Read the full route instead.
    const session = sessions.Routed()
    const next = session?.id ? `${session.serverId}\n${session.id}` : ""
    if (visit === next) return
    if (visit) panel.clear()
    visit = next
    if (!next) return
    if (prefs.Get().autoOpen === true && !layout.Narrow()) {
      show(session.id)
    } else if (layout.PanelState(tab, session.id) === "closed") {
      // Rune's append mode alone still selects the tab; background keeps focus.
      layout.OpenPanel(tab, { sessionId: session.id, mode: "append", background: true })
    }
  }
  sessions.RoutedChanged.Connect(enter)
  enter()
})
