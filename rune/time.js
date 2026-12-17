// Rune's localized time omits seconds. Apply the offset at the event itself
// so daylight saving changes and non-whole-hour zones use the right wall clock.
function clock(system, ms) {
  if (!Number.isFinite(ms)) return "—"
  const local = Math.floor(ms / 1000) + system.UtcOffset(ms)
  const seconds = ((local % 86400) + 86400) % 86400
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, "0")).join(":")
}

function timestamp(i18n, system, ms) {
  return Number.isFinite(ms) ? `${i18n.Date(ms, "monthDayYear")}  ${clock(system, ms)}` : "—"
}

module.exports = { clock, timestamp }
