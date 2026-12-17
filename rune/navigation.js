const ui = require("@opencode/ui")
const { createPicker } = require("./picker")
const { createChoices } = require("./choices")

/** @param {WindowContext} ctx */
function registerNavigation(ctx, activity) {
  const changed = ctx.CreateSignal()
  const dialog = ctx.GetService("Dialog")
  const toast = ctx.GetService("Toast")
  const title = "Projects and worktrees"
  const id = "projects-and-worktrees"
  let state = "idle"

  ctx.Disposing?.Connect(() => { state = "disposed" })
  const active = () => state !== "disposed" && !dialog.AnyOpen()
  const picker = createPicker(ctx, activity, active, createChoices(ctx))

  // The command and footer share one invocation, including pending server reads.
  async function run() {
    if (state !== "idle" || dialog.AnyOpen()) return
    state = "picking"
    changed.Fire()
    try {
      await picker.projects(title)
    } catch {
      if (active()) toast.Error("Could not load projects and worktrees")
    } finally {
      if (state !== "disposed") {
        state = "idle"
        changed.Fire()
      }
    }
  }

  ctx.AddCommand({ id, title, keywords: "server directory sessions", section: "navigation", run })
  ctx.AddSlot({
    id: "session-navigation",
    at: "sidebar.footer",
    render(view) {
      const loading = state === "picking" && !dialog.AnyOpen()
      return view.Memo("navigation", `${changed.Version()}:${loading}`, () =>
        ui.button({
          key: id, text: title, label: title, icon: "folder", variant: "ghost", w: "full",
          loading, disabled: state !== "idle", onPress: view.Handler(run),
        })
      )
    },
  })
}

module.exports = { registerNavigation }
