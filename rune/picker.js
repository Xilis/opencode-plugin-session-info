const { readiness, connection } = require("./servers")
const { persistedTime } = require("./activity")
const { timestamp } = require("./time")

const navigation = "Session navigation"
const back = "back"

function basename(path) {
  return path.split(/[/\\]/).filter(Boolean).at(-1) || path
}

function newest(a, b) {
  return b.time - a.time
}

// Rune can derive display names from addresses, and dialog values are searchable.
// Keep URLs, userinfo, query strings and server keys out of the dialog entirely.
function serverOptions(sources) {
  const safe = (text) => text && !/[/@?#=]/.test(text) ? text.trim() : ""
  const names = sources.map((source) => safe(source.name) || "Server")
  return sources.map((source, i) => {
    const name = names[i]
    const duplicate = names.indexOf(name) !== names.lastIndexOf(name)
    return {
      value: `server:${i}`,
      label: duplicate ? `${name} (${i + 1})` : name,
      description: [safe(source.label), source.current && "Current", source.checking && "Checking"].filter(Boolean).join(" · "),
    }
  })
}

// Insert in activity order so every project and directory inherits its newest
// session's position. Use recorded paths, including former worktrees.
function folders(entries, projects) {
  const byID = new Map(projects.map((p) => [p.id, p]))
  const groups = new Map()
  for (const entry of entries) {
    const project = entry.project === "global" ? undefined : byID.get(entry.project)
    const key = project ? `project:${project.id}` : `directory:${entry.directory}`
    if (!groups.has(key)) {
      const root = project?.canonical || entry.directory
      groups.set(key, {
        label: project?.name?.trim() || basename(root),
        description: root,
        entries: [],
        directories: new Map(),
      })
    }
    const group = groups.get(key)
    group.entries.push(entry)
    const path = entry.directory
    if (!group.directories.has(path)) {
      group.directories.set(path, {
        label: path === group.description ? "Main worktree" : basename(path),
        description: path,
        entries: [],
      })
    }
    group.directories.get(path).entries.push(entry)
  }
  return Array.from(groups.values())
}

/** @param {WindowContext} ctx */
function createPicker(ctx, active, choose, load) {
  const servers = ctx.GetService("Servers")
  const server = ctx.GetService("Server")
  const toast = ctx.GetService("Toast")
  const tabs = ctx.GetService("Tabs")

  function ready() {
    const sources = []
    for (const item of servers.List()) {
      const status = readiness(servers, item)
      if (status) sources.push({ ...item, ...status })
    }
    return sources
  }

  function connected(source) {
    if (!active()) return false
    const status = connection(servers, source.key)
    if (status && status.url === source.url) return true
    toast.Info("Server disconnected")
    return false
  }

  async function get(key, path) {
    const result = await server.RequestAsync("GET", path, null, { server: key, timeout: 10 })
    if (!result.ok) throw new Error("Server request failed")
    return result.json
  }

  async function sessions(source, progress) {
    const key = source.key
    let pages = 0
    const entries = new Map()
    const seen = new Set()
    let path = "/api/session?parentID=null&archived=false&order=desc&limit=100"
    while (active()) {
      const page = await get(key, path)
      if (!active()) return
      if (!Array.isArray(page?.data)) throw new Error("Invalid session list")
      for (const info of page.data) {
        if (typeof info?.id !== "string" || !info.id.trim() || info.parentID != null || info.time?.archived != null) continue
        if (typeof info.location?.directory !== "string" || !info.location.directory) continue
        entries.set(info.id, {
          id: info.id,
          project: info.projectID,
          directory: info.location.directory,
          title: info.title?.trim() || `Untitled session (${info.id})`,
          time: persistedTime(info.time),
        })
      }
      progress(++pages, entries.size)
      // The opaque cursor carries the filters and order, even after a short page.
      const next = page.cursor?.next
      if (next == null) break
      if (typeof next !== "string" || !next || seen.has(next)) throw new Error("Invalid session cursor")
      if (!connected(source)) return
      seen.add(next)
      path = `/api/session?cursor=${server.EncodeUri(next)}&limit=100`
    }
    return Array.from(entries.values())
  }

  async function chooseSession(source, title, entries, previous) {
    const key = source.key
    const i18n = ctx.GetService("I18n")
    const system = ctx.GetService("System")
    const matches = new Map()
    const options = entries.map((entry) => {
      const option = {
        value: `session:${entry.id}`,
        label: entry.title,
        description: `${timestamp(i18n, system, entry.time)} · ${entry.directory}`,
        group: "Sessions",
      }
      const display = JSON.stringify([option.label, option.description])
      if (!matches.has(display)) matches.set(display, [])
      matches.get(display).push({ id: entry.id, option })
      return option
    })
    // Only disambiguate visible ties. Extend the suffix when the last six characters also match.
    for (const group of matches.values()) {
      if (group.length < 2) continue
      let length = 6
      while (new Set(group.map((item) => item.id.slice(-length))).size < group.length) length++
      for (const { id, option } of group) option.description = `${id.slice(-length)} · ${option.description}`
    }
    const first = options[0].value
    options.unshift({ value: back, label: `Back to ${previous}`, group: navigation })
    const value = await choose({ title, placeholder: `Search sessions in ${title}`, options, value: first })
    if (!value || !active()) return
    if (value === back) return back
    const selected = entries.find((entry) => `session:${entry.id}` === value)
    if (!selected || !connected(source)) return
    if (!tabs.Open({ server: key, sessionId: selected.id, focus: true })) {
      toast.Error("Could not open session")
    }
  }

  async function chooseFolder(title, items, entries, worktrees) {
    const level = worktrees ? "worktrees" : "projects"
    const group = worktrees ? "Worktrees" : "Projects"
    const options = items.map((item, index) => ({
      value: `folder:${index}`, label: item.label, description: item.description, group,
    }))
    const first = options[0].value
    options.unshift({ label: worktrees ? "Back to projects" : "Back to servers", value: back, group: navigation })
    const all = `All ${level}`
    if (items.length > 1) options.unshift({ label: all, value: "all", group: navigation })
    const value = await choose({
      title, placeholder: `Search ${level} in ${title}`, options, value: items.length > 1 ? "all" : first,
    })
    if (value === back) return back
    if (value === "all") return { label: all, entries }
    return items.find((_, index) => `folder:${index}` === value)
  }

  async function projects(title) {
    while (active()) {
      const sources = ready()
      if (!sources.length) return toast.Info("No connected servers")
      const options = serverOptions(sources)
      const current = sources.findIndex((source) => source.current)
      const value = await choose({
        title, placeholder: "Choose a server", value: options[Math.max(0, current)].value, options,
      })
      const index = options.findIndex((option) => option.value === value)
      if (index < 0) return
      const source = sources[index]
      const key = source.key
      const name = options[index].label
      if (!connected(source)) return
      // An unarchived session can still belong to an archived project.
      const [entries, metadata] = await load(() => connected(source), progress => Promise.all([
        sessions(source, progress),
        get(key, "/api/project?archived=true").catch(() => []),
      ])) ?? []
      if (!entries || !connected(source)) return
      if (!entries.length) {
        toast.Info(`No unarchived sessions on ${name}`)
        if (sources.length === 1) return
        continue
      }

      const items = folders(entries.sort(newest), Array.isArray(metadata) ? metadata : [])
      const path = []
      while (active()) {
        const parent = path.at(-1)
        if (!parent || parent.directories?.size > 1) {
          const choice = parent
            ? await chooseFolder(parent.label, Array.from(parent.directories.values()), parent.entries, true)
            : await chooseFolder(name, items, entries, false)
          if (!choice || !connected(source)) return
          if (choice !== back) {
            path.push(choice)
            continue
          }
          if (!parent) break
        } else {
          const label = path.map((folder) => folder.label).join(" / ")
          const previous = path.length > 1 ? "worktrees" : "projects"
          if (await chooseSession(source, label, parent.entries, previous) !== back) return
          if (!connected(source)) return
        }
        path.pop()
      }
    }
  }

  return { projects }
}

module.exports = { createPicker }
