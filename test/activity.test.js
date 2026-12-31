import { expect, test } from "bun:test"
import { createActivity } from "../rune/activity"
import { createFamily } from "../rune/family"

function setup() {
  let listener, detail
  const type = "session.usage.updated"
  const ignore = { Connect() {} }
  function connect(fn) {
    listener = fn
    return { Disconnect() { listener = undefined } }
  }
  const Server = {
    Connected: ignore, EncodeUri: encodeURIComponent,
    OnEvent: name => name === type ? { Connect: connect } : ignore,
    Resource(path, version, items, options) {
      expect([options.server, path]).toEqual(["remote", "/api/session/main"])
      return detail
    },
  }
  const ctx = {
    GetService: name => ({ Server, Sessions: { Get: () => null } })[name],
    CreateSignal: () => ({ Fire() {}, Version() {} }),
  }
  const activity = createActivity(ctx)
  const family = createFamily(ctx, activity)
  function header(status = "ready", cost = 1) {
    detail = { status, json: { data: { id: "main", cost } } }
    return family.read("remote", "main", false).rows[0].cost
  }
  const send = (sessionID, serverId = "remote", cost = 3) => listener({ type, serverId, data: { sessionID, cost } })
  return { activity, header, send, retry: family.retry, connected: () => !!listener }
}

test.each([[undefined, 5], [7, 7]])("Retry with usage update %p while loading shows cost %i", (update, expected) => {
  const { header, send, retry } = setup()
  expect(header()).toBe(1)
  send("main")
  expect(header("error")).toBe(3)
  retry()
  expect(header("loading")).toBe(3)
  if (update !== undefined) send("main", "remote", update)
  expect(header("ready", 5)).toBe(expected)
})

test("a header redraw keeps worker usage subscribed until the panel hides", () => {
  const { activity, header, send, connected } = setup()
  const seen = []
  activity.sessionEvent("usage.updated").Connect(event => seen.push(event.data.sessionID))
  expect(connected()).toBe(false)
  activity.watch("remote", "main", true)
  activity.include("worker")
  header()
  send("worker", "local")
  send("other")
  expect(seen).toEqual([])
  send("worker")
  expect(seen).toEqual(["worker"])
  activity.hidePanel()
  send("worker")
  send("main")
  expect(seen).toEqual(["worker", "main"])
  activity.clearWatch()
  expect(connected()).toBe(false)
})
