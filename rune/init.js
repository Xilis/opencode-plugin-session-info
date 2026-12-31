const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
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
  // Earlier hosts can archive a session with the same ID on the wrong server.
  if (Number(ctx.contract.split(".")[1]) < 23) throw new Error("Session info requires Desktop contract 1.23 or later")

  const sessions = ctx.GetService("Sessions")
  const layout = ctx.GetService("Layout")
  const prefs = ctx.GetService("Store").Value("prefs", { autoOpen: false })
  const family = createFamily(ctx)
  const transcript = createTranscript(ctx, family)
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
    onClose() {
      family.close()
      panel.clear()
    },
  })
  ctx.AddSlot({
    id: "metrics",
    at: "session.header",
    render(view, props) {
      // Hiding the side pane or selecting another tab doesn't fire onClose.
      // PanelState is reactive here; narrow windows use a separate drawer.
      if (props.active && !layout.Narrow() && layout.PanelState(tab, props.sessionId) !== "visible") {
        family.close()
        transcript.clear()
      }
      return panel.header(view, props)
    },
  })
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

  // RoutedChanged can also report metadata loading or a move. A manual close
  // lasts for the rest of the visit, including a change to the preference.
  let visit = ""
  function enter() {
    // RoutedChanged omits the server ID. Read the full route.
    const session = sessions.Routed()
    const next = session?.id ? `${session.serverId}\n${session.id}` : ""
    if (visit === next) return
    if (visit) {
      family.reset()
      panel.clear()
    }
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
  // RoutedChanged can miss a server switch with the same ID and directory.
  ctx.GetService("Tabs").Changed.Connect(enter)
  enter()
})
