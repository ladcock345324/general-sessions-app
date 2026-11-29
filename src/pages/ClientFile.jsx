import { useState, useRef } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { supabase } from '../supabaseClient'
import { useLiveQuery } from 'dexie-react-hooks'
import { useClientFile } from '../hooks/useClientFile'
import { extractPdfText } from '../extractPdfText'
import db from '../localDB'
import { addToSyncQueue } from '../syncManager'
import { touchClient } from '../touchClient'
import styles from './ClientFile.module.css'
import { useScrollToTopOnMount } from '../scrollHold'
// Borrowed for the header case mini-list so it matches the client list exactly
// (same colors, sizes, and "(CLASSIFICATION)" parenthetical) instead of a
// near-duplicate set of rules that would drift out of sync.
import rowStyles from '../components/ClientRow.module.css'
import { bracketBlocks } from '../caseGrouping'
import { INDIGENT_CYCLE, INDIGENT_COLOR, normalizeIndigent } from '../indigentStatus'
import TextViewerDrawer from '../components/TextViewerDrawer'
import CcSlider from '../components/CcSlider'
import { ccWaitingInfo, ccChargeLabel, caseSortNumber, caseNumericKey } from '../ccFile'
import { GS_JUDGES, CC_JUDGES, canonicalJudge, judgeLabel } from '../judges'
import { toDateInput, fromDateInput, formatDateDisplay, pickerHandlers, todayString, dateKey } from '../dateUtils'
import {
  DndContext,
  closestCenter,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
  arrayMove,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'

// ─── Indigent status circle ──────────────────────────────────────────────────

function IndigentCircle({ clientId, status }) {
  // normalizeIndigent resolves the legacy 'yellow' alias to 'orange' and maps
  // anything unrecognized to 'red'. It is shared with ClientRow's copy of this
  // component and with the Closed-section tier sort, so the dot and the tier can
  // never disagree — see src/indigentStatus.js.
  const current = normalizeIndigent(status)
  function handleClick(e) {
    e.stopPropagation()
    const next = INDIGENT_CYCLE[current]
    db.clients.update(clientId, { indigent_status: next })
    addToSyncQueue('clients', 'UPDATE', clientId, { id: clientId, indigent_status: next })
    touchClient(clientId)
  }
  return (
    <div
      onClick={handleClick}
      onPointerDown={e => e.stopPropagation()}
      onPointerUp={e => e.stopPropagation()}
      style={{
        width: 28, height: 28, display: 'inline-flex', alignItems: 'center',
        justifyContent: 'center', cursor: 'pointer', flexShrink: 0,
      }}
    >
      <div style={{
        width: 14, height: 14, borderRadius: '50%',
        backgroundColor: INDIGENT_COLOR[current],
        pointerEvents: 'none',
      }} />
    </div>
  )
}

// ─── Tap-safe click helper ───────────────────────────────────────────────────
// Fires `handler` on tap but not on drag (> 5px) or touch long-press (>= 300ms).
// Long-press suppression lets the browser show native text selection on mobile.
function tapHandlers(handler) {
  if (!handler) return {}
  const state = { x: 0, y: 0, t: 0, touch: false }
  return {
    onPointerDown: e => {
      state.x = e.clientX
      state.y = e.clientY
      state.touch = e.pointerType === 'touch'
      state.t = state.touch ? Date.now() : 0
    },
    onPointerUp: e => {
      if (Math.abs(e.clientX - state.x) >= 5 || Math.abs(e.clientY - state.y) >= 5) return
      if (state.touch && Date.now() - state.t >= 300) return
      handler()
    },
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

// A new case INHERITS its client's closed state (2026-09-02, second batch).
// Shared by all three case-creation paths — AddCaseForm, the affidavit-first
// upload, and PV creation — which all live in this file.
//
// Before this, all three landed on 'open': the first two by omitting `status`
// and taking the Postgres default, PV creation by sending 'open' explicitly. So
// adding a case to a CLOSED client left that client holding a mix of 'closed'
// cases (written by the Close handler) and one 'open' one — exactly the drift
// the close fix earlier the same day removed.
//
// ⚠️ The competing reading — that adding a case to a closed client should REOPEN
// the client — was rejected deliberately. It would move a client back into the
// Active section as a side effect of recording a case on a finished matter,
// which is a workflow decision the app cannot make on the user's behalf.
// Inheriting is the conservative direction and composes with Reopen, which
// flips every case (including one added this way) back to 'open'.
//
// The invariant holds either way: a closed client never has an open case, and
// nothing changes sections unless the user asks.
async function caseStatusForClient(clientId) {
  const client = await db.clients.get(clientId)
  return client?.relieved_closed ? 'closed' : 'open'
}

// Case-level release condition labels. release_status is independent of the
// client-level custody_status (a case's condition vs. where the client is).
const RELEASE_LABELS = { held_without_bond: 'Held without bond', pretrial_released: 'Pretrial Released', ror: "ROR'd" }

// Bond + release condition for the incidents case line: "$1,500 Bond", "ROR'd",
// or "$0 Bond · Held without bond". An explicit 0 bond is a real value, so the
// test is `!= null`, not truthiness.
//
// release_status is unset on MOST cases — the client-level custody_status
// already carries that information — so "bond, no release status" is the normal
// case, not an edge case. Joining only the segments that exist is what keeps it
// rendering as a clean "$1,500 Bond" with no dangling "·" and no empty segment.
function bondReleaseText(bondAmount, releaseStatus) {
  const segs = []
  if (bondAmount != null) segs.push(`$${Number(bondAmount).toLocaleString()} Bond`)
  if (releaseStatus && RELEASE_LABELS[releaseStatus]) segs.push(RELEASE_LABELS[releaseStatus])
  return segs.join(' · ')
}

// ─── Next Event block ────────────────────────────────────────────────────────

// `isCcFile` (2026-10-19): a CC file's block sits on the CC bronze
// (.nextEventCc → var(--cc-row-bg)) instead of the blue. Otherwise identical —
// with no next event it is the same full block every file gets ("No upcoming
// event" + "+ Add"). The slim one-line bar CC files briefly had was removed
// 2026-10-19 by request. `ccDated` (2026-11-29, computed by the caller from
// this same event) swaps that bronze for the faded dark green once the event
// has a date — see .nextEventCcDated.
function NextEventBlock({ event, onEdit, isCcFile = false, ccDated = false }) {
  const ccClass = isCcFile ? ` ${ccDated ? styles.nextEventCcDated : styles.nextEventCc}` : ''
  return (
    <div className={`${styles.nextEvent}${ccClass}`}>
      <div className={styles.nextEventTopRow}>
        <span className={styles.nextEventLabel}>Next Event</span>
        {onEdit && <button className={styles.nextEventEditBtn} onClick={onEdit}>{event ? 'Edit' : '+ Add'}</button>}
      </div>
      {event ? (
        <>
          <div className={styles.nextEventDetail}>
            {(() => {
              const d = new Date(event.event_date)
              const day = isNaN(d) ? '' : d.toLocaleDateString('en-US', { weekday: 'long' }) + ' '
              const t = event.event_time
              // The date is optional now that Next Event no longer requires one,
              // so it drops out like every other blank segment instead of leaving
              // a stray pipe behind.
              const dateText = (day + formatDateDisplay(event.event_date)).trim()
              // Line 1: reason | day & date | time. Blank segments drop out with
              // their separator (no leading/doubled pipes) — reason is the common
              // blank case and is now the first segment.
              const parts = [
                ...(event.reason ? [event.reason] : []),
                ...(dateText ? [dateText] : []),
                ...(t && /\d:\d{2}\s*(AM|PM)/i.test(t) ? [t] : []),
              ]
              return parts.map((p, i) => (
                <span key={i}>{i > 0 && <span className={styles.pipe}>|</span>}{p}</span>
              ))
            })()}
          </div>
          <div className={styles.nextEventMeta}>
            {(() => {
              // Line 2: docket type | "Courtroom" + number | judge | ADA.
              const segments = [
                ...(event.docket_type ? [event.docket_type] : []),
                ...(event.courtroom ? [`Courtroom ${event.courtroom}`] : []),
                // Judge shown with its division, e.g. "J. Bell (VI)" — added at
                // display time; the stored value is the plain name.
                ...(event.judge ? [judgeLabel(event.judge)] : []),
                ...(event.ada_name ? [`ADA: ${event.ada_name}`] : []),
              ]
              return segments.map((s, i) => (
                <span key={i}>{i > 0 && <span className={styles.pipe}>|</span>}{s}</span>
              ))
            })()}
          </div>
        </>
      ) : (
        <div className={styles.nextEventEmpty}>No upcoming event</div>
      )}
    </div>
  )
}

// ─── Next Event form ─────────────────────────────────────────────────────────

// Every preset splitDocketType() recognises — including "Criminal Court", so a
// CC file's events (and any GS event that ever held it) always round-trip back
// into the select instead of falling through to the free-text box.
const DOCKET_PRESETS = ['Jail Docket', 'Bond Docket', 'Review Docket', 'Settlement Docket', 'Criminal Court', 'PV']

// What each kind of file is OFFERED (2026-10-19): a GS file's dropdown no longer
// lists "Criminal Court"; a CC file keeps it (and defaults a new event to it).
const GS_DOCKET_OPTIONS = DOCKET_PRESETS.filter(p => p !== 'Criminal Court')
const CC_DOCKET_OPTIONS = DOCKET_PRESETS

// docket_type is one column but edited as a preset <select> + optional append text.
// Split a stored value back into { docketPreset, docketCustom }: if it begins with
// a known preset, peel that off; otherwise treat the whole string as custom.
function splitDocketType(stored) {
  const s = (stored ?? '').trim()
  if (!s) return { docketPreset: '', docketCustom: '' }
  const preset = DOCKET_PRESETS.find(p => s === p || s.startsWith(p + ' '))
  if (preset) return { docketPreset: preset, docketCustom: s.slice(preset.length).trim() }
  return { docketPreset: '', docketCustom: s }
}

// No ada_name key: the Assistant DA Name input was removed from the form
// 2026-08-19. next_events.ada_name is still a live column — it is displayed on
// line 2 of the single-client blue block — so the form deliberately neither
// holds nor writes it, leaving whatever is already stored untouched.
const EMPTY_EVENT = { docketPreset: 'Jail Docket', docketCustom: '', reason: '', event_date: '', event_time: '9:00 AM', courtroom: '', judge: '' }

const COURTROOMS = ['', '3A', '3B', '3C', '4B', '4C', '4D', '5C', '5D', '6A', '6B', '6C', '6D']

// Reason presets, in this exact order (2026-07-23; "PV Hearing" appended
// 2026-08-10). Extracted from inline <option> elements 2026-08-20 so the same
// off-list guard TIME_OPTIONS has can be applied to it — see reasonOptions in
// NextEventForm. No blank entry here: the select renders its own "—" first,
// exactly as the Time select does.
//
// next_events.reason is plain nullable text with no enum or check constraint, so
// this list is the ONLY thing constraining the value — and off-list values exist
// in real data.
const REASON_OPTIONS = ['Review', 'Trial', 'Settlement', 'Discussion', 'PV Hearing']

// Judge lists and divisions live in src/judges.js (2026-10-19): GS_JUDGES on a
// General Sessions file, CC_JUDGES (Criminal Court judges only) on a CC file.

// Event time is a dropdown rather than free entry, covering 8:00 AM → 3:00 PM
// inclusive — the span the docket actually runs. 15-minute increments, except
// the 8, 9 and 10 o'clock hours, which step by 5: those are the docket-call
// hours that need the finer granularity. 53 options, listed chronologically.
const HOUR_SLOTS = [
  [8, 'AM'], [9, 'AM'], [10, 'AM'], [11, 'AM'],
  [12, 'PM'], [1, 'PM'], [2, 'PM'], [3, 'PM'],
]
const FINE_HOURS = [8, 9, 10]

// Emits "h:MM AM/PM" — byte-identical to the format next_events.event_time
// already holds (e.g. "9:05 AM"), so existing records keep displaying correctly.
const TIME_OPTIONS = HOUR_SLOTS.flatMap(([h, period]) => {
  // 3 PM closes the window: the :00 slot only, nothing later.
  if (h === 3 && period === 'PM') return ['3:00 PM']
  const step = FINE_HOURS.includes(h) ? 5 : 15
  const slots = []
  for (let m = 0; m < 60; m += step) {
    slots.push(`${h}:${String(m).padStart(2, '0')} ${period}`)
  }
  return slots
})

// isCcFile (2026-10-19): a Criminal Court file gets the CC judge list only, and
// a NEW event defaults its Docket Type to "Criminal Court". Editing an existing
// event keeps whatever docket type it has stored.
function NextEventForm({ clientId, existing, isCcFile = false, onSaved, onCancel, onCleared }) {
  const judgeList = isCcFile ? CC_JUDGES : GS_JUDGES

  const [form, setForm] = useState(
    existing
      ? {
          ...splitDocketType(existing.docket_type),
          reason:      existing.reason ?? '',
          event_date:  existing.event_date,
          event_time:  existing.event_time,
          courtroom:   existing.courtroom,
          // The stored judge as-is — the legacy "R. Hayes (PRESIDING)" resolves
          // to plain "R. Hayes" so it selects the listed entry. Anything else
          // not on this court's list (a free-text "Other" judge, or a judge
          // from the other court) is kept by the off-list guard below rather
          // than being blanked or turned into "Other".
          judge:       canonicalJudge(existing.judge ?? ''),
          judgeOther:  '',
        }
      : { ...EMPTY_EVENT, ...(isCcFile ? { docketPreset: 'Criminal Court' } : {}), judgeOther: '' }
  )
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  // A stored time that isn't on the increment list (legacy or hand-entered, e.g.
  // "9:07 AM") is kept as an extra option rather than silently blanked on edit.
  // It drops off once the user picks a listed value.
  const storedTime = form.event_time ?? ''
  const timeOptions = storedTime && !TIME_OPTIONS.includes(storedTime)
    ? [storedTime, ...TIME_OPTIONS]
    : TIME_OPTIONS

  // The same guard for reason (2026-08-20), and for a sharper reason than the
  // time one: without it the select renders BLANK for an off-list stored value
  // while form.reason still holds the real string. Saving without touching the
  // dropdown preserved it, but a single interaction replaced it permanently with
  // no way back — a silent data-loss path, not just a display wart.
  // e.g. "Shelter Court Review (reset from 7/31/2026 — client missed)".
  // The extra option drops off once the user picks a listed value.
  const storedReason = form.reason ?? ''
  const reasonOptions = storedReason && !REASON_OPTIONS.includes(storedReason)
    ? [storedReason, ...REASON_OPTIONS]
    : REASON_OPTIONS

  // Same off-list guard for the judge (2026-10-19). A stored judge that isn't
  // on this court's list is kept as an extra option at the top — so editing
  // never silently blanks it — and drops off once a listed judge is picked.
  // (Before this, an unlisted judge was shown as "Other" + its text, which
  // preserved it too; the guard makes every unlisted value behave the same way.)
  // Docket Type gets the same off-list guard: a stored preset this file isn't
  // offered (e.g. "Criminal Court" on a GS event, should one ever exist) is kept
  // as an extra option at the top rather than blanked.
  const docketList = isCcFile ? CC_DOCKET_OPTIONS : GS_DOCKET_OPTIONS
  const storedDocket = form.docketPreset ?? ''
  const docketOptions = storedDocket && !docketList.includes(storedDocket)
    ? [storedDocket, ...docketList]
    : docketList

  const storedJudge = form.judge ?? ''
  const judgeOptions = storedJudge && !judgeList.includes(storedJudge)
    ? [storedJudge, ...judgeList]
    : judgeList

  async function clear() {
    setSaving(true)
    setError(null)
    if (existing?.id) {
      await db.next_events.delete(existing.id)
      await addToSyncQueue('next_events', 'DELETE', existing.id, { id: existing.id })
    } else {
      await db.next_events.where('client_id').equals(clientId).delete()
    }
    await touchClient(clientId)
    onCleared()
  }

  async function save() {
    setSaving(true)
    setError(null)

    // `rest` carries no ada_name — the key is absent from form state entirely, so
    // neither the Dexie write nor the sync-queue payload mentions it. Editing an
    // event therefore leaves an existing ada_name alone instead of nulling it out.
    const { judgeOther, docketPreset, docketCustom, ...rest } = form
    const payload = {
      ...rest,
      docket_type: [docketPreset, docketCustom].filter(Boolean).join(' ').trim() || null,
      judge: form.judge === 'Other' ? judgeOther.trim() : form.judge,
    }

    if (existing) {
      await db.next_events.update(existing.id, payload)
      await addToSyncQueue('next_events', 'UPDATE', existing.id, { id: existing.id, client_id: clientId, ...payload })
    } else {
      const newId = crypto.randomUUID()
      const record = { id: newId, client_id: clientId, ...payload }
      await db.next_events.put(record)
      await addToSyncQueue('next_events', 'INSERT', newId, record)
    }
    await touchClient(clientId)
    onSaved()
  }

  return (
    <div className={styles.inlineForm}>
      <div className={styles.nextEventTopRow}>
        <span className={styles.nextEventLabel}>Next Event</span>
        <button className={styles.nextEventEditBtn} onClick={onCancel} disabled={saving}>Close</button>
      </div>
      {/* Field order (2026-08-19): Date + Time, Judge, Courtroom, Docket Type +
          Reason, Add'l Text. FORM ONLY — the display order in the blue block
          above and in the client list row is deliberately different and was not
          touched. The "Assistant DA Name" input was removed in the same change;
          next_events.ada_name is still displayed on line 2 of the blue block,
          and save() no longer sends the key at all so existing values survive. */}
      <div className={styles.formTwoCol}>
        <div className={styles.formRow}>
          <label className={styles.formLabel}>Date</label>
          <input
            type="date"
            className={styles.formInput}
            value={toDateInput(form.event_date)}
            onChange={e => set('event_date', fromDateInput(e.target.value))}
            {...pickerHandlers()}
          />
        </div>
        <div className={styles.formRow}>
          <label className={styles.formLabel}>Time</label>
          <select className={styles.formSelect} value={form.event_time ?? ''} onChange={e => set('event_time', e.target.value)}>
            <option value="">—</option>
            {timeOptions.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
      </div>
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Judge</label>
        <select className={styles.formSelect} value={form.judge} onChange={e => set('judge', e.target.value)}>
          {judgeOptions.map(j => <option key={j} value={j}>{j ? judgeLabel(j) : '—'}</option>)}
        </select>
        {form.judge === 'Other' && (
          <input
            className={styles.formInput}
            style={{ marginTop: 6 }}
            value={form.judgeOther}
            onChange={e => set('judgeOther', e.target.value)}
            placeholder="Enter judge name"
            autoFocus
          />
        )}
      </div>
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Courtroom</label>
        <select className={styles.formSelect} value={form.courtroom} onChange={e => set('courtroom', e.target.value)}>
          {COURTROOMS.map(c => <option key={c} value={c}>{c || '—'}</option>)}
        </select>
      </div>
      <div className={styles.formTwoCol}>
        <div className={styles.formRow}>
          <label className={styles.formLabel}>Docket Type</label>
          <select className={styles.formSelect} value={form.docketPreset} onChange={e => set('docketPreset', e.target.value)}>
            <option value="">—</option>
            {docketOptions.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </div>
        <div className={styles.formRow}>
          <label className={styles.formLabel}>Reason</label>
          <select className={styles.formSelect} value={form.reason ?? ''} onChange={e => set('reason', e.target.value)}>
            <option value="">—</option>
            {reasonOptions.map(r => <option key={r} value={r}>{r}</option>)}
          </select>
        </div>
      </div>
      {/* Still the same docketCustom field, still combined into the single
          docket_type column on save — only lifted out of the Docket Type cell
          into its own full-width row at the bottom of the form. */}
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Add&apos;l Text</label>
        <input
          className={styles.formInput}
          value={form.docketCustom}
          onChange={e => set('docketCustom', e.target.value)}
          placeholder="Add'l text (optional)"
        />
      </div>
      {error && <div className={styles.formError}>{error}</div>}
      <div className={styles.formActions}>
        <button className={styles.formSave} onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        <button className={styles.formCancel} onClick={onCancel} disabled={saving}>Close</button>
        {existing && <button className={styles.formClear} onClick={clear} disabled={saving}>Clear</button>}
      </div>
    </div>
  )
}

// ─── Add Incident form ────────────────────────────────────────────────────────

// Opening clause auto-inserted into the Add Incident description when a date is
// picked. Kept as a pure function of the date so the "has the user typed past
// the template?" check below is an exact string comparison, not a heuristic.
function affiantTemplate(mdy) {
  return `The affiant believes that on ${formatDateDisplay(mdy)},`
}

function AddIncidentForm({ clientId, onSaved, onCancel }) {
  // is_pv / case_number / the four pv_* fields drive the probation-violation
  // branch. A PV
  // is not an incident that later grows cases — it is one incident and one case
  // created together, which is why the entry point lives here rather than in the
  // per-incident "+ add a case" form (where it was first built, 2026-08-19, and
  // from which it was removed the same day: that flow left a blank "Awaiting
  // details" incident wrapped around an otherwise-clean PV case).
  const [form, setForm] = useState({
    incident_date: '', location: '', incident_description: '',
    is_pv: false, case_number: '',
    // The four PV detail columns (2026-08-20). These replaced pv_sentence, which
    // is deprecated — kept in the DB but never read or written, the same pattern
    // as clients.age and clients.bond_amount.
    pv_conviction_date: '', pv_crime: '', pv_probation_length: '', pv_special_info: '',
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  // Picking a date seeds the description with the affiant clause, but must never
  // clobber real typing. It only writes when the description is empty or still
  // exactly equals the template built from the PREVIOUS date — i.e. the user has
  // not typed past the auto-inserted prefix yet. The moment they add anything of
  // their own, the equality fails and later date changes leave the text alone.
  // Add-form only; editing an existing incident's date never triggers this.
  function setIncidentDate(mdy) {
    setForm(f => {
      const wasTemplate = f.incident_date !== '' && f.incident_description === affiantTemplate(f.incident_date)
      const canFill = f.incident_description === '' || wasTemplate
      if (!canFill) return { ...f, incident_date: mdy }
      // Clearing the date back out removes a description that was purely template.
      return { ...f, incident_date: mdy, incident_description: mdy ? affiantTemplate(mdy) : '' }
    })
  }

  // Probation violation: one incident + its single case, created together in one
  // action. Modeled directly on AffidavitFirstUpload's two-row creation, and it
  // inherits that flow's ordering rule — the incident is enqueued BEFORE the
  // case, so the FIFO sync queue can never push a cases row whose incident_id FK
  // has not landed on the server yet. Both rows go Dexie → addToSyncQueue; never
  // a direct Supabase write.
  async function savePv() {
    setSaving(true)
    setError(null)

    const incidentId = crypto.randomUUID()
    // A PV incident has no date, location or description by construction — those
    // are the three fields the form hides. is_pv is what the Incidents section
    // reads to skip rendering them (and the "Awaiting details" placeholder).
    const incidentRecord = {
      id: incidentId,
      client_id: clientId,
      incident_date: null,
      location: null,
      incident_description: null,
      is_pv: true,
    }
    await db.incidents.put(incidentRecord)
    await addToSyncQueue('incidents', 'INSERT', incidentId, incidentRecord)

    // Identical field population to what the old AddCaseForm PV checkbox wrote —
    // only the trigger moved. The charge/bond columns are explicit nulls rather
    // than omitted, so the record shape matches a normal case exactly. `status`
    // is sent explicitly so the local Dexie row is correct before the next
    // fullSync, not only after it — and it now inherits the client's closed
    // state rather than always being 'open'.
    const caseId = crypto.randomUUID()
    const status = await caseStatusForClient(clientId)
    const caseRecord = {
      id: caseId,
      incident_id: incidentId,
      case_number: form.case_number.trim() || null,
      charge: null,
      charge_abbrev: null,
      classification: null,
      bond_amount: null,
      release_status: null,
      status,
      is_pv: true,
      // Every field is optional — validation was removed app-wide for this kind
      // of field, so a blank saves as null rather than ''. pv_sentence is
      // deliberately NOT written: deprecated 2026-08-20, replaced by these four.
      pv_conviction_date: form.pv_conviction_date.trim() || null,
      pv_crime: form.pv_crime.trim() || null,
      pv_probation_length: form.pv_probation_length.trim() || null,
      pv_special_info: form.pv_special_info.trim() || null,
    }
    await db.cases.put(caseRecord)
    await addToSyncQueue('cases', 'INSERT', caseId, caseRecord)

    await touchClient(clientId)
    onSaved()
  }

  async function save() {
    if (form.is_pv) return savePv()
    // All three fields are nullable in Postgres (incident_date became nullable
    // 2026-07-28, location was added nullable), so none is required — a blank
    // saves as null, not ''.
    setSaving(true)
    setError(null)
    const newId = crypto.randomUUID()
    // is_pv is deliberately NOT sent on the normal path: the column is NOT NULL
    // DEFAULT false, and leaving it off keeps all three incident-creation paths
    // (here, affidavit-first, and this form's PV branch writing it explicitly)
    // consistent with how they behaved before PV existed.
    const record = {
      id: newId,
      client_id: clientId,
      incident_description: form.incident_description.trim() || null,
      incident_date: form.incident_date.trim() || null,
      location: form.location.trim() || null,
    }
    await db.incidents.put(record)
    await addToSyncQueue('incidents', 'INSERT', newId, record)
    await touchClient(clientId)
    onSaved()
  }

  return (
    <div className={styles.inlineForm}>
      {/* Top-right, above every field: it decides which form you are filling in,
          so it has to be read before anything below it. Checked, Date/Location/
          Description are replaced by Case Number + Sentence — a PV has no
          incident narrative to record. The hidden fields keep their state, so
          unchecking restores anything already typed; only the save branch
          decides what is actually written. */}
      <label className={`${styles.formCheckRow} ${styles.formCheckRowEnd}`}>
        <input
          type="checkbox"
          className={styles.formCheckbox}
          checked={form.is_pv}
          onChange={e => set('is_pv', e.target.checked)}
        />
        <span className={styles.formCheckLabel}>Probation Violation</span>
      </label>
      {form.is_pv ? (
        <>
          <div className={styles.formRow}>
            <label className={styles.formLabel}>Case Number</label>
            <input className={styles.formInput} value={form.case_number} onChange={e => set('case_number', e.target.value)} placeholder="e.g. GS1041482" />
          </div>
          {/* Conviction Date uses the same <input type="date"> + toDateInput /
              fromDateInput + pickerHandlers() convention as every other date
              field in the app, so it stores "M/D/YYYY" like the rest. */}
          <div className={styles.formRow}>
            <label className={styles.formLabel}>Conviction Date</label>
            <input
              type="date"
              className={styles.formInput}
              value={toDateInput(form.pv_conviction_date)}
              onChange={e => set('pv_conviction_date', fromDateInput(e.target.value))}
              {...pickerHandlers()}
            />
          </div>
          <div className={styles.formRow}>
            <label className={styles.formLabel}>Crime</label>
            <input className={styles.formInput} value={form.pv_crime} onChange={e => set('pv_crime', e.target.value)} placeholder="e.g. DUI (MIS)" />
          </div>
          <div className={styles.formRow}>
            <label className={styles.formLabel}>Probation Length</label>
            <input className={styles.formInput} value={form.pv_probation_length} onChange={e => set('pv_probation_length', e.target.value)} placeholder="e.g. 11 months 29 days" />
          </div>
          <div className={styles.formRow}>
            <label className={styles.formLabel}>Special Info</label>
            <input className={styles.formInput} value={form.pv_special_info} onChange={e => set('pv_special_info', e.target.value)} placeholder="Optional — probation conditions / notes" />
          </div>
        </>
      ) : (
        <>
          <div className={styles.formRow}>
            <label className={styles.formLabel}>Date</label>
            <input
              type="date"
              className={styles.formInput}
              value={toDateInput(form.incident_date)}
              onChange={e => setIncidentDate(fromDateInput(e.target.value))}
              {...pickerHandlers()}
            />
          </div>
          <div className={styles.formRow}>
            <label className={styles.formLabel}>Location</label>
            <input className={styles.formInput} value={form.location} onChange={e => set('location', e.target.value)} placeholder="Optional" />
          </div>
          <div className={styles.formRow}>
            <label className={styles.formLabel}>Description</label>
            <input className={styles.formInput} value={form.incident_description} onChange={e => set('incident_description', e.target.value)} placeholder="e.g. Watch Theft Incident" />
          </div>
        </>
      )}
      {error && <div className={styles.formError}>{error}</div>}
      <div className={styles.formActions}>
        <button className={styles.formSave} onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        <button className={styles.formCancel} onClick={onCancel} disabled={saving}>Cancel</button>
      </div>
    </div>
  )
}

// ─── Add Case form (under a specific incident) ────────────────────────────────

// Charge classification, most-serious → least-serious. Blank = unset (stored
// null) and stays first — it's the placeholder, not a severity level.
// Kept byte-identical to the copy in CaseView.jsx.
const CLASSIFICATIONS = ['', 'CAPITAL', 'A FEL', 'B FEL', 'C FEL', 'D FEL', 'E FEL', 'A MIS', 'B MIS', 'C MIS', 'MIS']

const EMPTY_CASE = { case_number: '', charge: '', charge_abbrev: '', classification: '', bond_amount: '', release_status: '' }

// clientId is threaded in purely so a new case can stamp the client's
// last_modified_at. It comes straight off the incident this form is nested
// under (incident.client_id) — one prop from the immediate parent, not a value
// plumbed down through the page.
//
// Inside a CC file (isCcFile) the number field is "GS case number (if any)" and
// writes cases.gs_case_number instead; case_number stays null, because Criminal
// Court's single number identifies no charge. Charges added in CC may well have
// no GS number at all, so it is optional like everything else here.
function AddCaseForm({ incidentId, clientId, isCcFile = false, onSaved, onCancel }) {
  const [form, setForm] = useState(EMPTY_CASE)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  async function save() {
    // case_number and charge became nullable 2026-07-28 — neither is required,
    // and a blank field saves as null rather than ''.
    setSaving(true)
    setError(null)
    const newId = crypto.randomUUID()
    const record = {
      id: newId,
      incident_id: incidentId,
      case_number: isCcFile ? null : (form.case_number.trim() || null),
      ...(isCcFile ? { gs_case_number: form.case_number.trim() || null } : {}),
      charge: form.charge.trim() || null,
      charge_abbrev: form.charge_abbrev.trim() || null,
      classification: form.classification || null,
      bond_amount: form.bond_amount ? Number(form.bond_amount) : null,
      release_status: form.release_status || null,
      // Sent explicitly now rather than left to the Postgres default, so a case
      // added to a closed client is created 'closed' and the local Dexie row is
      // right immediately. See caseStatusForClient().
      status: await caseStatusForClient(clientId),
    }
    await db.cases.put(record)
    await addToSyncQueue('cases', 'INSERT', newId, record)
    await touchClient(clientId)
    onSaved()
  }

  return (
    <div className={styles.inlineForm}>
      <div className={styles.formRow}>
        <label className={styles.formLabel}>{isCcFile ? 'GS case number (if any)' : 'Case Number'}</label>
        <input className={styles.formInput} value={form.case_number} onChange={e => set('case_number', e.target.value)} placeholder={isCcFile ? 'Optional — e.g. GS1041482' : 'e.g. GS1041482'} />
      </div>
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Charge</label>
        <input className={styles.formInput} value={form.charge} onChange={e => set('charge', e.target.value)} placeholder="e.g. Vandalism" />
      </div>
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Abbrev. (for client list)</label>
        <input className={styles.formInput} value={form.charge_abbrev} onChange={e => set('charge_abbrev', e.target.value)} placeholder="Optional" />
      </div>
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Classification</label>
        <select className={styles.formSelect} value={form.classification} onChange={e => set('classification', e.target.value)}>
          {CLASSIFICATIONS.map(c => <option key={c} value={c}>{c || '—'}</option>)}
        </select>
      </div>
      <div className={styles.formTwoCol}>
        <div className={styles.formRow}>
          <label className={styles.formLabel}>Bond Amount</label>
          <div className={styles.formPrefixInput}>
            <span className={styles.formPrefix}>$</span>
            <input className={`${styles.formInput} ${styles.formInputPrefixed}`} type="number" min="0" value={form.bond_amount} onChange={e => set('bond_amount', e.target.value)} placeholder="Optional" />
          </div>
        </div>
        <div className={styles.formRow}>
          <label className={styles.formLabel}>Status</label>
          <select className={styles.formSelect} value={form.release_status} onChange={e => set('release_status', e.target.value)}>
            <option value="">—</option>
            <option value="held_without_bond">Held without bond</option>
            <option value="pretrial_released">Pretrial Released</option>
            <option value="ror">ROR&apos;d</option>
          </select>
        </div>
      </div>
      {error && <div className={styles.formError}>{error}</div>}
      <div className={styles.formActions}>
        <button className={styles.formSave} onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        <button className={styles.formCancel} onClick={onCancel} disabled={saving}>Cancel</button>
      </div>
    </div>
  )
}

// ─── Affidavit-first upload ──────────────────────────────────────────────────

// Marker for a record that exists but hasn't been described yet. An affidavit-
// first incident is created with incident_date, location and incident_description
// all null, and its case with a null case_number — without an explicit marker
// both render as an empty strip that reads as a broken row rather than as a
// deliberate "not filled in yet".
const AWAITING_DETAILS = 'Awaiting details'

const NEW_INCIDENT = '__new__'

const BLANK_INCIDENT = '[blank incident]'

// Target-picker label, in strict priority order: location, else the incident
// date, else a blank marker. Location leads because it is what actually
// distinguishes one incident from another when reading an affidavit.
function incidentPickerLabel(incident) {
  const loc = incident.location?.trim()
  if (loc) return loc.length > 60 ? `${loc.slice(0, 60)}…` : loc
  const date = formatDateDisplay(incident.incident_date)
  if (date) return date
  return BLANK_INCIDENT
}

// Several incidents can legitimately land on the same label — most obviously a
// client with more than one location-less, date-less incident, which would give
// a list of identical "[blank incident]" entries. Every option is keyed and
// valued by id so all of them stay selectable regardless, but identical text
// makes them impossible to tell apart, so any repeated label gets a 1-based
// counter. A label that occurs once is left exactly as-is.
function disambiguateLabels(labels) {
  const totals = new Map()
  for (const l of labels) totals.set(l, (totals.get(l) ?? 0) + 1)
  const seen = new Map()
  return labels.map(l => {
    if (totals.get(l) === 1) return l
    const n = (seen.get(l) ?? 0) + 1
    seen.set(l, n)
    return `${l} (${n})`
  })
}

// The affidavit is the source document, so this path runs in the opposite order
// from the rest of the Incidents flow: the PDF comes first and the incident +
// case rows are created FROM it, every descriptive field left null to be filled
// in afterwards from the extracted warrant_text. Which incident the affidavit
// belongs to is always ASKED, never inferred from the file.
function AffidavitFirstUpload({ clientId, incidents }) {
  const [file, setFile] = useState(null)
  const [target, setTarget] = useState(NEW_INCIDENT)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState(null)

  function handlePick(e) {
    const picked = e.target.files?.[0]
    // Cleared immediately so picking the same file twice still fires onChange.
    e.target.value = ''
    if (!picked) return
    setTarget(NEW_INCIDENT)
    setError(null)
    setFile(picked)
  }

  function cancel() {
    if (uploading) return
    setFile(null)
    setError(null)
  }

  async function confirm() {
    setUploading(true)
    setError(null)

    // Storage upload first, and bail on failure before any row is written: a
    // failed upload must not leave a blank incident and an affidavit-less case
    // behind, which is exactly the confusing state this flow exists to avoid.
    // Same bucket and `warrants/` prefix as CaseView's upload. The case id
    // stands in for the case number in the path — the identical fallback
    // CaseView already applies to a numberless case, so a later "Replace
    // Affidavit" there overwrites this same object rather than orphaning it.
    const caseId = crypto.randomUUID()
    const path = `warrants/${caseId}.pdf`
    const { error: uploadErr } = await supabase.storage
      .from('warrants')
      .upload(path, file, { contentType: 'application/pdf', upsert: true })
    if (uploadErr) { setError(uploadErr.message); setUploading(false); return }

    // Every row goes Dexie → addToSyncQueue, never a direct Supabase write. The
    // incident is enqueued BEFORE the case so the FIFO queue can never push a
    // cases row whose incident_id FK hasn't landed on the server yet.
    let incidentId = target
    if (target === NEW_INCIDENT) {
      const newIncidentId = crypto.randomUUID()
      // All three descriptive columns are nullable; they are deliberately left
      // null here and populated separately from the extracted text.
      const incidentRecord = {
        id: newIncidentId,
        client_id: clientId,
        incident_date: null,
        location: null,
        incident_description: null,
      }
      await db.incidents.put(incidentRecord)
      await addToSyncQueue('incidents', 'INSERT', newIncidentId, incidentRecord)
      incidentId = newIncidentId
    }

    const caseRecord = {
      id: caseId,
      incident_id: incidentId,
      case_number: null,
      charge: null,
      charge_abbrev: null,
      classification: null,
      bond_amount: null,
      release_status: null,
      warrant_url: path,
      // Sent explicitly now rather than left to the Postgres default, so an
      // affidavit uploaded against a closed client creates a 'closed' case.
      // See caseStatusForClient().
      status: await caseStatusForClient(clientId),
    }
    await db.cases.put(caseRecord)
    await addToSyncQueue('cases', 'INSERT', caseId, caseRecord)

    // Text extraction — the 2026-07-28 rule verbatim: Dexie then the sync queue,
    // never a direct Supabase call, awaited before this handler returns, and a
    // null result skips the write instead of overwriting. The case row is
    // written above BEFORE extraction runs, so the case survives even when
    // nothing extracts (a scanned affidavit, or the CDN worker unreachable).
    const text = await extractPdfText(file)
    if (text != null) {
      await db.cases.update(caseId, { warrant_text: text })
      await addToSyncQueue('cases', 'UPDATE', caseId, { id: caseId, warrant_text: text })
    } else {
      console.warn('[warrant_text] no text extracted; case created without it')
    }

    await touchClient(clientId)
    setUploading(false)
    setFile(null)
  }

  return (
    <>
      <label className={styles.affidavitUploadBtn}>
        {uploading ? 'uploading…' : 'upload affidavit'}
        <input
          type="file"
          accept="application/pdf"
          style={{ display: 'none' }}
          onChange={handlePick}
          disabled={uploading}
        />
      </label>

      {/* A centered modal rather than an inline panel: this component's trigger
          lives inside the section-header flex row, so a panel rendered from here
          would become a child of that row. */}
      {file && (
        <div className={styles.affidavitOverlay} onClick={cancel}>
          <div className={styles.affidavitDialog} onClick={e => e.stopPropagation()}>
            <div className={styles.affidavitDialogTitle}>Which incident?</div>
            <div className={styles.affidavitFileName}>{file.name}</div>
            <div className={styles.formRow}>
              <label className={styles.formLabel}>Incident</label>
              <select
                className={styles.formSelect}
                value={target}
                onChange={e => setTarget(e.target.value)}
                disabled={uploading}
              >
                <option value={NEW_INCIDENT}>New incident</option>
                {disambiguateLabels(incidents.map(incidentPickerLabel)).map((label, i) => (
                  <option key={incidents[i].id} value={incidents[i].id}>{label}</option>
                ))}
              </select>
            </div>
            {error && <div className={styles.formError}>{error}</div>}
            <div className={styles.formActions}>
              <button className={styles.formSave} onClick={confirm} disabled={uploading}>
                {uploading ? 'Uploading…' : 'Create'}
              </button>
              <button className={styles.formCancel} onClick={cancel} disabled={uploading}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

// ─── Incident group ──────────────────────────────────────────────────────────

function IncidentGroup({ incident: initialIncident, isCcFile = false, onCaseTap, onCaseAdded, onDeleted }) {
  const [incident, setIncident] = useState(initialIncident)
  const [showAddCase, setShowAddCase] = useState(false)
  const [editing, setEditing] = useState(false)
  const [editDesc, setEditDesc] = useState('')
  const [editDate, setEditDate] = useState('')
  const [editLocation, setEditLocation] = useState('')
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const committingRef = useRef(false)

  function startEdit() {
    setEditDesc(incident.incident_description ?? '')
    setEditDate(toDateInput(incident.incident_date ?? ''))
    setEditLocation(incident.location ?? '')
    setEditing(true)
  }

  async function commitEdit() {
    if (committingRef.current) return
    committingRef.current = true
    const newDesc = editDesc.trim()
    const newDate = fromDateInput(editDate)
    const newLocation = editLocation.trim()
    const unchanged = newDesc === (incident.incident_description ?? '') &&
                      newDate === (incident.incident_date ?? '') &&
                      newLocation === (incident.location ?? '')
    // All three columns are nullable, so clearing any of them is a real edit that
    // saves as null — it does not short-circuit out of the commit.
    if (unchanged) {
      setEditing(false)
      committingRef.current = false
      return
    }
    const changes = {
      incident_description: newDesc || null,
      incident_date: newDate || null,
      location: newLocation || null,
    }
    await db.incidents.update(incident.id, changes)
    await addToSyncQueue('incidents', 'UPDATE', incident.id, { id: incident.id, ...changes })
    await touchClient(incident.client_id)
    setIncident(prev => ({ ...prev, ...changes }))
    setEditing(false)
    committingRef.current = false
  }

  function onKeyDown(e) {
    if (e.key === 'Enter') {
      e.preventDefault()
      commitEdit()
    }
    if (e.key === 'Escape') {
      committingRef.current = true
      setEditing(false)
    }
  }

  function onEditContainerBlur(e) {
    if (!e.currentTarget.contains(e.relatedTarget)) commitEdit()
  }

  async function handleDelete() {
    setDeleting(true)
    const cases = await db.cases.where('incident_id').equals(incident.id).toArray()
    for (const c of cases) {
      await addToSyncQueue('cases', 'DELETE', c.id, { id: c.id })
    }
    await db.cases.where('incident_id').equals(incident.id).delete()
    await db.incidents.delete(incident.id)
    await addToSyncQueue('incidents', 'DELETE', incident.id, { id: incident.id })
    await touchClient(incident.client_id)
    setDeleting(false)
    onDeleted(incident.id)
  }

  if (showDeleteConfirm) {
    return (
      <div className={styles.incidentGroup}>
        <div className={styles.incidentConfirmRow}>
          <span className={styles.incidentConfirmText}>Delete this incident?</span>
          <div className={styles.hoursConfirmActions}>
            <button className={styles.hoursConfirmYes} onClick={handleDelete} disabled={deleting}>
              {deleting ? '…' : 'Yes, delete'}
            </button>
            <button className={styles.hoursConfirmCancel} onClick={() => setShowDeleteConfirm(false)} disabled={deleting}>
              Cancel
            </button>
          </div>
        </div>
      </div>
    )
  }

  const date = formatDateDisplay(incident.incident_date)
  const loc = incident.location
  const desc = incident.incident_description
  // The state an affidavit-first incident is created in: nothing described yet.
  const undescribed = !date && !loc && !desc

  // case_number is nullable, so the sort must not call localeCompare on null (it
  // would throw during render and take the whole client file down). Inside a CC
  // file case_number is ALWAYS null, so those sort on gs_case_number instead —
  // caseSortNumber() picks the column and supplies the same '' guard.
  const cases = [...(initialIncident.cases ?? [])]
    .sort((a, b) => caseSortNumber(a, isCcFile).localeCompare(caseSortNumber(b, isCcFile)))

  // A probation-violation incident (2026-08-19). It has no date, location or
  // description by construction and holds exactly ONE case, so the whole
  // incident chrome collapses: no date/location lines, no "+ add a case", no
  // "Awaiting details", and no "edit incident" — that button edits precisely the
  // three fields this branch hides, so leaving it would let the user type a
  // description that then renders nowhere. The × delete button is untouched.
  // The nested case line already reads "[case number] - PV" via the case-level
  // logic, and is the only content in the left cell.
  const isPvIncident = !!incident.is_pv
  // The PV detail block lives on the CASE, not the incident. A PV holds exactly
  // one case, but find() rather than [0] keeps this working if that ever changes.
  //
  // Three lines, each rendered only when it has content, so the block is 0–3
  // lines tall and never leaves an empty row behind:
  //   1. conviction date   2. crime   3. probation length · special info
  // Line 3 joins its two fields with " · " — the same separator bondReleaseText()
  // uses for bond + release status — and drops out entirely when neither is set.
  //
  // pv_sentence is NOT read here: it was replaced by these four columns on
  // 2026-08-20 and is deprecated (kept in the DB, never read or written — the
  // same pattern as clients.age and clients.bond_amount).
  const pvCase = cases.find(c => c.is_pv) ?? null
  const pvConvictionDate = formatDateDisplay(pvCase?.pv_conviction_date) || null
  const pvCrime = pvCase?.pv_crime || null
  const pvLength = pvCase?.pv_probation_length || null
  const pvSpecial = pvCase?.pv_special_info || null

  // Labels are underlined, the colon after them is NOT (2026-08-20) — hence the
  // colon sitting OUTSIDE the .pvLineLabel span rather than inside its text.
  // Special info is deliberately unlabelled: it is a free-text remark, not a
  // named field, so on line 3 it either trails a labelled probation length after
  // " · " or, when the length is blank, stands alone with no label at all —
  // there would be nothing to label it as.
  const pvLines = [
    pvConvictionDate && <><span className={styles.pvLineLabel}>Conviction Date</span>: {pvConvictionDate}</>,
    pvCrime && <><span className={styles.pvLineLabel}>Convicted Crime</span>: {pvCrime}</>,
    pvLength
      ? <><span className={styles.pvLineLabel}>Probation Length</span>: {pvLength}{pvSpecial ? ` · ${pvSpecial}` : ''}</>
      : pvSpecial,
  ].filter(Boolean)

  // One grid row per incident, always fully visible — there is no expand/collapse
  // state anymore. Left cell: date, location, then this incident's cases and its
  // own "add a case". Right cell: the description.
  return (
    <div className={styles.incidentRow}>
      {editing ? (
        /* Editing spans the full row rather than sitting in one cell: the three
           fields belong to different cells, so showing the old value of one while
           editing another would read as two competing sources of truth. */
        <div className={styles.incidentEditCell}>
          <div className={styles.incidentEditInputs} onBlur={onEditContainerBlur}>
            <textarea
              className={styles.incidentNameInput}
              value={editDesc}
              placeholder="Description"
              rows={3}
              autoFocus
              style={{ resize: 'none' }}
              onChange={e => setEditDesc(e.target.value)}
              onKeyDown={onKeyDown}
            />
            <input
              className={styles.incidentNameInput}
              value={editLocation}
              placeholder="Location"
              onChange={e => setEditLocation(e.target.value)}
              onKeyDown={onKeyDown}
            />
            {/* The date stays LAST on purpose: it was moved below the description
                on 2026-06-10 so the native mobile date picker can't cover the
                fields above it. Location was inserted between them, not before. */}
            <input
              type="date"
              className={`${styles.incidentNameInput} ${styles.incidentDateInput}`}
              value={editDate}
              onChange={e => setEditDate(e.target.value)}
              onKeyDown={onKeyDown}
              {...pickerHandlers()}
            />
          </div>
        </div>
      ) : (
        <>
          {/* .incidentLeftCellPv zeroes the first case item's 9px top margin.
              That margin exists to separate the first case from the location
              line above it — on a PV row there is nothing above it, so it read
              as unexplained empty space at the top of the cell. */}
          <div className={`${styles.incidentLeftCell}${isPvIncident ? ` ${styles.incidentLeftCellPv}` : ''}`}>
            {!isPvIncident && date && <div className={styles.incidentDateLine}>{date}</div>}
            {!isPvIncident && loc && <div className={styles.incidentLocLine}>{loc}</div>}

            {/* No same-incident bracket here, deliberately: every case in this
                cell belongs to this incident by construction, so the grouping is
                already unambiguous and a bracket would add nothing. The bracket
                belongs to the two FLAT lists — the client list and the header
                mini-list — where grouping is otherwise invisible. */}
            {cases.map(c => {
              // One line under the case number, e.g.
              // "$0 Bond · Held without bond | Affidavit". Every segment drops
              // out independently, so the line is a clean "$1,500 Bond |
              // Affidavit" in the common no-release-status case, and is not
              // rendered at all when nothing is set.
              const bond = bondReleaseText(c.bond_amount, c.release_status)
              const affidavit = !!c.warrant_url
              // Both the number and the line below it go to the same case.
              const open = () => onCaseTap(c.case_number || c.id)
              const meta = (bond || affidavit) && (
                /* Also navigates — a second, much larger target for the
                   same case. Styling is deliberately unchanged: it should
                   not read as a link, only behave as one. */
                <div className={styles.incidentCaseMeta} {...tapHandlers(open)}>
                  {bond}
                  {bond && affidavit && ' | '}
                  {affidavit && <span className={styles.affidavitTag}>Affidavit</span>}
                </div>
              )
              if (isCcFile && !c.is_pv) {
                // CC file: the CHARGE is the main label (full charge, falling
                // back to the abbreviation) and the GS case number it came from
                // is a quiet muted reference after it — not the blue number
                // style, and never "Case # pending". Same tap target and the
                // same id-based navigation (case_number is null in a CC file).
                return (
                  <div key={c.id} className={styles.incidentCaseItem}>
                    <span className={`${styles.incidentCaseNum} ${styles.incidentCcCharge}`} {...tapHandlers(open)}>
                      {ccChargeLabel(c)}
                      {c.gs_case_number && <span className={styles.incidentCcGsNum}>{' '}{c.gs_case_number}</span>}
                    </span>
                    {meta}
                  </div>
                )
              }
              return (
                <div key={c.id} className={styles.incidentCaseItem}>
                  {/* Cases are addressed by case_number in the URL; one without
                      a number falls back to its id so it stays reachable
                      (CaseView resolves both). */}
                  <span
                    className={`${styles.incidentCaseNum} ${c.case_number ? '' : styles.caseNumberPending}`}
                    {...tapHandlers(open)}
                  >
                    {c.case_number || 'Case # pending'}
                    {/* charge_abbrev only, never the full charge, and frequently
                        null — every affidavit-first case starts without one. It
                        lives INSIDE the case-number span so it shares the same
                        click target and the same enlarged hit area; the muted
                        styling that makes it match the bond line is applied by
                        the nested class, which also has to reset the weight,
                        letter-spacing and italic it would otherwise inherit
                        from the number. The separating space sits inside the
                        conditional, so a null abbrev leaves no trailing space
                        and no placeholder. */}
                    {c.is_pv ? (
                      /* Same substitution as the two mini-lists. Deliberately
                         BARE text, not wrapped in .incidentCaseAbbrev: as of
                         2026-08-20 "PV" must render identically to the case
                         number, and sitting unwrapped inside that span inherits
                         its family, size, weight, colour and tracking exactly —
                         there is no second declaration to drift out of sync. A
                         PV never has a charge_abbrev, so the two are mutually
                         exclusive. */
                      <>{' '}- PV</>
                    ) : c.charge_abbrev && (
                      <span className={styles.incidentCaseAbbrev}>{' '}{c.charge_abbrev}</span>
                    )}
                  </span>
                  {meta}
                </div>
              )
            })}

            {!isPvIncident && !showAddCase && (
              <button className={styles.incidentAddCaseBtn} onClick={() => setShowAddCase(true)}>
                + add a case
              </button>
            )}
          </div>

          <div className={`${styles.incidentDescCell}${isPvIncident ? ` ${styles.incidentDescCellPv}` : ''}`}>
            <button
              className={styles.incidentDeleteBtn}
              onClick={() => setShowDeleteConfirm(true)}
            >×</button>
            {/* A PV incident shows its case's PV detail block here, or nothing at
                all — explicitly NOT the "Awaiting details" placeholder, which is
                what made the old under-an-incident PV flow read as a half-
                finished record. With no fields filled in the cell stays
                genuinely empty. The block is vertically centred by
                .incidentDescCellPv on the cell itself, so it stays centred at
                one, two or three lines. */}
            {isPvIncident ? (
              pvLines.map((line, i) => (
                <div key={i} className={styles.incidentDescText}>{line}</div>
              ))
            ) : (
              /* "edit incident" flows inline after the last word of the
                 description rather than starting its own line beneath it. */
              <div className={styles.incidentDescText}>
                {desc}
                {!desc && undescribed && <span className={styles.incidentAwaiting}>{AWAITING_DETAILS}</span>}
                {' '}
                <button className={styles.incidentEditBtn} onClick={startEdit}>
                  edit incident
                </button>
              </div>
            )}
          </div>
        </>
      )}

      {/* Full-width: the add-case form's own two-column bond/status row has no
          room in a 1/6-width cell. */}
      {showAddCase && (
        <div className={styles.incidentAddCaseCell}>
          <AddCaseForm
            incidentId={incident.id}
            clientId={incident.client_id}
            isCcFile={isCcFile}
            onSaved={() => { setShowAddCase(false); onCaseAdded() }}
            onCancel={() => setShowAddCase(false)}
          />
        </div>
      )}
    </div>
  )
}

// ─── Personal Notes / Mailing Address sections ───────────────────────────────

// One tap-to-edit text bar backed by a one-row-per-client table. Personal Notes
// (personal_notes.note) and Mailing Address (mailing_addresses.address, added
// 2026-10-15) are the SAME component, deliberately: the mailing address is
// specified to behave exactly like the note in every way — tap-to-edit,
// Save/Cancel/Delete, the auto-growing textarea, expanded-on-load when it has
// content, offline-first insert/update/delete, and touchClient on save and
// delete — and sharing the code is what keeps the two from drifting apart.
//
// `bigAdd` puts the header "+" in the wide-screen fixed-label-column position
// shared with the Incidents and Hours headers, at the bigger 32px size (see
// .addHeaderBar / .addHeaderLabel / .addHeaderBtnBig in the CSS). Only Personal
// Notes uses it; on wide screens Mailing Address's "+" sits directly after its
// own label instead.
function ClientTextBar({ clientId, initialRecord, table, field, title, placeholder, deletePrompt, bigAdd = false }) {
  const [record, setRecord] = useState(initialRecord ?? null)
  // A client who already has content gets the section expanded on load — it is
  // worth reading without a tap. An empty/absent record keeps the collapsed
  // default. Click-to-toggle behavior itself is unchanged. The parent holds this
  // render behind its own loading guard, so initialRecord is already resolved.
  //
  // PHONES (≤768px) always start COLLAPSED (2026-10-19), content or not; wide
  // screens keep the expanded-on-load default above. Decided ONCE at mount by
  // matchMedia — deliberately no resize listener, so rotating or resizing never
  // opens or closes a bar on its own. Only the initial state differs; tapping,
  // editing and everything else are identical at both breakpoints.
  const [open, setOpen] = useState(() => {
    const isPhone = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 768px)').matches
    return !isPhone && !!initialRecord?.[field]?.trim()
  })
  const [mode, setMode] = useState('idle') // 'idle' | 'add' | 'edit' | 'confirmDelete'
  const [draftText, setDraftText] = useState('')
  const [saving, setSaving] = useState(false)

  // ── Selection-safe tap (2026-10-15) ──────────────────────────────────────
  // The displayed note/address must be selectable for copying without the tap
  // action firing. Same rule the Hours rows use: a tap is suppressed when text
  // is selected or the pointer moved more than 8px between down and up; on
  // touch, a press of 300ms or more (the long-press that starts native text
  // selection) is suppressed too.
  //
  // In view mode the toggle also waits out a possible double-click (250ms)
  // before acting: the first click of a double-click arrives with no selection
  // yet, so acting on it immediately would collapse the text out from under the
  // second click. A click with detail > 1 cancels the pending toggle, and the
  // selection is re-checked when the timer fires.
  const pressRef = useRef({ x: 0, y: 0, t: 0, touch: false, suppress: false })
  const clickTimerRef = useRef(null)
  const selectedText = () => (window.getSelection ? window.getSelection().toString().trim() : '')

  function onBarPointerDown(e) {
    pressRef.current = { x: e.clientX, y: e.clientY, t: Date.now(), touch: e.pointerType === 'touch', suppress: false }
  }

  function onBarPointerUp(e) {
    const p = pressRef.current
    const moved = Math.abs(e.clientX - p.x) > 8 || Math.abs(e.clientY - p.y) > 8
    const longPress = p.touch && Date.now() - p.t >= 300
    if (moved || longPress || selectedText() !== '') p.suppress = true
  }

  // When a record exists and the bar is clicked (not a button), toggle
  // view/collapsed — unchanged behaviour, now selection-safe (see above).
  function handleBarClick(e) {
    if (mode !== 'idle' || !record) return
    if (pressRef.current.suppress) { pressRef.current.suppress = false; return }
    clearTimeout(clickTimerRef.current)
    if (!open) { setOpen(true); return }   // collapsed bar: no text to select
    if (e.detail > 1) return                 // part of a double-click: leave it
    clickTimerRef.current = setTimeout(() => {
      if (selectedText() !== '') return
      setOpen(o => !o)
    }, 250)
  }

  function startAdd(e) {
    e.stopPropagation()
    setDraftText('')
    setMode('add')
    setOpen(true)
  }

  function startEdit(e) {
    e.stopPropagation()
    setDraftText(record[field] ?? '')
    setMode('edit')
  }

  function cancelEdit() {
    setMode('idle')
    if (!record) setOpen(false)
  }

  async function save() {
    const text = draftText.trim()
    if (!text) return
    setSaving(true)
    if (mode === 'add') {
      const newId = crypto.randomUUID()
      const newRecord = { id: newId, client_id: clientId, [field]: text, updated_at: new Date().toISOString() }
      await db[table].put(newRecord)
      await addToSyncQueue(table, 'INSERT', newId, newRecord)
      setRecord(newRecord)
      setOpen(true)
    } else {
      const updated_at = new Date().toISOString()
      const changes = { [field]: text, updated_at }
      await db[table].update(record.id, changes)
      await addToSyncQueue(table, 'UPDATE', record.id, { id: record.id, client_id: clientId, [field]: text, updated_at })
      setRecord(prev => ({ ...prev, [field]: text, updated_at }))
    }
    await touchClient(clientId)
    setSaving(false)
    setMode('idle')
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') { e.preventDefault(); cancelEdit() }
  }

  // Grows the textarea to fit its content instead of scrolling internally —
  // called on mount (via ref) so existing long text is fully visible as soon as
  // edit mode opens, and again on every keystroke as text is added.
  function autoGrow(el) {
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }

  async function confirmDelete() {
    setSaving(true)
    await db[table].delete(record.id)
    await addToSyncQueue(table, 'DELETE', record.id, { id: record.id })
    await touchClient(clientId)
    setRecord(null)
    setOpen(false)
    setMode('idle')
    setSaving(false)
  }

  const isAddOrEdit = mode === 'add' || mode === 'edit'

  return (
    <div className={styles.personalNotesSection}>
      {/* ── Header bar ── */}
      <div
        className={styles.personalNotesBar}
        onPointerDown={onBarPointerDown}
        onPointerUp={onBarPointerUp}
        onClick={handleBarClick}
        style={{ cursor: record && !isAddOrEdit ? 'pointer' : 'default' }}
      >
        {isAddOrEdit ? (
          /* Inline editor inside the bar */
          <div className={styles.pnEditWrapper} onClick={e => e.stopPropagation()}>
            <textarea
              ref={autoGrow}
              className={styles.pnTextarea}
              value={draftText}
              autoFocus
              onChange={e => { setDraftText(e.target.value); autoGrow(e.target) }}
              onKeyDown={onKeyDown}
              placeholder={placeholder}
            />
            <div className={styles.pnEditActions}>
              <button className={styles.pnSaveBtn} onClick={save} disabled={saving}>
                {saving ? 'Saving…' : 'Save'}
              </button>
              <button className={styles.pnCancelBtn} onClick={cancelEdit} disabled={saving}>
                Cancel
              </button>
            </div>
          </div>
        ) : mode === 'confirmDelete' ? (
          <div className={styles.pnConfirmRow} onClick={e => e.stopPropagation()}>
            <span className={styles.pnConfirmText}>{deletePrompt}</span>
            <div className={styles.pnConfirmActions}>
              <button className={styles.hoursConfirmYes} onClick={confirmDelete} disabled={saving}>
                {saving ? '…' : 'Yes, delete'}
              </button>
              <button className={styles.hoursConfirmCancel} onClick={() => setMode('idle')}>
                Cancel
              </button>
            </div>
          </div>
        ) : open && record ? (
          /* View mode — text + edit + delete. .pnNoteText is pre-wrap, so a
             multi-line mailing address displays with its line breaks. */
          <div className={styles.pnViewRow}>
            <span className={styles.pnNoteText}>{record[field]}</span>
            <div className={styles.pnViewActions} onClick={e => e.stopPropagation()}>
              <button className={styles.pnEditBtn} onClick={startEdit}>edit</button>
              <button className={styles.incidentDeleteBtn} onClick={e => { e.stopPropagation(); setMode('confirmDelete') }}>×</button>
            </div>
          </div>
        ) : (
          /* Default collapsed state. .addHeaderBar orders [label][+][controls]
             explicitly per breakpoint: "+" at the right edge on phones, right
             after the label on wide screens. Only Personal Notes (bigAdd) gets
             the fixed label column and the 32px "+", which is what lines it up
             with the Incidents and Hours "+". The empty controls span carries
             the auto margin. */
          <div className={styles.addHeaderBar}>
            <span className={`${styles.sectionTitle}${bigAdd ? ` ${styles.addHeaderLabel}` : ''}`}>{title}</span>
            {!record && (
              <button
                className={`${styles.addBtn} ${styles.addHeaderBtn}${bigAdd ? ` ${styles.addHeaderBtnBig}` : ''}`}
                onClick={startAdd}
              >+</button>
            )}
            <span className={styles.addHeaderControls} />
          </div>
        )}
      </div>
    </div>
  )
}

function PersonalNotesSection({ clientId, initialNote }) {
  return (
    <ClientTextBar
      clientId={clientId}
      initialRecord={initialNote}
      table="personal_notes"
      field="note"
      title="Personal Notes"
      placeholder="Enter a note…"
      deletePrompt="Delete this note?"
      bigAdd
    />
  )
}

function MailingAddressSection({ clientId, initialAddress }) {
  return (
    <ClientTextBar
      clientId={clientId}
      initialRecord={initialAddress}
      table="mailing_addresses"
      field="address"
      title="Mailing Address"
      placeholder="Add a mailing address…"
      deletePrompt="Delete this address?"
    />
  )
}

// ─── Hours section ───────────────────────────────────────────────────────────

const HOURS_OPTIONS = Array.from({ length: 25 }, (_, i) => ((i + 1) / 10).toFixed(1))

// ⚠️ hours.hours is a NUMERIC column but HOURS_OPTIONS are one-decimal STRINGS.
// A stored 1 comes back as the number 1, whose string form is "1" — which
// matches no option, so the select fell back to showing the first one (0.1).
// 1.0 and 2.0 are the only two whole numbers in the 0.1–2.5 range, which is why
// 0.9 and 1.1 always round-tripped fine and this looked like a one-off.
//
// This is a DISPLAY fix only. The stored numerics are correct and are never
// rewritten: Number("1.0") is 1, so the save path writes exactly what it always
// did.
//
// The round-trip check matters. Blindly padding would turn a stored 0.15 into
// "0.1" — silently misrepresenting it as a different, valid-looking value, which
// is the same class of bug. A value that does not survive padding is returned
// as-is so the off-list guard below can surface it instead.
function toHoursOption(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return String(value ?? '')
  const padded = n.toFixed(1)
  return Number(padded) === n ? padded : String(value)
}

// Common descriptions offered as a dropdown; picking one fills the (still
// editable) description text field. Shared by AddHoursForm and EditHoursForm.
//
// Replaced wholesale 2026-10-15 with exactly these 11, in exactly this order.
// ⚠️ The order is deliberate and NOT alphabetical — do not "tidy" it into sort
// order. Every entry now carries a default in DEFAULT_HOURS_BY_DESCRIPTION.
const DESCRIPTION_OPTIONS = [
  'Texts with client',
  'Phone call with client',
  'Met with ADA',
  'Met with client',
  'Courtroom wait time',
  'Rescheduled appearance',
  'Plea taken by judge',
  'Draft, send email requesting client zoom visit',
  'Client zoom visit',
  'Opened file',
  'Closed file',
]

// Descriptions that carry a conventional time value. Picking one of these from
// the dropdown pre-fills the Hours field; the field stays editable afterward,
// exactly as before. A description typed by hand is not looked up here, so there
// is no forced default for free text.
//
// Keys must match the DESCRIPTION_OPTIONS strings byte for byte: the lookup is a
// plain case-sensitive property hit, not a fuzzy match. Values are strings so
// they equal the HOURS_OPTIONS <option> values and the <select> stays controlled.
// Existing stored hours rows are never touched by changing this map.
const DEFAULT_HOURS_BY_DESCRIPTION = {
  'Texts with client': '0.1',
  'Phone call with client': '0.1',
  'Met with ADA': '0.1',
  'Met with client': '0.1',
  'Courtroom wait time': '0.1',
  'Rescheduled appearance': '0.1',
  'Plea taken by judge': '0.1',
  'Draft, send email requesting client zoom visit': '0.2',
  'Client zoom visit': '0.5',
  'Opened file': '0.5',
  'Closed file': '0.5',
}

// Shared by AddHoursForm and EditHoursForm. Applies a dropdown pick as ONE state
// update, so description and hours can never land in separate renders.
function applyDescriptionPick(form, description) {
  const preset = DEFAULT_HOURS_BY_DESCRIPTION[description]
  return { ...form, description, ...(preset ? { hours: preset } : {}) }
}

// The "Pick a common description…" dropdown, shared by AddHoursForm and
// EditHoursForm (2026-10-19).
//
// ⚠️ There is deliberately NO placeholder <option>. iPhone Safari ignores
// `hidden` on an <option> and showed the old disabled placeholder greyed out at
// the top of the opened list. Instead:
//  • the placeholder text is a visual overlay on the CLOSED select
//    (.descPickPlaceholder, pointer-events: none, so taps go straight through),
//    styled to look exactly like the select's own text did;
//  • the select is UNCONTROLLED and held at selectedIndex = -1 — no option
//    selected — by the ref callback, which re-runs after every render, and
//    again in onChange right after a pick.
// Why not a controlled value="": with no matching option, React falls back to
// selecting the FIRST option ("Texts with client"), and picking an option that
// is already selected fires no change event, so the first preset could never be
// picked. With selectedIndex at -1, picking ANY option — the first included —
// is a real change, fires onChange, and fills description + default hours
// exactly as before.
function DescriptionPicker({ onPick }) {
  return (
    <div className={styles.descPickWrap}>
      <select
        ref={el => { if (el) el.selectedIndex = -1 }}
        className={styles.formSelect}
        onChange={e => {
          const picked = e.target.value
          e.target.selectedIndex = -1
          if (picked) onPick(picked)
        }}
      >
        {DESCRIPTION_OPTIONS.map(d => <option key={d} value={d}>{d}</option>)}
      </select>
      <span className={styles.descPickPlaceholder} aria-hidden="true">Pick a common description…</span>
    </div>
  )
}

// Incidents render oldest-first (earliest incident_date at top). incident_date is
// TEXT, so compare the parsed numeric key — never new Date() or a string compare.
// Rows with a missing/unparseable date sort to the end instead of blowing up.
function compareIncidentsByDate(a, b) {
  const ka = dateKey(a.incident_date)
  const kb = dateKey(b.incident_date)
  const aMissing = ka === -Infinity
  const bMissing = kb === -Infinity
  if (aMissing || bMissing) return aMissing === bMissing ? 0 : aMissing ? 1 : -1
  return ka - kb
}

function AddHoursForm({ clientId, computeSortOrder, onSaved, onCancel }) {
  const [form, setForm] = useState({
    // ALWAYS today. This form is conditionally rendered, so it mounts fresh on
    // every + tap and this initializer re-runs — the date cannot go stale on a
    // client file left open across midnight.
    //
    // Superseded the 'smart date default' (2026-07-06), which seeded this from a
    // localStorage memory of the last date saved. Deliberately reversed: the
    // memory is gone, along with both write-backs that fed it.
    entry_date: todayString(),
    hours: '0.5',
    description: '',
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  async function save() {
    if (!form.entry_date.trim() || !form.description.trim()) {
      setError('Date and description are required.')
      return
    }
    setSaving(true)
    setError(null)
    const newId = crypto.randomUUID()
    const entryDate = form.entry_date.trim()
    const record = {
      id: newId,
      client_id: clientId,
      entry_date: entryDate,
      hours: Number(form.hours),
      description: form.description.trim(),
      // Slot into the current displayed order by date (see computeInsertSortOrder).
      sort_order: computeSortOrder(entryDate),
    }
    await db.hours.put(record)
    await addToSyncQueue('hours', 'INSERT', newId, record)
    await touchClient(clientId)
    onSaved()
  }

  return (
    <div className={styles.inlineForm}>
      {/* Field order is date → description → hours (2026-08-19). Hours moved below
          description because picking a common description can now fill Hours in,
          so the field it drives has to come after it. Date and Hours no longer
          share a two-column row — that pairing is what the reorder breaks. */}
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Date</label>
        <input type="date" className={styles.formInput} value={toDateInput(form.entry_date)} onChange={e => set('entry_date', fromDateInput(e.target.value))} {...pickerHandlers()} />
      </div>
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Description</label>
        <input className={styles.formInput} value={form.description} onChange={e => set('description', e.target.value)} placeholder="e.g. Court appearance" />
        <DescriptionPicker onPick={d => setForm(f => applyDescriptionPick(f, d))} />
      </div>
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Hours</label>
        <select className={styles.formSelect} value={form.hours} onChange={e => set('hours', e.target.value)}>
          {HOURS_OPTIONS.map(h => <option key={h} value={h}>{h}</option>)}
        </select>
      </div>
      {error && <div className={styles.formError}>{error}</div>}
      <div className={styles.formActions}>
        <button className={styles.formSave} onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        <button className={styles.formCancel} onClick={onCancel} disabled={saving}>Cancel</button>
      </div>
    </div>
  )
}

function EditHoursForm({ entry, onSaved, onCancel }) {
  const [form, setForm] = useState({
    entry_date: entry.entry_date,
    // Normalized to the option format so a whole number (1 → "1.0") matches.
    hours: toHoursOption(entry.hours),
    description: entry.description,
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)

  function set(k, v) { setForm(f => ({ ...f, [k]: v })) }

  // The same off-list guard TIME_OPTIONS and REASON_OPTIONS already use: a
  // stored value matching no option is kept as an extra option at the top rather
  // than silently rendering as a different one, and drops off once a listed
  // value is picked.
  //
  // ⚠️ This is the guard that would have made the 1.0 bug VISIBLE instead of
  // silent — the select would have shown "1" rather than quietly displaying 0.1.
  // Applied here and not to AddHoursForm because only this form seeds from a
  // stored value; the add form starts at "0.5" and its description presets are
  // all listed values.
  const storedHours = form.hours ?? ''
  const hoursOptions = storedHours && !HOURS_OPTIONS.includes(storedHours)
    ? [storedHours, ...HOURS_OPTIONS]
    : HOURS_OPTIONS

  async function save() {
    if (!form.entry_date.trim() || !form.description.trim()) {
      setError('Date and description are required.')
      return
    }
    setSaving(true)
    setError(null)
    const changes = {
      entry_date: form.entry_date.trim(),
      hours: Number(form.hours),
      description: form.description.trim(),
    }
    await db.hours.update(entry.id, changes)
    await addToSyncQueue('hours', 'UPDATE', entry.id, { id: entry.id, ...changes })
    // entry carries its own client_id, so this form needs no extra prop.
    await touchClient(entry.client_id)
    onSaved()
  }

  return (
    <div className={styles.inlineForm}>
      {/* Field order is date → description → hours (2026-08-19). Hours moved below
          description because picking a common description can now fill Hours in,
          so the field it drives has to come after it. Date and Hours no longer
          share a two-column row — that pairing is what the reorder breaks. */}
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Date</label>
        <input type="date" className={styles.formInput} value={toDateInput(form.entry_date)} onChange={e => set('entry_date', fromDateInput(e.target.value))} {...pickerHandlers()} />
      </div>
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Description</label>
        <input className={styles.formInput} value={form.description} onChange={e => set('description', e.target.value)} placeholder="e.g. Court appearance" />
        <DescriptionPicker onPick={d => setForm(f => applyDescriptionPick(f, d))} />
      </div>
      <div className={styles.formRow}>
        <label className={styles.formLabel}>Hours</label>
        <select className={styles.formSelect} value={form.hours} onChange={e => set('hours', e.target.value)}>
          {hoursOptions.map(h => <option key={h} value={h}>{h}</option>)}
        </select>
      </div>
      {error && <div className={styles.formError}>{error}</div>}
      <div className={styles.formActions}>
        <button className={styles.formSave} onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        <button className={styles.formCancel} onClick={onCancel} disabled={saving}>Back</button>
      </div>
    </div>
  )
}

// One hours row wrapped as a @dnd-kit sortable item. The whole row moves during
// a drag, but only the dedicated ≡ handle activates dragging — so the × delete
// button, row-tap-to-edit, and text selection are never hijacked.
function SortableHoursRow({ entry, checked, onToggleCheck, editing, confirming, onEdit, onEditSaved, onEditCancel, onConfirm, onConfirmYes, onConfirmCancel }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: entry.id })
  // Tap-to-edit is suppressed when the user is selecting text (so descriptions can
  // be highlighted/copied for ACAP) or click-dragging on desktop. The dnd grip
  // handle and its sensors are untouched. Child buttons stopPropagation their own
  // click, so keeping onClick here means they still bypass edit as before.
  const suppressRef = useRef(false)
  const startRef = useRef({ x: 0, y: 0 })
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
    ...(isDragging ? { position: 'relative', zIndex: 2 } : null),
  }

  if (editing) {
    return (
      <div ref={setNodeRef} style={style}>
        <EditHoursForm entry={entry} onSaved={onEditSaved} onCancel={onEditCancel} />
      </div>
    )
  }
  if (confirming) {
    return (
      <div ref={setNodeRef} style={style} className={styles.hoursConfirmRow}>
        <span className={styles.hoursConfirmText}>Delete this entry?</span>
        <div className={styles.hoursConfirmActions}>
          <button className={styles.hoursConfirmYes} onClick={onConfirmYes}>Yes, delete</button>
          <button className={styles.hoursConfirmCancel} onClick={onConfirmCancel}>Cancel</button>
        </div>
      </div>
    )
  }
  return (
    <div
      ref={setNodeRef}
      style={{ ...style, cursor: 'pointer' }}
      className={`${styles.hoursRow} ${checked ? styles.hoursRowChecked : ''}`}
      onPointerDown={e => { startRef.current = { x: e.clientX, y: e.clientY }; suppressRef.current = false }}
      onPointerUp={e => {
        const sel = window.getSelection ? window.getSelection().toString() : ''
        const moved = Math.abs(e.clientX - startRef.current.x) > 8 || Math.abs(e.clientY - startRef.current.y) > 8
        if (sel.trim() !== '' || moved) suppressRef.current = true
      }}
      onClick={() => { if (suppressRef.current) { suppressRef.current = false; return } onEdit() }}
    >
      <button
        ref={setActivatorNodeRef}
        className={styles.hoursDragHandle}
        style={{ touchAction: 'none' }}
        aria-label="Drag to reorder"
        onClick={e => e.stopPropagation()}
        {...attributes}
        {...listeners}
      >≡</button>
      <span>{formatDateDisplay(entry.entry_date)}</span>
      <span className={styles.hoursValue}>{entry.hours}</span>
      <span>{entry.description}</span>
      <button
        className={`${styles.hoursCheckBtn} ${checked ? styles.hoursCheckBtnOn : ''}`}
        onClick={e => { e.stopPropagation(); onToggleCheck() }}
        aria-label={checked ? 'Mark unreviewed' : 'Mark reviewed'}
      >{checked ? '✓' : ''}</button>
      <button
        className={styles.hoursDeleteBtn}
        onClick={e => { e.stopPropagation(); onConfirm() }}
      >×</button>
    </div>
  )
}

function HoursSection({ clientId, hours }) {
  const [showForm, setShowForm] = useState(false)
  const [editingId, setEditingId] = useState(null)
  const [confirmingId, setConfirmingId] = useState(null)
  // Check-off is session-only: a Set of checked row ids held in local state, never
  // persisted. Resets naturally on reload or on navigating away and back.
  const [checkedIds, setCheckedIds] = useState(() => new Set())

  const list = hours ?? []
  const total = list.reduce((sum, e) => sum + Number(e.hours), 0)
  const anyChecked = checkedIds.size > 0

  // A new entry slots into the CURRENT displayed order (sort_order ASC) by date,
  // rather than jumping to the top. Scan top→bottom for the first row whose date
  // is the same as or older than the new entry's; insert immediately ABOVE it
  // (midpoint between it and the row above). No such row → new entry is the oldest
  // → bottom (max + 10). Belongs at the very top → min − 10. Only the new row gets
  // a sort_order; the existing list is never renumbered, so a manual drag order is
  // preserved. Dates compared via numeric dateKey (not new Date / string compare).
  function computeInsertSortOrder(newDateStr) {
    if (list.length === 0) return 0
    const newKey = dateKey(newDateStr)
    const idx = list.findIndex(row => dateKey(row.entry_date) <= newKey)
    if (idx === -1) {
      const maxOrder = Math.max(...list.map(e => e.sort_order ?? 0))
      return maxOrder + 10
    }
    const target = list[idx]
    const above = list[idx - 1]
    if (!above) return (target.sort_order ?? 0) - 10
    return ((above.sort_order ?? 0) + (target.sort_order ?? 0)) / 2
  }

  // Check-off toggle — purely visual (grays a reviewed row). Session-only local
  // state, no persistence. No effect on total, sort, or delete.
  function toggleCheck(id) {
    setCheckedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function clearAllChecks() {
    setCheckedIds(new Set())
  }

  // MouseSensor for desktop; TouchSensor with a short press-delay for iPhone so a
  // normal finger-scroll on the list still scrolls and only a deliberate hold on
  // the handle starts a drag.
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 5 } }),
  )

  // On drop, rewrite ONLY the moved row's sort_order to sit between its new
  // neighbors (top slot = minNeighbor − 10, bottom = maxNeighbor + 10). The rest
  // of the list keeps its existing values. Persist offline-first.
  async function handleDragEnd(event) {
    const { active, over } = event
    if (!over || active.id === over.id) return
    const oldIndex = list.findIndex(h => h.id === active.id)
    const newIndex = list.findIndex(h => h.id === over.id)
    if (oldIndex === -1 || newIndex === -1) return
    const reordered = arrayMove(list, oldIndex, newIndex)
    const pos = reordered.findIndex(h => h.id === active.id)
    const prev = reordered[pos - 1]
    const next = reordered[pos + 1]
    let newSort
    if (!prev) newSort = (next.sort_order ?? 0) - 10
    else if (!next) newSort = (prev.sort_order ?? 0) + 10
    else newSort = ((prev.sort_order ?? 0) + (next.sort_order ?? 0)) / 2
    await db.hours.update(active.id, { sort_order: newSort })
    await addToSyncQueue('hours', 'UPDATE', active.id, { id: active.id, sort_order: newSort })
    await touchClient(clientId)
  }

  function handleSaved() {
    setShowForm(false)
  }

  function handleEditSaved() {
    setEditingId(null)
  }

  async function confirmDelete(entry) {
    await db.hours.delete(entry.id)
    await addToSyncQueue('hours', 'DELETE', entry.id, { id: entry.id })
    await touchClient(clientId)
    setConfirmingId(null)
  }

  return (
    <div className={styles.section}>
      {/* .addHeaderRow — see the Incidents header and the CSS. */}
      <div className={styles.addHeaderRow}>
        <span className={`${styles.sectionTitle} ${styles.addHeaderLabel}`}>Hours</span>
        <div className={styles.addHeaderControls}>
          {anyChecked && (
            <button className={styles.hoursClearChecks} onClick={clearAllChecks}>clear checks</button>
          )}
        </div>
        {!showForm && <button className={`${styles.addBtn} ${styles.addHeaderBtn} ${styles.addHeaderBtnBig}`} onClick={() => setShowForm(true)}>+</button>}
      </div>
      {showForm && (
        <AddHoursForm
          clientId={clientId}
          computeSortOrder={computeInsertSortOrder}
          onSaved={handleSaved}
          onCancel={() => setShowForm(false)}
        />
      )}
      <div className={styles.hoursTable}>
        <div className={styles.hoursHead}>
          <span /><span>Date</span><span>Hours</span><span>Description</span>
        </div>
        {list.length === 0 && <div className={styles.hoursEmpty}>No entries yet</div>}
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={list.map(e => e.id)} strategy={verticalListSortingStrategy}>
            {list.map(entry => (
              <SortableHoursRow
                key={entry.id ?? entry.entry_date}
                entry={entry}
                checked={checkedIds.has(entry.id)}
                onToggleCheck={() => toggleCheck(entry.id)}
                editing={editingId === entry.id}
                confirming={confirmingId === entry.id}
                onEdit={() => { if (entry.id) setEditingId(entry.id) }}
                onEditSaved={handleEditSaved}
                onEditCancel={() => setEditingId(null)}
                onConfirm={() => setConfirmingId(entry.id)}
                onConfirmYes={() => confirmDelete(entry)}
                onConfirmCancel={() => setConfirmingId(null)}
              />
            ))}
          </SortableContext>
        </DndContext>
        {list.length > 0 && (
          <div className={styles.hoursTotal}>
            <span /><span>Total</span>
            <span className={styles.hoursValue}>{total % 1 === 0 ? total : total.toFixed(1)}</span>
            <span />
          </div>
        )}
      </div>
    </div>
  )
}

// ─── Criminal History section ────────────────────────────────────────────────

// The Storage key of a client's criminal-history PDF. clients.criminal_history_url
// stores the PUBLIC URL (…/object/public/warrants/<key>), so the key is read back
// out of it: View, Delete, a re-upload and the CC-file copy all act on the file
// this client's row actually points at (2026-10-15 — the same principle as the
// affidavit fix in CaseView), never on a path re-derived from the id. Only a
// client with no stored URL (or one that can't be parsed) derives the original
// criminal-history/<client id>.pdf. Nothing stored is moved or rewritten.
function criminalHistoryKey(storedUrl, clientId) {
  const m = String(storedUrl ?? '').match(/\/object\/public\/warrants\/([^?#]+)/)
  if (m) {
    try { return decodeURIComponent(m[1]) } catch { return m[1] }
  }
  if (/^criminal-history\//.test(storedUrl ?? '')) return storedUrl
  return `criminal-history/${clientId}.pdf`
}

function CriminalHistorySection({ clientId, initialUrl, onDeleted }) {
  const [url, setUrl] = useState(initialUrl ?? null)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState(null)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [historyDragOver, setHistoryDragOver] = useState(false)
  const [showCriminalHistoryText, setShowCriminalHistoryText] = useState(false)

  const liveClientRecord = useLiveQuery(() => db.clients.get(clientId), [clientId])
  const criminalHistoryText = liveClientRecord?.criminal_history_text ?? null

  async function uploadHistoryFile(file) {
    setUploading(true)
    setUploadError(null)
    const path = criminalHistoryKey(url, clientId)
    const { error: uploadErr } = await supabase.storage
      .from('warrants')
      .upload(path, file, { contentType: 'application/pdf', upsert: true })
    if (uploadErr) { setUploadError(uploadErr.message); setUploading(false); return }
    const { data: urlData } = await supabase.storage.from('warrants').getPublicUrl(path)
    await db.clients.update(clientId, { criminal_history_url: urlData.publicUrl })
    await addToSyncQueue('clients', 'UPDATE', clientId, { id: clientId, criminal_history_url: urlData.publicUrl })
    setUrl(urlData.publicUrl)
    // Text extraction — offline-first and awaited, same as every other write in
    // the app. This was previously fired unawaited and written to Supabase first,
    // so navigating away or the PWA being killed lost the text with nothing
    // queued to retry. extractPdfText never throws (null = no text layer, or the
    // CDN worker was unreachable); a null result leaves the stored text alone
    // rather than overwriting good text with null.
    const text = await extractPdfText(file)
    if (text != null) {
      await db.clients.update(clientId, { criminal_history_text: text })
      await addToSyncQueue('clients', 'UPDATE', clientId, { id: clientId, criminal_history_text: text })
    } else {
      console.warn('[criminal_history_text] no text extracted; existing value left unchanged')
    }
    await touchClient(clientId)
    setUploading(false)
  }

  async function handleUpload(e) {
    const file = e.target.files?.[0]
    if (!file) return
    await uploadHistoryFile(file)
    e.target.value = ''
  }

  function handleHistoryDragOver(e) { e.preventDefault(); setHistoryDragOver(true) }
  function handleHistoryDragEnter(e) { e.preventDefault(); setHistoryDragOver(true) }
  function handleHistoryDragLeave() { setHistoryDragOver(false) }
  async function handleHistoryDrop(e) {
    e.preventDefault()
    setHistoryDragOver(false)
    const file = e.dataTransfer.files[0]
    if (!file) return
    if (file.type !== 'application/pdf') { setUploadError('Only PDF files are accepted.'); return }
    await uploadHistoryFile(file)
  }

  async function handleView() {
    const path = criminalHistoryKey(url, clientId)
    const { data, error } = await supabase.storage.from('warrants').createSignedUrl(path, 3600)
    if (error) { alert('Could not open file: ' + error.message); return }
    window.open(data.signedUrl, '_blank')
  }

  async function handleDelete() {
    setDeleting(true)
    const path = criminalHistoryKey(url, clientId)
    await supabase.storage.from('warrants').remove([path])
    await db.clients.update(clientId, { criminal_history_url: null })
    await addToSyncQueue('clients', 'UPDATE', clientId, { id: clientId, criminal_history_url: null })
    await touchClient(clientId)
    setUrl(null)
    setShowDeleteConfirm(false)
    setDeleting(false)
    onDeleted()
  }

  return (
    <>
      <div className={styles.section}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: '#0f1820', padding: '5px 16px' }}>
          <span className={styles.sectionTitle}>Criminal History</span>
        </div>
        {showDeleteConfirm ? (
          <div className={styles.hoursConfirmRow}>
            <span className={styles.hoursConfirmText}>Delete criminal history?</span>
            <div className={styles.hoursConfirmActions}>
              <button className={styles.hoursConfirmYes} onClick={handleDelete} disabled={deleting}>{deleting ? '…' : 'Yes, delete'}</button>
              <button className={styles.hoursConfirmCancel} onClick={() => setShowDeleteConfirm(false)} disabled={deleting}>Cancel</button>
            </div>
          </div>
        ) : (
          <div className={styles.historyButtons}>
            {url ? (
              <>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <button className={styles.historyViewBtn} onClick={handleView}>
                    View Criminal History
                  </button>
                  {criminalHistoryText && (
                    <button
                      className={`${styles.historyViewBtn} ${styles.viewTextBtn}`}
                      onClick={() => setShowCriminalHistoryText(true)}
                    >
                      View Text
                    </button>
                  )}
                </div>
                <button className={styles.hoursDeleteBtn} onClick={() => setShowDeleteConfirm(true)}>×</button>
              </>
            ) : (
              <label
                className={`${styles.historyUploadBtn} ${uploading ? styles.historyUploadDisabled : ''} ${historyDragOver ? styles.historyUploadBtnDragOver : ''}`}
                onDragOver={handleHistoryDragOver}
                onDragEnter={handleHistoryDragEnter}
                onDragLeave={handleHistoryDragLeave}
                onDrop={handleHistoryDrop}
              >
                {uploading ? 'Uploading…' : 'Upload Criminal History'}
                <input
                  type="file"
                  accept="application/pdf"
                  className={styles.fileInputHidden}
                  disabled={uploading}
                  onChange={handleUpload}
                />
              </label>
            )}
            {uploadError && <div className={styles.formError}>{uploadError}</div>}
          </div>
        )}
      </div>
      <TextViewerDrawer
        isOpen={showCriminalHistoryText}
        onClose={() => setShowCriminalHistoryText(false)}
        label="Criminal History Text"
        text={criminalHistoryText}
      />
    </>
  )
}

// ─── Courtroom Documents section ─────────────────────────────────────────────

function CourtroomDocsSection({ clientId }) {
  const docs = useLiveQuery(
    () => db.courtroom_documents.where('client_id').equals(clientId).sortBy('id'),
    [clientId]
  ) ?? []

  const [showForm, setShowForm] = useState(false)
  const [formName, setFormName] = useState('')
  const [formFile, setFormFile] = useState(null)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState(null)
  const [renamingId, setRenamingId] = useState(null)
  const [renameValue, setRenameValue] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const [viewTextDoc, setViewTextDoc] = useState(null)

  async function handleSave() {
    if (!formName.trim()) { setFormError('Document name is required.'); return }
    if (!formFile) { setFormError('Please select a PDF file.'); return }
    setSaving(true)
    setFormError(null)

    const safeName = formFile.name.replace(/[^a-zA-Z0-9._-]/g, '_')
    const path = `courtroom-docs/${clientId}/${Date.now()}_${safeName}`

    const { error: uploadErr } = await supabase.storage
      .from('warrants')
      .upload(path, formFile, { contentType: 'application/pdf', upsert: true })

    if (uploadErr) { setFormError(uploadErr.message); setSaving(false); return }

    const newId = crypto.randomUUID()
    const record = { id: newId, client_id: clientId, name: formName.trim(), file_url: path }
    await db.courtroom_documents.put(record)
    await addToSyncQueue('courtroom_documents', 'INSERT', newId, record)

    // Text extraction — offline-first and awaited BEFORE the form closes, so the
    // text can't be lost to a navigation or the PWA being killed (see the note in
    // CriminalHistorySection). The document row is already persisted above, so it
    // survives even if extraction yields nothing.
    const text = await extractPdfText(formFile)
    if (text != null) {
      await db.courtroom_documents.update(newId, { extracted_text: text })
      await addToSyncQueue('courtroom_documents', 'UPDATE', newId, { id: newId, extracted_text: text })
    } else {
      console.warn('[extracted_text] no text extracted; existing value left unchanged')
    }

    await touchClient(clientId)
    setFormName('')
    setFormFile(null)
    setShowForm(false)
    setSaving(false)
  }

  async function handleView(doc) {
    const { data, error } = await supabase.storage.from('warrants').createSignedUrl(doc.file_url, 3600)
    if (error) { alert('Could not open file: ' + error.message); return }
    window.open(data.signedUrl, '_blank')
  }

  async function handleRename(doc) {
    if (!renameValue.trim()) return
    await db.courtroom_documents.update(doc.id, { name: renameValue.trim() })
    await addToSyncQueue('courtroom_documents', 'UPDATE', doc.id, { id: doc.id, name: renameValue.trim() })
    await touchClient(clientId)
    setRenamingId(null)
  }

  async function handleDelete(doc) {
    setDeleting(true)
    await supabase.storage.from('warrants').remove([doc.file_url])
    await db.courtroom_documents.delete(doc.id)
    await addToSyncQueue('courtroom_documents', 'DELETE', doc.id, { id: doc.id })
    await touchClient(clientId)
    setConfirmDeleteId(null)
    setDeleting(false)
  }

  const atMax = docs.length >= 5

  return (
    <>
    <div style={{ marginTop: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: '#0f1820', padding: '5px 16px' }}>
        <span className={styles.sectionTitle}>Courtroom Documents</span>
        {!showForm && !atMax && (
          <button className={styles.addBtn} onClick={() => setShowForm(true)}>+</button>
        )}
      </div>

      {showForm && (
        <div className={styles.inlineForm}>
          <div className={styles.formRow}>
            <label className={styles.formLabel}>Document Name *</label>
            <input
              className={styles.formInput}
              value={formName}
              onChange={e => setFormName(e.target.value)}
              placeholder="e.g. Motion to Suppress"
            />
          </div>
          <div className={styles.formRow}>
            <label className={styles.formLabel}>File (PDF) *</label>
            <input
              type="file"
              accept="application/pdf"
              className={styles.formInput}
              onChange={e => setFormFile(e.target.files?.[0] ?? null)}
            />
          </div>
          {formError && <div className={styles.formError}>{formError}</div>}
          <div className={styles.formActions}>
            <button className={styles.formSave} onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
            <button className={styles.formCancel} onClick={() => { setShowForm(false); setFormName(''); setFormFile(null); setFormError(null) }} disabled={saving}>Back</button>
          </div>
        </div>
      )}

      <div className={styles.cdocList}>
        {docs.length === 0 && !showForm && (
          <div className={styles.cdocEmpty}>No courtroom documents uploaded.</div>
        )}
        {docs.map(doc => (
          <div key={doc.id} className={styles.cdocItem}>
            {/* Tile */}
            <button className={styles.cdocTile} onClick={() => handleView(doc)}>
              {doc.name}
            </button>
            {doc.extracted_text && (
              <button
                className={styles.cdocViewTextBtn}
                onClick={e => { e.stopPropagation(); setViewTextDoc(doc) }}
              >
                View Text
              </button>
            )}

            {/* Rename */}
            {renamingId === doc.id ? (
              <div className={styles.cdocRenameRow}>
                <input
                  className={styles.cdocRenameInput}
                  value={renameValue}
                  onChange={e => setRenameValue(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') handleRename(doc); if (e.key === 'Escape') setRenamingId(null) }}
                  autoFocus
                />
                <button className={styles.cdocRenameAction} onClick={() => handleRename(doc)}>Save</button>
                <button className={styles.cdocRenameCancel} onClick={() => setRenamingId(null)}>Cancel</button>
              </div>
            ) : (
              /* Delete confirm or normal controls */
              confirmDeleteId === doc.id ? (
                <div className={styles.cdocConfirmRow}>
                  <span className={styles.cdocConfirmText}>Delete this document?</span>
                  <div className={styles.cdocConfirmActions}>
                    <button className={styles.hoursConfirmYes} onClick={() => handleDelete(doc)} disabled={deleting}>{deleting ? '…' : 'Yes, delete'}</button>
                    <button className={styles.hoursConfirmCancel} onClick={() => setConfirmDeleteId(null)} disabled={deleting}>Cancel</button>
                  </div>
                </div>
              ) : (
                <div className={styles.cdocControls}>
                  <button className={styles.cdocRenameBtn} onClick={() => { setRenamingId(doc.id); setRenameValue(doc.name) }}>rename</button>
                  <button className={styles.hoursDeleteBtn} onClick={() => setConfirmDeleteId(doc.id)}>×</button>
                </div>
              )
            )}
          </div>
        ))}
        {atMax && (
          <div className={styles.cdocMaxMsg}>Maximum 5 documents reached.</div>
        )}
      </div>
    </div>
    <TextViewerDrawer
      isOpen={!!viewTextDoc}
      onClose={() => setViewTextDoc(null)}
      label={viewTextDoc?.name ?? ''}
      text={viewTextDoc?.extracted_text ?? null}
    />
    </>
  )
}

// ─── Criminal Court (CC) files ───────────────────────────────────────────────
//
// When a client's charges leave General Sessions for Criminal Court, Lucas makes
// a SEPARATE CC client file (its own appointment order, its own billing claim).
// The GS file and its CC copy are fully independent records: nothing done in one
// may ever change the other, and the GS file is NEVER modified by anything in
// this section. Shared helpers (the waiting rule, the ripe-date math, the slider
// colour ramp, charge labels) live in src/ccFile.js.

// Writes one clients column for a CC file — offline-first like every other
// client field (Dexie, then one sync-queue UPDATE), then stamps the client.
async function saveCcClientField(clientId, column, value) {
  await db.clients.update(clientId, { [column]: value })
  await addToSyncQueue('clients', 'UPDATE', clientId, { id: clientId, [column]: value })
  await touchClient(clientId)
}

// A date that opens the native picker in ONE tap and saves on change — the
// commit-on-change convention of CaseView's PvField date variant (a picker pick
// is a discrete action, and a native mobile picker doesn't reliably blur). The
// <input type="date"> is laid invisibly over the visible text, the same
// technique the Daily Hours drawer's header date uses, so tapping the text IS
// tapping the input. Clearing the picker saves null.
function CcDateTap({ value, emptyText, onCommit }) {
  return (
    <span className={styles.ccDateTap}>
      <span className={value ? styles.ccDateValue : styles.ccDateEmpty}>
        {value ? formatDateDisplay(value) : emptyText}
      </span>
      <input
        type="date"
        className={styles.ccDateInput}
        value={toDateInput(value)}
        onChange={e => {
          const mdy = fromDateInput(e.target.value) || null
          if (mdy !== (value ?? null)) onCommit(mdy)
        }}
        {...pickerHandlers()}
      />
    </span>
  )
}

// CC case number entry — PvField's text convention: commits on blur and on
// Enter, Escape restores the stored value. Entering a number ends the waiting
// state, so the whole panel (this field included) disappears on commit.
function CcCaseNumberField({ clientId, value }) {
  const [draft, setDraft] = useState(value ?? '')
  const skipBlur = useRef(false)
  const inFlight = useRef(false)

  // Re-seed from the stored value when it changes underneath — React's "adjust
  // state while rendering" pattern, as in PvField (an effect would trip the
  // repo's set-state-in-effect lint rule). Typing changes only `draft`, so this
  // can't clobber an edit in progress.
  const [seededFrom, setSeededFrom] = useState(value ?? '')
  if ((value ?? '') !== seededFrom) {
    setSeededFrom(value ?? '')
    setDraft(value ?? '')
  }

  async function commit() {
    if (inFlight.current) return
    const normalized = draft.trim() || null
    if (normalized === (value ?? null)) return
    inFlight.current = true
    await saveCcClientField(clientId, 'cc_case_number', normalized)
    inFlight.current = false
  }

  return (
    <div className={styles.formRow} style={{ marginTop: 10 }}>
      <label className={styles.ccFieldLabel}>CC case number</label>
      {/* ~20% of the old full width, flush left under the label, on the CC
          bronze field colours (.ccNumberInput). Behaviour unchanged. */}
      <input
        className={`${styles.formInput} ${styles.ccNumberInput}`}
        value={draft}
        placeholder="e.g. 2026-I-760"
        onChange={e => setDraft(e.target.value)}
        onBlur={() => {
          if (skipBlur.current) { skipBlur.current = false; return }
          commit()
        }}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() }
          if (e.key === 'Escape') {
            setDraft(value ?? '')
            skipBlur.current = true
            e.currentTarget.blur()
          }
        }}
      />
    </div>
  )
}

// Shown directly above the Next Event block while the CC file is WAITING (no
// CC case number and no next event — see isCcWaiting). Derived at render, never
// stored: as soon as a CC number is entered or a next event is added this is no
// longer rendered, and it comes back if both are cleared again.
function CcWaitingPanel({ client, info }) {
  const save = (column, value) => saveCcClientField(client.id, column, value)
  return (
    <div className={styles.ccPanel}>
      <div className={styles.nextEventTopRow}>
        <span className={styles.ccPanelLabel}>Criminal Court — awaiting case number</span>
      </div>
      <div className={styles.ccPanelLine}>
        <span className={styles.ccPanelKey}>Left General Sessions:</span>{' '}
        <CcDateTap value={client.left_gs_date} emptyText="Add date" onCommit={v => save('left_gs_date', v)} />
        {info.daysSince != null && (
          <span className={styles.ccPanelMuted}>
            {' '}({info.daysSince === 0 ? 'today' : `${info.daysSince} ${Math.abs(info.daysSince) === 1 ? 'day' : 'days'} ago`})
          </span>
        )}
      </div>
      {info.estimate ? (
        <div className={styles.ccPanelLine}>
          <span className={styles.ccPanelKey}>Estimated first CC date:</span>{' '}
          <CcDateTap value={client.cc_estimated_first_date} onCommit={v => save('cc_estimated_first_date', v)} />
        </div>
      ) : (
        <div className={styles.ccPanelLine}>
          <CcDateTap value={null} emptyText="Add estimated CC date" onCommit={v => save('cc_estimated_first_date', v)} />
        </div>
      )}
      {info.ripe && (
        <div className={styles.ccPanelLine}>
          <span className={styles.ccPanelKey}>Ripe date:</span>{' '}
          <span className={styles.ccDateValue}>{formatDateDisplay(info.ripe)}</span>
        </div>
      )}
      {/* The shared elongated slider, left-aligned under "Ripe date" (2026-10-19). */}
      {info.pct != null && <div className={styles.ccPanelSlider}><CcSlider pct={info.pct} /></div>}
      <CcCaseNumberField clientId={client.id} value={client.cc_case_number} />
    </div>
  )
}

// "Create CC file" — builds a brand-new, independent Criminal Court client file
// from this GS file. Requires network: it copies PDFs in Supabase Storage.
//
// ⚠️ ORDER OF OPERATIONS. Every Storage copy happens FIRST; if any copy fails,
// nothing is written (and the copies already made are removed, best-effort), so
// a failure never leaves a half-made CC file. Only then are the rows written,
// Dexie-first, and enqueued in FK-safe order — client, incidents, cases,
// personal note, mailing address — so the FIFO sync queue can never push a
// child row ahead of its parent.
//
// ⚠️ The GS file is only ever READ here. No GS row is updated, and no GS
// Storage object is written: copy() writes only to the new paths.
function CreateCcFile({ client, incidents, personalNote, mailingAddress, onCreated }) {
  const [open, setOpen] = useState(false)
  const [leftDate, setLeftDate] = useState('')
  const [checked, setChecked] = useState(() => new Set())
  const [working, setWorking] = useState(false)
  const [error, setError] = useState(null)

  // Every non-PV charge on the GS file (probation violations don't go to
  // Criminal Court), in the header mini-list's order.
  const pickable = incidents
    .filter(inc => !inc.is_pv)
    .flatMap(inc => inc.cases ?? [])
    .filter(c => !c.is_pv)
    .sort((a, b) => caseNumericKey(a.case_number) - caseNumericKey(b.case_number))

  function openDialog() {
    if (!navigator.onLine) {
      setError('Creating a CC file needs an internet connection (it copies the PDFs). Try again when you are online.')
      setOpen(false)
      return
    }
    setError(null)
    setLeftDate(todayString())
    setChecked(new Set(pickable.map(c => c.id)))   // all checked by default
    setOpen(true)
  }

  function toggle(caseId) {
    setChecked(prev => {
      const next = new Set(prev)
      if (next.has(caseId)) next.delete(caseId)
      else next.add(caseId)
      return next
    })
  }

  function cancel() {
    if (working) return
    setOpen(false)
    setError(null)
  }

  async function create() {
    if (!navigator.onLine) {
      setError('You are offline — creating a CC file needs an internet connection.')
      return
    }
    setWorking(true)
    setError(null)

    const bucket = supabase.storage.from('warrants')
    const newClientId = crypto.randomUUID()
    const casesToCopy = pickable.filter(c => checked.has(c.id))

    // Plan every new id up front so the Storage paths are known before any row.
    const newIncidentIdFor = new Map()
    for (const c of casesToCopy) {
      if (!newIncidentIdFor.has(c.incident_id)) newIncidentIdFor.set(c.incident_id, crypto.randomUUID())
    }
    const newCaseIdFor = new Map(casesToCopy.map(c => [c.id, crypto.randomUUID()]))

    // ── 1. Storage copies, all of them, before any row ─────────────────────
    const copied = []
    async function copyObject(from, to) {
      const { error: copyErr } = await bucket.copy(from, to)
      if (copyErr) throw new Error(`Could not copy ${from}: ${copyErr.message}`)
      copied.push(to)
    }

    let criminalHistoryUrl = null
    const newWarrantPath = new Map()
    try {
      if (client.criminal_history_url) {
        // Source key is the file the GS row actually points at (read out of its
        // stored URL, exactly as the criminal-history section's View/Delete
        // now resolve it); the destination is the new client's own path, so
        // the CC file's Replace never touches the GS PDF.
        const to = `criminal-history/${newClientId}.pdf`
        await copyObject(criminalHistoryKey(client.criminal_history_url, client.id), to)
        // Same format CriminalHistorySection's upload writes: the public URL.
        const { data: urlData } = bucket.getPublicUrl(to)
        criminalHistoryUrl = urlData.publicUrl
      }
      for (const c of casesToCopy) {
        if (!c.warrant_url) continue
        // warrants/[new case id].pdf — exactly the path CaseView's upload uses
        // for a case with no case_number (case_number || id), and every CC-file
        // case has a null case_number. So a later Replace Affidavit inside the
        // CC file overwrites this copy only, never the GS file's PDF.
        const to = `warrants/${newCaseIdFor.get(c.id)}.pdf`
        await copyObject(c.warrant_url, to)
        newWarrantPath.set(c.id, to)
      }
    } catch (err) {
      if (copied.length) await bucket.remove(copied).catch(() => {})
      setError(`${err.message}. Nothing was created.`)
      setWorking(false)
      return
    }

    // ── 2. Rows: Dexie first, enqueued parent-before-child ─────────────────
    const now = new Date().toISOString()
    const clientRecord = {
      id: newClientId,
      last_name: client.last_name,
      first_name: client.first_name,
      gender: client.gender,
      oca: client.oca ?? null,
      custody_status: client.custody_status,
      booking_date: client.booking_date ?? null,
      booking_time: client.booking_time ?? null,
      client_type: client.client_type ?? 'appointed',
      criminal_history_text: client.criminal_history_text ?? null,
      criminal_history_url: criminalHistoryUrl,
      is_cc_file: true,
      left_gs_date: leftDate || null,
      cc_estimated_first_date: null,
      cc_case_number: null,
      indigent_status: 'red',
      relieved_closed: false,
      closed_at: null,
      // Inline stamp, the same way NewClient sets it on INSERT (no prior row to
      // touchClient()). Dormant columns (age, bond_amount) are deliberately not
      // copied.
      last_modified_at: now,
    }
    await db.clients.put(clientRecord)
    await addToSyncQueue('clients', 'INSERT', newClientId, clientRecord)

    for (const inc of incidents) {
      const newIncId = newIncidentIdFor.get(inc.id)
      if (!newIncId) continue   // no checked charge under it (PV incidents never qualify)
      const incidentRecord = {
        id: newIncId,
        client_id: newClientId,
        incident_date: inc.incident_date ?? null,
        location: inc.location ?? null,
        incident_description: inc.incident_description ?? null,
      }
      await db.incidents.put(incidentRecord)
      await addToSyncQueue('incidents', 'INSERT', newIncId, incidentRecord)
    }

    for (const c of casesToCopy) {
      const newCaseId = newCaseIdFor.get(c.id)
      const caseRecord = {
        id: newCaseId,
        incident_id: newIncidentIdFor.get(c.incident_id),
        charge: c.charge ?? null,
        charge_abbrev: c.charge_abbrev ?? null,
        classification: c.classification ?? null,
        bond_amount: c.bond_amount ?? null,
        release_status: c.release_status ?? null,
        notes: c.notes ?? null,
        warrant_text: c.warrant_text ?? null,
        warrant_url: newWarrantPath.get(c.id) ?? null,
        // Criminal Court's number identifies no charge, so case_number stays
        // null; the GS number is kept as a quiet reference instead.
        case_number: null,
        gs_case_number: c.case_number ?? null,
        status: 'open',
        disposition: null,
        is_pv: false,
      }
      await db.cases.put(caseRecord)
      await addToSyncQueue('cases', 'INSERT', newCaseId, caseRecord)
    }

    if (personalNote?.note?.trim()) {
      const noteId = crypto.randomUUID()
      const noteRecord = { id: noteId, client_id: newClientId, note: personalNote.note, updated_at: now }
      await db.personal_notes.put(noteRecord)
      await addToSyncQueue('personal_notes', 'INSERT', noteId, noteRecord)
    }

    if (mailingAddress?.address?.trim()) {
      const addrId = crypto.randomUUID()
      const addrRecord = { id: addrId, client_id: newClientId, address: mailingAddress.address, updated_at: now }
      await db.mailing_addresses.put(addrRecord)
      await addToSyncQueue('mailing_addresses', 'INSERT', addrId, addrRecord)
    }

    setWorking(false)
    setOpen(false)
    onCreated(newClientId)
  }

  return (
    <>
      <button className={styles.ccCreateBtn} onClick={openDialog}>Create CC file</button>
      {!open && error && <div className={styles.formError}>{error}</div>}

      {open && (
        <div className={styles.affidavitOverlay} onClick={cancel}>
          <div className={styles.affidavitDialog} onClick={e => e.stopPropagation()}>
            <div className={styles.affidavitDialogTitle}>Create Criminal Court file</div>
            <div className={styles.formRow}>
              <label className={styles.formLabel}>Date case left General Sessions</label>
              <input
                type="date"
                className={styles.formInput}
                value={toDateInput(leftDate)}
                onChange={e => setLeftDate(fromDateInput(e.target.value))}
                disabled={working}
                {...pickerHandlers()}
              />
            </div>
            <div className={styles.formRow}>
              <label className={styles.formLabel}>Charges going to Criminal Court</label>
              {pickable.length === 0 && <div className={styles.ccPickEmpty}>No charges on this file.</div>}
              <div className={styles.ccPickList}>
                {pickable.map(c => (
                  <label key={c.id} className={styles.formCheckRow}>
                    <input
                      type="checkbox"
                      className={styles.formCheckbox}
                      checked={checked.has(c.id)}
                      onChange={() => toggle(c.id)}
                      disabled={working}
                    />
                    <span className={styles.ccPickText}>
                      {ccChargeLabel(c)}
                      <span className={styles.ccPickNum}>{c.case_number || 'no GS case #'}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
            {error && <div className={styles.formError}>{error}</div>}
            <div className={styles.formActions}>
              <button className={styles.formSave} onClick={create} disabled={working}>
                {working ? 'Creating…' : 'Create'}
              </button>
              <button className={styles.formCancel} onClick={cancel} disabled={working}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

// ─── Main page ───────────────────────────────────────────────────────────────

// Keyed on the client id so moving from one client file straight to another —
// which "Create CC file" does, /client/<GS id> → /client/<CC id> — remounts the
// whole page instead of reusing it. <Routes> keeps the same element mounted when
// only :id changes, and several sections seed local state from their first
// props (the Personal Notes / Mailing Address bars hold the record they edit,
// Criminal History holds its URL). Without a remount the CC file would open
// still holding the GS file's note/address rows, and an edit there would write
// to the GS records — exactly what the GS/CC independence rule forbids.
export default function ClientFile() {
  const { id } = useParams()
  return <ClientFilePage key={id} />
}

function ClientFilePage() {
  // Forward navigation must land at the top. Nothing else in the app does this
  // for us on mobile Safari, which carries the client list's scroll position
  // into this shorter page and clamps it to the end. See scrollHold.js.
  useScrollToTopOnMount()

  const { id } = useParams()
  const navigate = useNavigate()
  const { client, incidents, nextEvent, hours, personalNote, mailingAddress, loading, error, refetch } = useClientFile(id)

  const [showEventForm, setShowEventForm] = useState(false)
  const [showIncidentForm, setShowIncidentForm] = useState(false)
  const [showCloseConfirm, setShowCloseConfirm] = useState(false)
  const [closing, setClosing] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [deleting, setDeleting] = useState(false)

  async function handleDeleteClient() {
    setDeleting(true)

    // Gather all related records before deleting
    const [hourRows, nextEventRows, personalNoteRows, mailingAddressRows, incidentRows] = await Promise.all([
      db.hours.where('client_id').equals(id).toArray(),
      db.next_events.where('client_id').equals(id).toArray(),
      db.personal_notes.where('client_id').equals(id).toArray(),
      db.mailing_addresses.where('client_id').equals(id).toArray(),
      db.incidents.where('client_id').equals(id).toArray(),
    ])
    const incidentIds = incidentRows.map(r => r.id)
    const caseRows = (await Promise.all(
      incidentIds.map(iid => db.cases.where('incident_id').equals(iid).toArray())
    )).flat()

    // Delete from Dexie
    await Promise.all([
      db.hours.where('client_id').equals(id).delete(),
      db.next_events.where('client_id').equals(id).delete(),
      db.personal_notes.where('client_id').equals(id).delete(),
      db.mailing_addresses.where('client_id').equals(id).delete(),
    ])
    await Promise.all(incidentIds.map(iid => db.cases.where('incident_id').equals(iid).delete()))
    await db.incidents.where('client_id').equals(id).delete()
    await db.clients.delete(id)

    // Queue DELETEs for Supabase sync
    await Promise.all([
      ...hourRows.map(r => addToSyncQueue('hours', 'DELETE', r.id, { id: r.id })),
      ...nextEventRows.map(r => addToSyncQueue('next_events', 'DELETE', r.id, { id: r.id })),
      ...personalNoteRows.map(r => addToSyncQueue('personal_notes', 'DELETE', r.id, { id: r.id })),
      ...mailingAddressRows.map(r => addToSyncQueue('mailing_addresses', 'DELETE', r.id, { id: r.id })),
      ...caseRows.map(r => addToSyncQueue('cases', 'DELETE', r.id, { id: r.id })),
      ...incidentRows.map(r => addToSyncQueue('incidents', 'DELETE', r.id, { id: r.id })),
      addToSyncQueue('clients', 'DELETE', id, { id }),
    ])

    // Deliberately NOT touchClient()'d — the client row is gone. Stamping here
    // would queue a clients UPDATE behind a clients DELETE for the same id: a
    // no-op against the server and a confusing entry in the queue.
    navigate('/')
  }

  const isClosed = client?.relieved_closed === true

  // Closing a client also closes every case underneath it. Until 2026-09-02 the
  // close path wrote only relieved_closed + closed_at, so cases.status sat at
  // 'open' forever no matter how long ago the client was closed.
  //
  // ⚠️ The blanket flip is only safe because there is NO way to close a single
  // case on its own: cases.status is written in exactly one place in the app (the
  // PV creation payload, which sends 'open'), is read nowhere, and neither case
  // form edits it — the "Status" <select> in AddCaseForm and CaseView's edit form
  // writes cases.release_status, a different column. If a per-case close is ever
  // added, reopen must stop flipping every case back or it will clobber one that
  // was deliberately closed on its own.
  //
  // cases.disposition is deliberately NOT touched — that records HOW a case
  // resolved and is a separate field from whether it is open.
  //
  // Walks client → incidents → cases the same way handleDeleteClient does, and
  // writes each case Dexie-first then one sync-queue UPDATE, payload
  // { id, status } — the offline-first pattern every other write here follows.
  async function setAllCaseStatuses(status) {
    const incidentRows = await db.incidents.where('client_id').equals(id).toArray()
    const caseRows = (await Promise.all(
      incidentRows.map(inc => db.cases.where('incident_id').equals(inc.id).toArray())
    )).flat()
    for (const c of caseRows) {
      await db.cases.update(c.id, { status })
      await addToSyncQueue('cases', 'UPDATE', c.id, { id: c.id, status })
    }
  }

  async function handleClose() {
    setClosing(true)
    const closedAt = new Date().toISOString()
    await db.clients.update(id, { relieved_closed: true, closed_at: closedAt })
    await addToSyncQueue('clients', 'UPDATE', id, { id, relieved_closed: true, closed_at: closedAt })
    await setAllCaseStatuses('closed')
    await touchClient(id)
    setClosing(false)
    setShowCloseConfirm(false)
    refetch()
  }

  async function handleReopenCase() {
    setClosing(true)
    await db.clients.update(id, { relieved_closed: false, closed_at: null })
    await addToSyncQueue('clients', 'UPDATE', id, { id, relieved_closed: false, closed_at: null })
    await setAllCaseStatuses('open')
    await touchClient(id)
    setClosing(false)
    setShowCloseConfirm(false)
    refetch()
  }

  if (loading) {
    return (
      <div className={styles.screen}>
        <header className={styles.header}>
          <button className={styles.back} onClick={() => navigate(-1)}>‹ Back</button>
        </header>
        <div className={styles.stateMsg}>Loading…</div>
      </div>
    )
  }

  if (error || !client) {
    return (
      <div className={styles.screen}>
        <header className={styles.header}>
          <button className={styles.back} onClick={() => navigate(-1)}>‹ Back</button>
        </header>
        <div className={styles.stateMsg}>{error ?? 'Client not found.'}</div>
      </div>
    )
  }

  const nameCore = `${client.last_name}, ${client.first_name} (${client.gender})`

  // Sticky scroll header: name + gender + OCA, each parenthetical omitted cleanly
  // when missing (no empty "()" and no stray spaces). No "#" prefix on the OCA.
  const stickyName = [
    `${client.last_name}, ${client.first_name}`,
    client.gender ? `(${client.gender})` : '',
    client.oca ? `(${client.oca})` : '',
  ].filter(Boolean).join(' ')

  // Total Bond: hide the whole line when EVERY case has a null bond_amount.
  // A case with bond_amount = 0 counts as present (0 != null), so the line shows.
  // Sum only the non-null values.
  const bondCases = incidents.flatMap(inc => inc.cases ?? []).filter(c => c.bond_amount != null)
  const showTotalBond = bondCases.length > 0
  const totalBond = bondCases.reduce((sum, c) => sum + Number(c.bond_amount), 0)
  const sortedIncidents = [...incidents].sort(compareIncidentsByDate)

  // Criminal Court file? Its charges carry no case_number of their own (CC gives
  // one number for the whole matter), so they display charge-first and sort on
  // the GS number they came from. See src/ccFile.js.
  const isCcFile = client.is_cc_file === true
  const ccCaseNumber = isCcFile ? (client.cc_case_number?.trim() || null) : null
  // A CC file with a next-event DATE Lucas entered (next_events.event_date
  // set) takes the faded dark green in place of the bronze, everywhere the
  // bronze shows (2026-11-29) — see the *Dated CSS classes / --cc-*-dated
  // vars. A next_events row with no date, or no row at all, stays bronze.
  const ccDated = isCcFile && !!String(nextEvent?.event_date ?? '').trim()
  // Non-null only while the CC file is waiting: no CC number and no next event.
  const ccWaiting = ccWaitingInfo(client, !!nextEvent)

  // Header case mini-list: every case across every incident, ordered the same way
  // the client list orders them (numeric, ignoring the letter prefix) so the two
  // views read identically. Both numbers are nullable — caseNumericKey guards.
  const headerCases = incidents
    .flatMap(inc => inc.cases ?? [])
    .sort((a, b) =>
      caseNumericKey(caseSortNumber(a, isCcFile)) - caseNumericKey(caseSortNumber(b, isCcFile))
    )

  return (
    <div className={styles.screen}>

      {/* ── Sticky name bar ── */}
      <div className={styles.stickyNameBar}>{stickyName}</div>

      {/* ── Client header ── */}
      {/* A CC file's header sits on the CC bronze instead of the dark strip
          (.clientHeaderCc, 2026-10-19). The back/edit row keeps its own
          background, so only the name / OCA / bond / mini-list / badge row
          changes. GS files are untouched. */}
      <div className={`${styles.clientHeader}${isCcFile ? ` ${ccDated ? styles.clientHeaderCcDated : styles.clientHeaderCc}` : ''}`}>
        <header className={styles.header}>
          <button className={styles.back} onClick={() => navigate('/')}>‹ Back</button>
          <button className={styles.editBtn} onClick={() => navigate(`/client/${id}/edit`)}>Edit</button>
        </header>
        <div className={styles.nameRow}>
          <div className={styles.nameRowLeft}>
            <div style={{ display: 'flex', flexWrap: 'nowrap', alignItems: 'center', gap: 8 }}>
              <h1 className={styles.name}>{nameCore}</h1>
              <IndigentCircle clientId={id} status={client.indigent_status} />
            </div>
            {isCcFile && <div className={`${styles.ccLabel}${ccDated ? ` ${styles.ccLabelDated}` : ''}`}>Criminal Court</div>}
            {client.oca && (
              <div style={{ color: '#9faab8', fontSize: '0.85em', marginTop: 2 }}>{client.oca}</div>
            )}
            {ccCaseNumber && <div className={styles.ccCaseLine}>CC Case: {ccCaseNumber}</div>}
            {showTotalBond && (
              <div className={styles.bondLine}>Total Bond: ${totalBond.toLocaleString()}</div>
            )}
          </div>

          {/* Case mini-list — grid column 2, centered in the ROW, not in the space
              left over between the name block and the badge (the two side tracks
              are both 1fr, so they stay equal and the middle sits on the row's
              midpoint). In normal flow, so the row still grows to fit any number
              of cases. Always rendered, even when empty, so the badge's explicit
              grid-column: 3 is never the thing holding the layout together alone.
              Unlike the client list this shows the FULL charge, not charge_abbrev.
              Non-interactive summary — the tappable copies live in the client list
              and under each incident — so the borrowed pointer cursor is overridden
              inline, the only way to beat a class from another CSS module without
              depending on bundle order. */}
          <div className={styles.headerCaseList}>
            {/* Same-incident bracket, identical rules to the client list and
                sharing its contiguity guard via bracketBlocks(): 2+ cases only,
                and only when all of an incident's cases land consecutively in
                this flat, number-sorted list. Sort order is untouched. */}
            {bracketBlocks(headerCases).map(block => {
              const rows = block.items.map(c => isCcFile && !c.is_pv ? (
                /* CC file: the charge is the main label, the GS number it came
                   from a quiet muted reference — never "—"/pending. Same borrowed
                   classes as the client list's CC rows. */
                <div key={c.id} className={rowStyles.caseTableRow}>
                  <span className={rowStyles.ccCharge} style={{ cursor: 'default' }}>{ccChargeLabel(c)}</span>
                  {c.classification && <>{' '}<span className={rowStyles.caseClassification}>({c.classification})</span></>}
                  {c.gs_case_number && <span className={rowStyles.ccGsNum}>{c.gs_case_number}</span>}
                </div>
              ) : (
                <div key={c.id} className={rowStyles.caseTableRow}>
                  <span className={rowStyles.caseNum} style={{ cursor: 'default' }}>{c.case_number || '—'}</span>
                  {/* PV stands in for charge + classification here too — same
                      rule as the client list, so the two mini-lists still read
                      identically for the same case. */}
                  {c.is_pv ? (
                    <span className={rowStyles.casePv} style={{ cursor: 'default' }}>- PV</span>
                  ) : (
                    <>
                      {c.charge && <span className={rowStyles.caseCharge} style={{ cursor: 'default' }}>| {c.charge}</span>}
                      {c.classification && <>{' '}<span className={rowStyles.caseClassification}>({c.classification})</span></>}
                    </>
                  )}
                </div>
              ))
              return block.bracket
                ? <div key={block.items[0].id} className={styles.headerCaseGroup}>{rows}</div>
                : rows
            })}
          </div>

          <div className={styles.badgeStack}>
            {client.custody_status === 'in_custody' && <span className={`${styles.badge} ${isClosed ? styles.badgeGray : styles.badgeRed}`}>In Custody</span>}
            {client.custody_status === 'no_bond_held' && <span className={`${styles.badge} ${isClosed ? styles.badgeGray : styles.badgeRed}`}>No Bond/Held</span>}
            {client.custody_status === 'bonded_out' && <span className={`${styles.badge} ${isClosed ? styles.badgeGray : styles.badgeGreen}`}>Bonded Out</span>}
            {client.custody_status === 'pretrialed_out' && <span className={`${styles.badge} ${isClosed ? styles.badgeGray : styles.badgeGreen}`}>Pretrialed Out</span>}
            {client.custody_status === 'ror' && <span className={`${styles.badge} ${isClosed ? styles.badgeGray : styles.badgeGreen}`}>ROR&apos;d</span>}
            {client.custody_status === 'out' && <span className={`${styles.badge} ${isClosed ? styles.badgeGray : styles.badgeGreen}`}>Out</span>}
            {isClosed && <span className={styles.closedBadge}>CLOSED</span>}
          </div>
        </div>
      </div>

      {/* ── Next Event ── (with the CC waiting panel directly above it while a
          CC file has neither a CC case number nor a next event) */}
      <div className={`${styles.nextEventWrapper}${isCcFile ? ` ${ccDated ? styles.nextEventWrapperCcDated : styles.nextEventWrapperCc}` : ''}`}>
        {ccWaiting && <CcWaitingPanel client={client} info={ccWaiting} />}
        {!showEventForm && (
          <NextEventBlock
            event={nextEvent}
            isCcFile={isCcFile}
            ccDated={ccDated}
            onEdit={() => setShowEventForm(true)}
          />
        )}
        {showEventForm && (
          <NextEventForm
            clientId={id}
            existing={nextEvent}
            isCcFile={isCcFile}
            onSaved={() => { setShowEventForm(false); refetch() }}
            onCancel={() => setShowEventForm(false)}
            onCleared={() => { setShowEventForm(false); refetch() }}
          />
        )}
      </div>

      {/* ── Personal Notes + Mailing Address ── side by side 80/20 above 768px,
          stacked (notes first, address full width beneath) at 768px and below. */}
      <div className={styles.notesRow}>
        <PersonalNotesSection clientId={id} initialNote={personalNote} />
        <MailingAddressSection clientId={id} initialAddress={mailingAddress} />
      </div>

      {/* ── Incidents ── */}
      <div className={styles.incidentsWrapper}>
        {/* Same two-control header pattern the Hours section uses: a text
            control beside the square "+", which stays the primary affordance.
            .addHeaderRow puts the "+" right of a fixed-width label column on
            wide screens (flush with the Personal Notes and Hours "+") and keeps
            it at the right edge on phones — see the CSS. */}
        <div className={styles.addHeaderRow}>
          <span className={`${styles.sectionTitle} ${styles.addHeaderLabel}`}>Incidents</span>
          <div className={styles.addHeaderControls}>
            <AffidavitFirstUpload clientId={id} incidents={sortedIncidents} />
          </div>
          {!showIncidentForm && (
            <button className={`${styles.addBtn} ${styles.addHeaderBtn} ${styles.addHeaderBtnBig}`} onClick={() => setShowIncidentForm(true)}>+</button>
          )}
        </div>
        {showIncidentForm && (
          <AddIncidentForm
            clientId={id}
            onSaved={() => { setShowIncidentForm(false); refetch() }}
            onCancel={() => setShowIncidentForm(false)}
          />
        )}
        {sortedIncidents.map(incident => (
          <IncidentGroup
            key={incident.id}
            incident={incident}
            isCcFile={isCcFile}
            onCaseTap={num => navigate(`/case/${num}`)}
            onCaseAdded={refetch}
            onDeleted={refetch}
          />
        ))}
        {sortedIncidents.length === 0 && !showIncidentForm && (
          <div className={styles.noEventMsg}>No incidents yet</div>
        )}
      </div>

      {/* ── Hours ── */}
      <HoursSection clientId={id} hours={hours} />

      {/* ── Criminal History ── */}
      <CriminalHistorySection clientId={id} initialUrl={client.criminal_history_url} onDeleted={refetch} />

      {/* ── Courtroom Documents ── */}
      <CourtroomDocsSection clientId={id} />

      {/* ── Close / Reopen ── (plus "Create CC file" on a GS file only) */}
      <div className={styles.closeCaseSection}>
        <div className={styles.closeCaseBtnRow}>
          {!isCcFile && !showCloseConfirm && (
            <CreateCcFile
              client={client}
              incidents={incidents}
              personalNote={personalNote}
              mailingAddress={mailingAddress}
              onCreated={newId => navigate(`/client/${newId}`)}
            />
          )}
          {!showCloseConfirm && (
            <button className={styles.closeCaseBtn} onClick={() => setShowCloseConfirm(true)}>
              {isClosed ? 'Reopen Case' : 'Close Case'}
            </button>
          )}
          {showCloseConfirm && (
            <div className={styles.confirmBox}>
              <p className={styles.confirmText}>{isClosed ? 'Reopen this case?' : 'Mark this case as closed?'}</p>
              <div className={styles.confirmActions}>
                <button className={styles.confirmYes} onClick={isClosed ? handleReopenCase : handleClose} disabled={closing}>
                  {closing ? '…' : isClosed ? 'Yes, Reopen' : 'Yes, Close'}
                </button>
                <button className={styles.confirmNo} onClick={() => setShowCloseConfirm(false)} disabled={closing}>No</button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── Delete Client ── */}
      <div className={styles.deleteClientSection} style={{ marginTop: 32 }}>
        {!showDeleteConfirm ? (
          <button className={styles.deleteClientBtn} onClick={() => setShowDeleteConfirm(true)}>
            Delete Client
          </button>
        ) : (
          <div className={styles.deleteConfirmBox}>
            <p className={styles.confirmText}>Permanently delete this client and all their data?</p>
            <div className={styles.confirmActions}>
              <button className={styles.confirmDeleteYes} onClick={handleDeleteClient} disabled={deleting}>
                {deleting ? '…' : 'Yes, Delete'}
              </button>
              <button className={styles.confirmNo} onClick={() => setShowDeleteConfirm(false)} disabled={deleting}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

    </div>
  )
}
