const ui = require("@opencode/ui")
const { createPicker } = require("./picker")
const { createChoices } = require("./choices")

/** @param {WindowContext} ctx */
function registerNavigation(ctx, activity) {
  const changed = ctx.CreateSignal()
  const dialog = ctx.GetService("Dialog")
  const app = ctx.GetService("App")
  const servers = ctx.GetService("Servers")
  const toast = ctx.GetService("Toast")
  const choices = createChoices(ctx)
  const title = "Projects and worktrees"
  const id = "projects-and-worktrees"
  const loading = "loading-sessions"
  let current
  let disposed = false

  function closeProgress(job) {
    if (!job.progress) return
    job.watch?.Disconnect()
    job.progress = undefined
    if (dialog.IsOpen(loading)) dialog.Close()
  }

  function finish(job) {
    if (current !== job) return
    current = undefined
    job.route.Disconnect()
    job.visibility.Disconnect()
    closeProgress(job)
    if (!disposed) changed.Fire()
  }

  function cancel(job) {
    if (!job || job !== current) return
    finish(job)
    choices.cancel()
    task.cancel(job.task)
  }

  ctx.Disposing.Connect(() => {
    disposed = true
    cancel(current)
  })

  ctx.AddDialog({
    id: loading, title, size: "normal",
    onDismiss: () => { if (current?.progress) cancel(current) },
    render(view) {
      const job = current
      if (!job?.progress) return null
      const { pages, count } = job.progress
      return view.Memo(loading, changed.Version(), () => ui.col({ w: "full", pad: 16, gap: 12 }, [
        ui.text("Loading sessions…", { size: 16, weight: "semibold", color: "text-strong" }),
        ui.row({ w: "full", align: "center", gap: 12 }, [
          ui.text(`${count} session${count === 1 ? "" : "s"} · ${pages} page${pages === 1 ? "" : "s"}`,
            { color: "text-muted" }, { grow: 1 }),
          ui.button({ key: "cancel", text: "Cancel", onPress: view.Handler(() => cancel(job)) }),
        ]),
      ]))
    },
  })

  // Both entry points own the same task. A late response from a cancelled task
  // must not resume in the next invocation, even if its loading dialog is open.
  function run() {
    if (disposed || current || dialog.AnyOpen()) return
    const job = {}
    current = job
    changed.Fire()
    const active = () => current === job && (job.progress ? dialog.IsOpen(loading) : !dialog.AnyOpen())
    const route = app.Route()
    job.route = app.RouteChanged.Connect(() => {
      const next = app.Route()
      if (next.kind !== route.kind || next.server !== route.server || next.sessionId !== route.sessionId) cancel(job)
    })
    job.visibility = app.VisibilityChanged.Connect(visible => {
      if (!visible) cancel(job)
    })

    async function load(connected, read) {
      job.progress = { pages: 0, count: 0 }
      changed.Fire()
      dialog.Open(loading)
      // Open and Close are queued. Check ownership after the host commits each.
      await task.wait()
      if (!connected()) return
      job.watch = servers.Changed.Connect(() => {
        if (!connected()) cancel(job)
      })
      const data = await read((pages, count) => {
        if (!active()) return
        job.progress = { pages, count }
        changed.Fire()
      })
      if (!active()) return
      closeProgress(job)
      await task.wait()
      return data
    }

    job.task = task.spawn(async () => {
      try {
        await createPicker(ctx, activity, active, choices.choose, load).projects(title)
      } catch {
        if (active()) toast.Error("Could not load projects and worktrees")
      } finally {
        finish(job)
      }
    })
  }

  ctx.AddCommand({ id, title, keywords: "server directory sessions", section: "navigation", run })
  ctx.AddSlot({
    id: "session-navigation",
    at: "sidebar.footer",
    render(view) {
      return view.Memo("navigation", changed.Version(), () =>
        ui.button({
          key: id, text: title, label: title, icon: "folder", variant: "ghost", w: "full",
          disabled: !!current, onPress: view.Handler(run),
        })
      )
    },
  })
}

module.exports = { registerNavigation }
