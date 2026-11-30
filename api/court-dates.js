// Private, read-only iCalendar feed of upcoming court dates, for subscribing
// in Google Calendar ("From URL"). Served at /api/court-dates?token=...
//
// Protected only by a long random token in COURT_CALENDAR_TOKEN (Vercel env
// var). A missing or wrong token gets a 404 with no body — never a 401/403,
// which would confirm the endpoint exists.
//
// Reads with the service-role key (SUPABASE_SERVICE_ROLE_KEY, Vercel env var
// — same key the nightly backup uses) so it bypasses RLS: there is no signed-in
// user in this request. Never exposed to the browser bundle, never logged.
//
// Deliberately minimal: only last_name (plus a first-initial when two same-
// day clients share it), relieved_closed, and the one next_events row's
// event_date/event_time/courtroom are selected. No first name, charge, case
// number, warrant/booking info, docket free text, judge, or notes ever
// leaves this endpoint — the link can be seen by anyone who has it.
//
// Title format: "Lastname, time, courtroom" — e.g. "Anderson, 9, 5C". Time
// is omitted on an all-day (no stored time) event: "Anderson, 5C". Two
// clients with the same last name on the same day both get a first initial:
// "Anderson J., 9, 5C".

import { createClient } from '@supabase/supabase-js'
import { timingSafeEqual } from 'node:crypto'

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://afhzkqjrciyoeizrpaxt.supabase.co'
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
const FEED_TOKEN = process.env.COURT_CALENDAR_TOKEN

const TIME_ZONE = 'America/Chicago'
const LOOKBACK_DAYS = 14
const EVENT_HOURS = 1

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8')
  const bufB = Buffer.from(String(b ?? ''), 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

// "6/7/2026" -> { y: 2026, m: 6, d: 7 }, or null if unparseable.
export function parseMDY(text) {
  if (!text) return null
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text.trim())
  if (!match) return null
  const m = Number(match[1])
  const d = Number(match[2])
  const y = Number(match[3])
  if (m < 1 || m > 12 || d < 1 || d > 31) return null
  return { y, m, d }
}

// "9:05 AM" -> { hh: 9, mm: 5 } in 24h, or null if unparseable.
export function parseTime(text) {
  if (!text) return null
  const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(text.trim())
  if (!match) return null
  let hh = Number(match[1])
  const mm = Number(match[2])
  const isPM = match[3].toUpperCase() === 'PM'
  if (hh < 1 || hh > 12 || mm < 0 || mm > 59) return null
  if (hh === 12) hh = 0
  if (isPM) hh += 12
  return { hh, mm }
}

// Offset (minutes, east-of-UTC positive) of `timeZone` at the instant `date`.
function tzOffsetMinutes(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date)
  const map = {}
  for (const p of parts) map[p.type] = p.value
  const asUTC = Date.UTC(
    Number(map.year), Number(map.month) - 1, Number(map.day),
    Number(map.hour) === 24 ? 0 : Number(map.hour), Number(map.minute), Number(map.second),
  )
  return (asUTC - date.getTime()) / 60000
}

// Local wall-clock time in `timeZone` -> the correct UTC instant, DST included.
function zonedTimeToUtc(y, m, d, hh, mm, timeZone) {
  const guess = Date.UTC(y, m - 1, d, hh, mm, 0)
  const offset = tzOffsetMinutes(new Date(guess), timeZone)
  return new Date(guess - offset * 60000)
}

// Today's date (Chicago) as a UTC-midnight marker, for day-granularity range checks.
export function chicagoTodayUtcMidnight() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date())
  const map = {}
  for (const p of parts) map[p.type] = p.value
  return Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day))
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function formatUtcStamp(date) {
  return (
    date.getUTCFullYear() +
    pad2(date.getUTCMonth() + 1) +
    pad2(date.getUTCDate()) +
    'T' +
    pad2(date.getUTCHours()) +
    pad2(date.getUTCMinutes()) +
    pad2(date.getUTCSeconds()) +
    'Z'
  )
}

function formatDateOnly(y, m, d) {
  return `${y}${pad2(m)}${pad2(d)}`
}

// RFC 5545 TEXT escaping.
function icsEscapeText(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n')
}

// Fold a content line at 75 octets, continuation lines prefixed with a space.
function foldLine(line) {
  if (line.length <= 75) return line
  let out = line.slice(0, 75)
  let rest = line.slice(75)
  while (rest.length > 0) {
    out += '\r\n ' + rest.slice(0, 74)
    rest = rest.slice(74)
  }
  return out
}

function lastNameOf(client) {
  return (client.last_name || '').trim()
}

function firstInitialOf(client) {
  return (client.first_name || '').trim().charAt(0).toUpperCase()
}

// 24h {hh, mm} -> "9", "9:30", "1", "1:30" — 12-hour, no AM/PM, minutes
// shown only when non-zero.
export function formatTime(time) {
  if (!time) return null
  const hour12 = time.hh % 12 || 12
  return time.mm === 0 ? `${hour12}` : `${hour12}:${pad2(time.mm)}`
}

