import { expect, test } from "bun:test"
import { registerArchive } from "../rune/archive"

function fixture() {
  const rows = { A: { id: "shared", serverId: "A" }, B: { id: "shared", serverId: "B" } }
  const app = { current: "B", url: "https://b", writable: true, requests: [] }
  const services = {
    Sessions: { Routed: () => rows.A, Get: (id, key) => id === "shared" ? rows[key] : undefined },
    Servers: {
      Current: () => app.current,
      List: () => Object.keys(rows).map(key => ({ key, state: "ready" })),
      Endpoint: key => ({ url: key === "A" ? "https://a" : app.url }),
      Health: () => ({ healthy: true }),
    },
    Server: {
      CanWrite: () => app.writable, EncodeUri: encodeURIComponent,
      async RequestAsync(method, path, body, options) {
        app.requests.push([method, options?.server, path, body])
        return { ok: true, json: { data: { id: "older" } } }
      },
    },
    Toast: { Success() {}, Error() {} },
  }
  registerArchive({
    GetService: name => services[name], Disposing: { Connect() {} },
    AddCommand: ({ run }) => { app.command = run },
    AddMenuItem: ({ run }) => { app.row = run },
  })
  return app
}

test("duplicate IDs: command targets A and clicked row targets B", async () => {
  const app = fixture()
  await app.command()
  await app.row("shared")
  expect(app.requests).toStrictEqual(["A", "B"].map(key => ["PATCH", key, "/api/session/shared", { archived: true }]))
})

const older = "/api/session/older"
test.each([
  ["archives on B after switching to A", {}, [["PATCH", "B", older, { archived: true }]]],
  ["skips write after endpoint change", { url: "https://new" }, []],
  ["skips write after permission loss", { writable: false }, []],
])("unindexed row: %s", async (_, change, writes) => {
  const app = fixture()
  const pending = app.row("older")
  Object.assign(app, { current: "A" }, change)
  await pending
  expect(app.requests).toStrictEqual([["GET", "B", older, null], ...writes])
})
