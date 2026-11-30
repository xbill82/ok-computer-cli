/* eslint-disable complexity */
/* eslint-disable perfectionist/sort-classes */
import type {calendar_v3 as CalendarV3} from '@googleapis/calendar'

import {calendar} from '@googleapis/calendar'
import {confirm, select} from '@inquirer/prompts'
import {Args, Command, Flags} from '@oclif/core'
import {addDays, endOfMonth, format, parseISO, startOfMonth, subMonths} from 'date-fns'
import {exec} from 'node:child_process'
import {promisify} from 'node:util'

const execAsync = promisify(exec)

import {Bundle, getAllBundlesByStatus, getBundleByName, saveBundle} from '../repositories/bundle.repository.js'
import {getAuthClient} from '../services/auth.js'
import {getConfig} from '../services/config.js'
import {fetchIcsSlots} from '../services/ics.js'
import {type TimeSlot, countHours} from '../services/time-slots.js'

export class Hours extends Command {
  static args = {
    query: Args.string({
      description: 'Epic name to search for in event titles',
      required: false,
    }),
  }

  static description = 'Calculate hours spent on epics from Google Calendar events'

  static flags = {
    bundle: Flags.string({
      char: 'b',
      description: 'Bundle name',
      required: false,
    }),
    'end-date': Flags.string({
      char: 'e',
      default: async () => format(new Date(), 'yyyy-MM-dd'),
      description: 'End date (YYYY-MM-DD)',
      required: false,
    }),
    'start-date': Flags.string({
      char: 's',
      description: 'Start date (YYYY-MM-DD). If not provided and bundle is specified, uses bundle start date',
      required: false,
    }),
    timespan: Flags.string({
      char: 't',
      description: 'Timespan to use. Can be "last-week", "last-month", "last-year"',
      options: ['last-week', 'last-month', 'last-year'],
      required: false,
    }),
    verbose: Flags.boolean({
      char: 'v',
      description: 'Shows the matching events',
      required: false,
    }),
  }

