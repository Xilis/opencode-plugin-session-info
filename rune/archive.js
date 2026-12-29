/** @param {WindowContext} ctx */
function registerArchive(ctx) {
  const sessions = ctx.GetService("Sessions")
  const servers = ctx.GetService("Servers")
  const server = ctx.GetService("Server")
  const toast = ctx.GetService("Toast")
  const failed = "Could not archive session"
  const unavailable = "Reconnect to the session's server and try again."
  const unknown = "Open the session on its server and try again."

  /** @param {number} status */
  function requestFailed(status) {
    if (status === 404) return toast.Error(failed, "The session or its folder was not found.")
    if (status === 401 || status === 403) return toast.Error(failed, "Check your access to this server.")
    toast.Error(failed, status ? `The server returned HTTP ${status}.` : unavailable)
  }

  /**
   * @param {string | undefined} id
   * @param {string | null | undefined} key
   */
  async function archive(id, key) {
    if (!id || !key) return toast.Error(failed, unknown)
    if (!server.CanWrite()) return toast.Error(failed, "This window is read-only.")

    const ready = servers.List().some((item) => item.key === key && item.state === "ready")
    if (!ready || !servers.Endpoint(key) || servers.Health(key)?.healthy === false) {
      return toast.Error(failed, unavailable)
    }

    try {
      const path = `/api/session/${server.EncodeUri(id)}`
      const options = { server: key, timeout: 10 }
      const session = sessions.Get(id, key)
      if (session) {
        if (session.id !== id || session.serverId !== key) return toast.Error(failed, unknown)
      } else {
        // Home can show project sessions outside Desktop's recent-session index.
        const found = await server.RequestAsync("GET", path, null, options)
        if (!found.ok) return requestFailed(found.status)
        if (found.json?.data?.id !== id) return toast.Error(failed, unknown)
      }

      const result = await server.RequestAsync("PATCH", path, { archived: true }, options)
      if (!result.ok) return requestFailed(result.status)
      toast.Success("Session archived")
    } catch {
      toast.Error(failed, "Check the server connection and the plugin's write permission.")
    }
  }

  ctx.AddCommand({
    id: "archive",
    title: "Archive session",
    section: "session",
    requiresSession: true,
    run() {
      const session = sessions.Routed()
      return archive(session?.id, session?.serverId)
    },
  })

  // Older hosts still load newer minor contracts, but 1.22 runs row actions on the active server.
  if (Number(ctx.contract.split(".")[1]) < 23) return
  ctx.AddMenuItem({
    menu: "session.row",
    id: "archive",
    title: "Archive",
    icon: "archive",
    // Desktop checks out the clicked row's server only for the synchronous part of run.
    run: (id) => archive(id, servers.Current()),
  })
}

module.exports = { registerArchive }
