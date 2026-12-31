import { expect, test } from "bun:test"
import { mergePage, pageSize, update } from "../rune/transcript-model"

function transcript() {
  return { rows: [], rev: 0, activity: { messageTime() {} } }
}

test("a live message at the oldest edge of a full page cannot bridge a history gap", () => {
  const state = transcript()
  const old = { type: "assistant", id: "msg_1", content: [] }
  mergePage(state, { data: [old] }, false, state.rev)
  update(state, "session.step.started", { assistantMessageID: "msg_4" })

  const messages = Array.from({ length: pageSize }, (_, i) => ({
    type: "assistant", id: `msg_${i + 4}`, content: [],
  }))
  const page = { data: messages.toReversed(), cursor: { next: "before_4" } }
  mergePage(state, page, false, state.rev)

  expect(state.rows.map((row) => row.id)).toEqual(messages.map((message) => message.id))
  expect(state.cursor).toBe("before_4")
})

test("opening mid-reply merges overlapping text once and ignores deltas after completion", () => {
  const state = transcript()
  const since = state.rev
  const part = { assistantMessageID: "msg_2", ordinal: 0 }
  update(state, "session.text.delta", { ...part, delta: "tests passed" })

  const content = [{ type: "text", text: "All tests" }]
  const reply = { type: "assistant", id: part.assistantMessageID, content }
  mergePage(state, { data: [reply] }, false, since)
  expect(state.rows[0].parts.map((item) => item.text)).toEqual(["All tests passed"])

  update(state, "session.text.ended", { ...part, text: "All tests passed." })
  update(state, "session.text.delta", { ...part, delta: "passed" })
  expect(state.rows[0].parts[0].text).toBe("All tests passed.")
})
