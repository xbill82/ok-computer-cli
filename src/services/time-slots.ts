export interface TimeSlot {
  end: Date
  source: string
  start: Date
  summary: string
}

// Total duration in hours of the union of the slots:
// overlapping slots (e.g. the same meeting in two calendars) are only counted once.
export function countHours(slots: TimeSlot[]): number {
  const sorted = [...slots].sort((a, b) => a.start.getTime() - b.start.getTime())
  let totalMs = 0
  let currentStart: null | number = null
  let currentEnd = 0

  for (const slot of sorted) {
    const start = slot.start.getTime()
    const end = slot.end.getTime()
    if (currentStart === null || start > currentEnd) {
      if (currentStart !== null) totalMs += currentEnd - currentStart
      currentStart = start
      currentEnd = end
    } else {
      currentEnd = Math.max(currentEnd, end)
    }
  }

  if (currentStart !== null) totalMs += currentEnd - currentStart
  return totalMs / (1000 * 60 * 60)
}