  async run(): Promise<void> {
    const {args, flags} = await this.parse(Hours)
    const auth = await getAuthClient()
    const calendarClient = calendar({auth, version: 'v3'})

    let searchQuery = args.query
    let bundle: Bundle | null = null
    // Bundles whose third-party calendar is included in the monthly recap
    let recapBundles: Bundle[] = []

    if (flags.bundle) {
      bundle = await getBundleByName(flags.bundle)
      this.log(`Bundle: ${bundle.toString()}`)
      searchQuery = bundle.query || bundle.name
      if (this.shouldHandleMonthlyRecurrence(flags)) {
        await this.handleMonthlyRecurrence(bundle, flags)
      }
    } else if (!args.query) {
      // eslint-disable-next-line camelcase
      const bundlesResult = await getAllBundlesByStatus('In progress', {page_size: 10})
      if (bundlesResult.bundles.length === 0) {
        this.log('No bundles found')
        return
      }

      const now = new Date()
      const previousMonth = subMonths(now, 1)
      const previousMonthName = format(previousMonth, 'MMMM')
      const previousMonthStart = startOfMonth(previousMonth)
      const previousMonthEnd = endOfMonth(previousMonth)

      const selectedBundleName = await select({
        choices: [
          {
            name: `${previousMonthName} recap`,
            value: `__RECAP__|${format(previousMonthStart, 'yyyy-MM-dd')}|${format(previousMonthEnd, 'yyyy-MM-dd')}`,
          },
          ...bundlesResult.bundles.map((b) => ({
            name: b.name,
            value: b.name,
          })),
        ],
        message: 'Select a bundle:',
      })

      if (selectedBundleName.startsWith('__RECAP__|')) {
        const [, startDateStr, endDateStr] = selectedBundleName.split('|')
        bundle = null
        searchQuery = '*'
        recapBundles = (await getAllBundlesByStatus('In progress')).bundles
        flags['start-date'] = startDateStr
        flags['end-date'] = endDateStr
      } else {
        bundle = await getBundleByName(selectedBundleName)
        searchQuery = bundle.query || bundle.name
        if (this.shouldHandleMonthlyRecurrence(flags)) {
          await this.handleMonthlyRecurrence(bundle, flags)
        }
      }
    }

    let startDate = new Date()
    const endDateString = flags['end-date'] || format(new Date(), 'yyyy-MM-dd')
    const endDate = addDays(parseISO(endDateString), 1)

    if (flags.timespan) {
      const {timespan} = flags
      switch (timespan) {
        case 'last-week': {
          startDate.setDate(startDate.getDate() - 7)
          break
        }

        case 'last-month': {
          startDate.setMonth(startDate.getMonth() - 1)
          break
        }

        case 'last-year': {
          startDate.setFullYear(startDate.getFullYear() - 1)
          break
        }

        default: {
          throw new Error(`Invalid timespan: ${timespan}`)
        }
      }
    } else if (bundle && bundle.recurrence !== 'Monthly') {
      const startDateString = format(bundle.startDate, 'yyyy-MM-dd')
      startDate = parseISO(startDateString)
    } else if (flags['start-date']) {
      startDate = parseISO(flags['start-date'])
    }

    const config = getConfig()
    const calendarId = (config.calendarId as string) || 'primary'

    const emails = this.getUserEmails(config, calendarId)

    const events = await this.listGoogleEvents(calendarClient, calendarId, startDate, endDate)
    const matchingEvents = events.filter(
      (event) =>
        !this.isDeclined(event, emails) &&
        (searchQuery === '*' || event.summary?.toLowerCase().includes(searchQuery?.toLowerCase() ?? '')),
    )

    const slots: TimeSlot[] = matchingEvents.flatMap((event) => {
      if (!event.start?.dateTime || !event.end?.dateTime) return []
      return [
        {
          end: new Date(event.end.dateTime),
          source: calendarId,
          start: new Date(event.start.dateTime),
          summary: event.summary ?? '',
        },
      ]
    })

    const calendarBundles = (bundle ? [bundle] : recapBundles).filter((b) => b.calendarUrl)
    const icsResults = await Promise.allSettled(
      calendarBundles.map((b) =>
        fetchIcsSlots({emails, source: b.name, timeMax: endDate, timeMin: startDate, url: b.calendarUrl}),
      ),
    )
    for (const [index, result] of icsResults.entries()) {
      if (result.status === 'fulfilled') {
        slots.push(...result.value)
        continue
      }

      // Don't block the whole recap because of a single calendar, but never update a bundle with partial data
      if (bundle) throw result.reason
      this.warn(`Calendar of bundle ${calendarBundles[index].name} ignored: ${(result.reason as Error).message}`)
    }

    // Overlapping events (e.g. the same meeting in two calendars) are only counted once
    const totalHours = countHours(slots)

    const totalDays = totalHours / 7
    const totalHoursFormatted = totalHours.toFixed(2)

    this.log(`\nResults for epic: ${searchQuery}`)
    this.log(`Period: ${format(startDate, 'yyyy-MM-dd')} to ${endDateString}`)
    this.log(`Total hours: ${totalHoursFormatted} (${totalDays.toFixed(2)} days)`)

    // Copy total hours to clipboard
    try {
      const {platform} = process
      let copyCommand: string

      switch (platform) {
        case 'darwin': {
          copyCommand = `echo -n "${totalHoursFormatted}" | pbcopy`
          break
        }

        case 'linux': {
          copyCommand = `echo -n "${totalHoursFormatted}" | xclip -selection clipboard`
          break
        }

        case 'win32': {
          copyCommand = `echo ${totalHoursFormatted} | clip`
          break
        }

        default: {
          throw new Error(`Unsupported platform: ${platform}`)
        }
      }

      await execAsync(copyCommand)
      this.log(`\n✓ Total hours (${totalHoursFormatted}) copied to clipboard`)
    } catch (error) {
      // Silently fail if clipboard copy doesn't work
      this.debug(`Failed to copy to clipboard: ${error}`)
    }

    if (bundle) {
      bundle.spentDays = Math.round(totalDays)

      // Check if total days exceed estimation
      if (totalDays > bundle.estimatedDays) {
        this.log(`\n⚠️  Warning: Total days (${totalDays.toFixed(2)}) exceed estimation (${bundle.estimatedDays})`)
      }

      // Skip saving for recurrent bundles
      if (bundle.recurrence !== 'Monthly') {
        const confirmUpdate = await confirm({message: 'Do you want to update the bundle?'})
        if (confirmUpdate) {
          await saveBundle(bundle)
          this.log(`\nBundle updated: ${bundle.toString()}`)
        }
      }
    }

    if (flags.verbose) {
      this.log(`\nMatching events:`)
      this.printSlots(slots)
    }
  }