// "Anderson", "Anderson, 9, 5C", or "Anderson J., 9, 5C" when `showInitial`
// disambiguates same-day same-last-name clients. Last name only — never the
// first name, except as the single disambiguating initial.
export function buildSummary(client, event, showInitial) {
  const lastName = lastNameOf(client) || '?'
  const initial = showInitial ? firstInitialOf(client) : ''
  const namePart = initial ? `${lastName} ${initial}.` : lastName

  const parts = [namePart]
  const timeText = formatTime(parseTime(event.event_time))
  if (timeText) parts.push(timeText)
  const courtroom = (event.courtroom || '').trim()
  if (courtroom) parts.push(courtroom)
  return parts.join(', ')
}

export function buildEvent(client, event, summary) {
  const date = parseMDY(event.event_date)
  if (!date) return null

  const uid = `court-${client.id}@general-sessions-app.vercel.app`
  const dtstamp = formatUtcStamp(new Date())

  const time = parseTime(event.event_time)

  const lines = ['BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${dtstamp}`]

  if (time) {
    const start = zonedTimeToUtc(date.y, date.m, date.d, time.hh, time.mm, TIME_ZONE)
    const end = new Date(start.getTime() + EVENT_HOURS * 60 * 60 * 1000)
    lines.push(`DTSTART:${formatUtcStamp(start)}`)
    lines.push(`DTEND:${formatUtcStamp(end)}`)
  } else {
    // No time on file -> all-day event. DTEND is exclusive (the next day).
    const startUtc = Date.UTC(date.y, date.m - 1, date.d)
    const endUtc = startUtc + 24 * 60 * 60 * 1000
    const startDate = new Date(startUtc)
    const endDate = new Date(endUtc)
    lines.push(`DTSTART;VALUE=DATE:${formatDateOnly(startDate.getUTCFullYear(), startDate.getUTCMonth() + 1, startDate.getUTCDate())}`)
    lines.push(`DTEND;VALUE=DATE:${formatDateOnly(endDate.getUTCFullYear(), endDate.getUTCMonth() + 1, endDate.getUTCDate())}`)
  }

  lines.push(`SUMMARY:${icsEscapeText(summary)}`)
  lines.push('STATUS:CONFIRMED')
  lines.push('END:VEVENT')

  return { lines, sortKey: date.y * 10000 + date.m * 100 + date.d }
}

export function buildCalendar(events) {
  const header = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//General Sessions App//Court Dates//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Court Dates',
    'X-WR-TIMEZONE:America/Chicago',
  ]
  const footer = ['END:VCALENDAR']
  const body = events.flatMap((e) => e.lines)
  return [...header, ...body, ...footer].map(foldLine).join('\r\n') + '\r\n'
}

// Filters rows to open clients within the date window, disambiguates same-
// day same-last-name clients with a first initial, and builds VEVENTs.
// Each row's client is `row.clients` (the embedded Supabase join) if
// present, otherwise the row itself (a flattened test fixture).
export function buildCalendarEvents(rows, referenceUtcMidnight) {
  const earliestUtcMidnight = referenceUtcMidnight - LOOKBACK_DAYS * 24 * 60 * 60 * 1000

  const included = []
  for (const row of rows) {
    const client = row.clients || row
    if (!client || client.relieved_closed) continue
    const date = parseMDY(row.event_date)
    if (!date) continue
    const dayUtcMidnight = Date.UTC(date.y, date.m - 1, date.d)
    if (dayUtcMidnight < earliestUtcMidnight) continue
    included.push({ client, row, date })
  }

  const dupKey = (item) => {
    const lastName = lastNameOf(item.client).toLowerCase()
    return lastName
      ? `${item.date.y}-${item.date.m}-${item.date.d}:${lastName}`
      : `id:${item.client.id}`
  }

  const counts = new Map()
  for (const item of included) {
    const key = dupKey(item)
    counts.set(key, (counts.get(key) || 0) + 1)
  }

  const events = []
  for (const item of included) {
    const showInitial = (counts.get(dupKey(item)) || 0) > 1
    const summary = buildSummary(item.client, item.row, showInitial)
    const built = buildEvent(item.client, item.row, summary)
    if (built) events.push(built)
  }

  events.sort((a, b) => a.sortKey - b.sortKey)
  return events
}

export default async function handler(req, res) {
  const token = req.query?.token ?? new URL(req.url, 'http://localhost').searchParams.get('token')

  if (!FEED_TOKEN || !token || !safeEqual(token, FEED_TOKEN)) {
    res.status(404).end()
    return
  }

  if (!SERVICE_ROLE_KEY) {
    // Misconfigured deployment — fail closed, same response as a bad token.
    res.status(404).end()
    return
  }

  const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: {},
  })

  const { data, error } = await supabase
    .from('next_events')
    .select('event_date, event_time, courtroom, clients!inner(id, first_name, last_name, relieved_closed)')
    .eq('clients.relieved_closed', false)
    .not('event_date', 'is', null)

  if (error) {
    res.status(502).end()
    return
  }

  const events = buildCalendarEvents(data, chicagoTodayUtcMidnight())

  const ics = buildCalendar(events)

  res.setHeader('Content-Type', 'text/calendar; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Disposition', 'inline; filename="court-dates.ics"')
  res.status(200).send(ics)
}
