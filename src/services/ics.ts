import ICAL from 'ical.js'

import type {TimeSlot} from './time-slots.js'

// Safety net against unbounded RRULEs (e.g. a daily event with no end date started years ago)
const MAX_OCCURRENCES = 10_000

function isDeclined(event: ICAL.Event, emails: string[]): boolean {
  return event.attendees.some((attendee) => {
    const email = String(attendee.getFirstValue()).replace(/^mailto:/i, '').toLowerCase()
    const partstat = String(attendee.getParameter('partstat') ?? '').toUpperCase()
    return emails.includes(email) && partstat === 'DECLINED'
  })
}

function isCancelled(event: ICAL.Event): boolean {
  return String(event.component.getFirstPropertyValue('status') ?? '').toUpperCase() === 'CANCELLED'
}

interface IcsQuery {
  // Emails identifying the user as an attendee, used to exclude declined invitations
  emails: string[]
  // Label of the calendar, shown in the verbose output
  source: string
  timeMax: Date
  timeMin: Date
  url: string
}

function toSlot(event: ICAL.Event, start: ICAL.Time, end: ICAL.Time, {emails, source}: IcsQuery): TimeSlot | null {
  // All-day events are not counted, consistently with Google Calendar events
  if (start.isDate || isCancelled(event) || isDeclined(event, emails)) return null
  return {end: end.toJSDate(), source, start: start.toJSDate(), summary: event.summary}
}

// Fetches an ICS feed and returns the timed events overlapping [timeMin, timeMax[,
// with recurring events expanded and declined invitations excluded.
export async function fetchIcsSlots(query: IcsQuery): Promise<TimeSlot[]> {
  const {source, timeMax, timeMin, url} = query

  const response = await fetch(url.replace(/^webcal:\/\//i, 'https://'))
  if (!response.ok) {
    throw new Error(`Unable to fetch calendar ${source} (${response.status} ${response.statusText})`)
  }

  const root = new ICAL.Component(ICAL.parse(await response.text()))

  for (const vtimezone of root.getAllSubcomponents('vtimezone')) {
    ICAL.TimezoneService.register(vtimezone)
  }

  // Group VEVENTs by UID: the master event and its exceptions (RECURRENCE-ID) share the same UID
  const masters = new Map<string, ICAL.Event>()
  const exceptions: ICAL.Event[] = []
  for (const vevent of root.getAllSubcomponents('vevent')) {
    const event = new ICAL.Event(vevent)
    if (event.isRecurrenceException()) {
      exceptions.push(event)
    } else {
      masters.set(event.uid, event)
    }
  }

  const orphans: ICAL.Event[] = []
  for (const exception of exceptions) {
    const master = masters.get(exception.uid)
    if (master) {
      master.relateException(exception)
    } else {
      orphans.push(exception)
    }
  }

  const overlaps = (slot: TimeSlot | null): slot is TimeSlot =>
    slot !== null && slot.end > timeMin && slot.start < timeMax

  const slots: TimeSlot[] = []

  for (const event of [...masters.values(), ...orphans]) {
    if (!event.isRecurring()) {
      const slot = toSlot(event, event.startDate, event.endDate, query)
      if (overlaps(slot)) slots.push(slot)
      continue
    }

    const iterator = event.iterator()
    let occurrence: ICAL.Time | null
    let count = 0
    while ((occurrence = iterator.next()) && count++ < MAX_OCCURRENCES) {
      if (occurrence.toJSDate() >= timeMax) break
      const details = event.getOccurrenceDetails(occurrence)
      const slot = toSlot(details.item, details.startDate, details.endDate, query)
      if (overlaps(slot)) slots.push(slot)
    }
  }

  return slots
}