  private shouldHandleMonthlyRecurrence(flags: Record<string, unknown>): boolean {
    // Skip monthly recurrence if timespan or start-date are explicitly provided
    if (flags.timespan || flags['start-date']) {
      return false
    }

    // Skip if end-date was explicitly set (different from today's default)
    const endDateString = flags['end-date'] as string | undefined
    if (endDateString) {
      const today = format(new Date(), 'yyyy-MM-dd')
      if (endDateString !== today) {
        return false
      }
    }

    return true
  }

  private async handleMonthlyRecurrence(
    bundle: Awaited<ReturnType<typeof getBundleByName>>,
    flags: Record<string, unknown>,
  ): Promise<void> {
    if (bundle.recurrence === 'Monthly') {
      const monthSelection = await select({
        choices: [
          {name: 'Current month', value: 'current'},
          {name: 'Last month', value: 'last'},
        ],
        message: 'Select month:',
      })

      const now = new Date()
      const targetMonth = monthSelection === 'current' ? now : subMonths(now, 1)

      const monthStart = startOfMonth(targetMonth)
      const monthEnd = endOfMonth(targetMonth)

      flags['start-date'] = format(monthStart, 'yyyy-MM-dd')
      flags['end-date'] = format(monthEnd, 'yyyy-MM-dd')
    }
  }

  private printSlots(slots: TimeSlot[]): void {
    const sorted = [...slots].sort((a, b) => a.start.getTime() - b.start.getTime())
    for (const slot of sorted) {
      this.log(`- ${format(slot.start, 'yyyy-MM-dd HH:mm')} - ${slot.summary} (${slot.source})`)
    }
  }

  private async listGoogleEvents(
    calendarClient: CalendarV3.Calendar,
    calendarId: string,
    timeMin: Date,
    timeMax: Date,
  ): Promise<CalendarV3.Schema$Event[]> {
    const events: CalendarV3.Schema$Event[] = []
    let pageToken: string | undefined

    do {
      // eslint-disable-next-line no-await-in-loop
      const response = await calendarClient.events.list({
        calendarId,
        maxResults: 2500,
        orderBy: 'startTime',
        pageToken,
        singleEvents: true,
        timeMax: timeMax.toISOString(),
        timeMin: timeMin.toISOString(),
      })
      events.push(...(response.data.items || []))
      pageToken = response.data.nextPageToken ?? undefined
    } while (pageToken)

    return events
  }

  // Emails identifying the user as an attendee, used to exclude declined invitations.
  // Configurable via "emails" in the config file, defaults to the calendar id.
  private getUserEmails(config: Record<string, unknown>, calendarId: string): string[] {
    const emails = Array.isArray(config.emails) ? (config.emails as string[]) : [calendarId]
    return emails.filter((email) => email.includes('@')).map((email) => email.toLowerCase())
  }

  private isDeclined(event: CalendarV3.Schema$Event, emails: string[]): boolean {
    return (event.attendees ?? []).some(
      (attendee) =>
        (attendee.self || emails.includes(attendee.email?.toLowerCase() ?? '')) && attendee.responseStatus === 'declined',
    )
  }
}
