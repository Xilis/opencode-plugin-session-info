const ui = require("@opencode/ui")

const id = "session-choices"
const rowHeight = 42
const muted = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", truncate: true })

/** @param {WindowContext} ctx */
function createChoices(ctx) {
  const dialog = ctx.GetService("Dialog")
  const editor = ctx.CreateEditor("")
  const changed = ctx.CreateSignal()
  let page
  let sequence = 0

  function finish(value, dismissed = false) {
    if (!page) return
    const { resolve } = page
    page = undefined
    if (!dismissed && dialog.IsOpen(id)) dialog.Close()
    resolve(value)
  }

  function filter(text) {
    if (!page) return
    const query = text.trim().toLowerCase()
    page.results = query ? page.items.filter((item) =>
      item.label.toLowerCase().includes(query) || item.description?.toLowerCase().includes(query)
    ) : page.items
    // ArrowDown from All goes straight to the first result. ArrowUp reaches Back.
    page.index = query ? 0 : page.initial
    page.version = ++sequence
    page.first = 0
    page.last = page.results.length
    changed.Fire()
  }

  editor.Changed.Connect(filter)
  editor.KeyPressed.Connect((key) => {
    if (!page?.results.length) return
    const delta = key === "ArrowUp" ? -1 : 1
    page.index = Math.max(-page.actions.length, Math.min(page.results.length - 1, page.index + delta))
    changed.Fire()
  })

  function render(view) {
    const state = page
    if (!state) return null
    const { spec, actions, results, index, version, first, last } = state
    const handle = (action) => view.Handler((event) => {
      if (page === state && page.version === version) action(event)
    })
    const selected = index < 0 ? actions[-index - 1] : results[index]
    const count = results.length
    const range = first || last < count ? `${first + 1}–${last} of ${count}` : String(count)
    const noun = state.group.toLowerCase()
    const hint = last < count ? "Scroll for more ↓" : first ? "Scroll up ↑" : ""
    const submit = handle(() => { if (selected) finish(selected.value) })
    const list = count ? ui.virtualList({
      key: `choices-${version}`, w: "full", grow: 1, minH: 0, pr: 6, count,
      version: `${version}:${index}`, estimatedRowHeight: rowHeight, scrollToIndex: Math.max(0, index),
      onVisibleRows: handle((event) => {
        if (state.first === event.first && state.last === event.last) return
        state.first = event.first
        state.last = event.last
        changed.Fire()
      }),
      renderRow(i) {
        const item = results[i]
        return ui.option({
          key: `choice-${i}`, label: item.label, selected: index === i, help: item.description,
          w: "full", h: rowHeight, px: 10, py: 4, radius: 6, direction: "col",
          fill: index === i ? "accent-subtle" : undefined, hover: "surface-hover", press: "surface-press",
          onPress: handle(() => finish(item.value)),
        }, [
          ui.text(item.label, { size: 13, weight: "medium", lineHeight: 18, color: "text-strong", truncate: true, w: "full" }),
          item.description && ui.text(item.description, muted, { w: "full" }),
        ])
      },
    }) : ui.col({ grow: 1, align: "center", justify: "center" }, [ui.text("No matches", muted)])

    return ui.col({ w: "full", h: "full", pad: 16, gap: 10 }, [
      ui.row({ w: "full", align: "center", gap: 10 }, [
        ui.text(state.group, { size: 16, weight: "semibold", color: "text-strong" }),
        ui.text(spec.title, muted, { grow: 1, minW: 0, shrink: true }),
        ui.iconButton({ key: "choices-close", icon: "close", label: "Close", size: "small", variant: "ghost", onPress: handle(() => finish(null)) }),
      ]),
      ui.field({
        key: "choices-search", w: "full", editor, icon: "magnifying-glass", clearable: !!editor.Text(),
        label: spec.placeholder, placeholder: spec.placeholder, keys: ["ArrowUp", "ArrowDown"], onSubmit: submit,
      }),
      actions.length > 0 && ui.row({ w: "full", gap: 8 }, actions.map((item) => ui.button({
        key: item.value, text: item.label, size: "small", variant: item === selected ? "contrast" : "neutral",
        onPress: handle(() => finish(item.value)),
      }))),
      ui.listbox({ w: "full", grow: 1, minH: 0, label: state.group }, [list]),
      ui.row({ w: "full", align: "center", gap: 12 }, [
        ui.text(`${range} ${count === 1 ? noun.slice(0, -1) : noun}`, muted, { grow: 1 }),
        hint && ui.text(hint, muted),
        count > 0 && ui.text("↑ ↓ Navigate   Enter Select", muted, { shrink: true, minW: 0 }),
      ]),
    ])
  }

  ctx.AddDialog({
    id, title: "Projects and worktrees", size: "large",
    render: (view) => view.Memo(id, `${changed.Version()}:${editor.Version()}`, () => render(view)),
    onDismiss: () => finish(null, true),
  })

  async function choose(spec) {
    const split = spec.options.findIndex((item) => item.group !== "Session navigation")
    const actions = spec.options.slice(0, split)
    const items = spec.options.slice(split)
    const group = items[0].group || "Servers"
    editor.SetText("")
    const action = actions.findIndex((item) => item.value === spec.value)
    const initial = action >= 0 ? -action - 1 : Math.max(0, items.findIndex((item) => item.value === spec.value))
    const choice = await new Promise(resolve => {
      page = { spec, actions, items, group, initial, resolve }
      filter("")
      dialog.Open(id)
      editor.Focus()
    })
    // Let the host commit Close before the picker checks for competing dialogs.
    await task.wait()
    return choice
  }

  return { choose, cancel: () => finish(null) }
}

module.exports = { createChoices }
