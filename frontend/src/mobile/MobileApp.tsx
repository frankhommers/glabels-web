/** The phone view: pick a label, change its text, print.
 *
 *  Designing labels happens in the full editor; on a phone you want to
 *  print one again, perhaps with different text. So this view has two
 *  screens and nothing else: the list of labels, and one label with its
 *  text, a preview, the number of copies and a print button. The default
 *  printer is preselected, text changes are saved as you type, and the
 *  print button always prints what the preview shows.
 *
 *  Every label has its own address (`/m/<id>`), so it can be bookmarked or
 *  put on the home screen.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import {
  byFit,
  choosePrinter,
  fitProblem,
  newRequestId,
  printerOption,
  printers as printerApi,
  rememberPrinter,
  type PageQuestion,
  type Printer,
} from '../api/printers'
import type { DocumentDetail, DocumentListItem, DocumentObject, PrintSettings, TextObject } from '../api/types'
import { applyFonts, fetchFonts } from '../app/fonts'
import { DEFAULT_PRINT_SETTINGS } from '../app/session'
import { useT } from '../i18n'
import './mobile.css'
import { lists, type LabelList } from '../api/lists'
import { ListPanel } from './ListPanel'
import { useUprightSrc } from './upright'
import { useSteadyPreview } from './steadyPreview'
import { MOBILE_BASE, openFullEditor } from './view'
import { deviceProblem, printOnDevice, withDevicePrinters } from '../printing/deviceList'
import { PrintersDialog } from '../components/PrintersDialog'

function idFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/m\/([0-9a-f-]{36})\/?$/i)
  return match ? match[1] : null
}

// The preview is page 1 of exactly what gets printed.
const PREVIEW_SETTINGS: PrintSettings = { ...DEFAULT_PRINT_SETTINGS, copies: 1, sheets: null }

export function MobileApp() {
  const [docId, setDocId] = useState<string | null>(() => idFromPath(window.location.pathname))

  // The label's own fonts, so each text field shows the font it prints in.
  useEffect(() => {
    fetchFonts()
      .then(applyFonts)
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    const onPop = () => setDocId(idFromPath(window.location.pathname))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const go = useCallback((id: string | null) => {
    window.history.pushState(null, '', id ? `${MOBILE_BASE}/${id}` : MOBILE_BASE)
    setDocId(id)
    window.scrollTo(0, 0)
  }, [])

  return (
    <div className="mobile">
      {docId ? <LabelScreen id={docId} onBack={() => go(null)} /> : <ListScreen onOpen={go} />}
    </div>
  )
}

// ------------------------------------------------------------------ list
function ListScreen({ onOpen }: { onOpen: (id: string) => void }) {
  const t = useT()
  const [labels, setLabels] = useState<DocumentListItem[] | null>(null)
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    api
      .listDocuments()
      .then(setLabels)
      .catch((error) => setProblem(String(error instanceof Error ? error.message : error)))
  }, [])

  return (
    <>
      <header className="mobile-bar">
        <h1>{t('mobile.labels')}</h1>
        <DesktopButton onClick={() => openFullEditor()} />
      </header>
      <main className="mobile-body">
        {problem ? <p className="mobile-problem">{problem}</p> : null}
        {labels && labels.length === 0 ? <p className="mobile-note">{t('mobile.noLabels')}</p> : null}
        <ul className="mobile-list">
          {(labels ?? []).map((label) => (
            <ListItem key={label.id} label={label} onOpen={onOpen} />
          ))}
        </ul>
      </main>
    </>
  )
}

function ListItem({ label, onOpen }: { label: DocumentListItem; onOpen: (id: string) => void }) {
  const preview = useUprightSrc(
    api.previewImageUrl(label.id, PREVIEW_SETTINGS, 1, 40, label.revision),
    label.rotate,
  )
  return (
    <li>
      <button type="button" onClick={() => onOpen(label.id)}>
        {preview ? <img src={preview} alt="" loading="lazy" /> : <span className="mobile-thumb" />}
        <span className="mobile-list-text">
          <strong>{label.name}</strong>
          <span>
            {label.template_brand} {label.template_part}
          </span>
        </span>
      </button>
    </li>
  )
}

// ----------------------------------------------------------------- label
type PrintState =
  | { phase: 'idle' }
  | { phase: 'sending' }
  | { phase: 'waiting'; requestId: string; printer: string }
  | { phase: 'done'; printer: string }
  | { phase: 'failed'; reason: string }

function textObjects(objects: DocumentObject[]): TextObject[] {
  return objects.filter((object): object is TextObject => object.type === 'text')
}

/** Text objects with the same text are one field: a cable flag carries its
 *  text twice, and typing it once should do. Grouped once, by the text as
 *  the label is opened, so typing does not pull a group apart, and two
 *  fields that are given the same text stay two fields. */
function sameTextGroups(texts: string[]): number[][] {
  const groups = new Map<string, number[]>()
  texts.forEach((text, index) => {
    const key = text.trim() ? text : `\u0000${index}`
    groups.set(key, [...(groups.get(key) ?? []), index])
  })
  return [...groups.values()]
}

function LabelScreen({ id, onBack }: { id: string; onBack: () => void }) {
  const t = useT()
  const [detail, setDetail] = useState<DocumentDetail | null>(null)
  const [texts, setTexts] = useState<string[]>([])
  // Which text objects share one field; see `sameTextGroups`.
  const [groups, setGroups] = useState<number[][]>([])
  const [fontsOf, setFontsOf] = useState<TextObject[]>([])
  const [copies, setCopies] = useState(1)
  const [printerList, setPrinterList] = useState<Printer[] | null>(null)
  const [printer, setPrinter] = useState('')
  // Chosen by hand here: then the check of which printers fit keeps it.
  const chosenHere = useRef(false)
  // The label whose printers were last judged; until then a spinner.
  const [judgedFor, setJudgedFor] = useState('')
  // The label the printers are judged by: the size of the page printed.
  const [pageQuestion, setPageQuestion] = useState<PageQuestion | null>(null)
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [printState, setPrintState] = useState<PrintState>({ phase: 'idle' })
  // The printers, as in the full editor; afterwards the list is asked again.
  const [managing, setManaging] = useState(false)
  const [printersVersion, setPrintersVersion] = useState(0)
  // A label with ${fields} shows its list: rows to add, then print together.
  const [list, setList] = useState<LabelList | null>(null)
  // The preview: values being typed (after a short pause), a chosen row, or
  // the whole sheet with its page.
  const [draft, setDraft] = useState<Record<string, string> | null>(null)
  // Typed but not saved yet, or typed in the list form but not shown yet:
  // the preview is out of date from the first key.
  const [edited, setEdited] = useState(false)
  const [typing, setTyping] = useState(false)
  const [chosenRow, setChosenRow] = useState<string | null>(null)
  const [wholeSheet, setWholeSheet] = useState(false)
  const [sheetPage, setSheetPage] = useState(1)
  const [sheetPages, setSheetPages] = useState(1)
  const listMode = Boolean(list?.available && list.fields.length > 0)
  const selectedPrinter = printerList?.find((item) => item.name === printer) ?? null
  const fitWarning = selectedPrinter ? fitProblem(t, selectedPrinter, pageQuestion) : null

  // Typing saves after a short pause; printing waits for that save.
  const dirty = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  const pendingSave = useRef<Promise<void> | null>(null)
  const latest = useRef({ detail, texts })
  useEffect(() => {
    latest.current = { detail, texts }
  }, [detail, texts])

  useEffect(() => {
    api
      .getDocument(id)
      .then((loaded) => {
        setDetail(loaded)
        const loadedTexts = textObjects(loaded.content.objects).map((object) => object.lines.join('\n'))
        setTexts(loadedTexts)
        setGroups(sameTextGroups(loadedTexts))
        setFontsOf(textObjects(loaded.content.objects))
      })
      .catch((error) => setProblem(String(error instanceof Error ? error.message : error)))
  }, [id])

  // The printers, judged by the label's page: the printer this phone chose
  // for this label before, or chose last, or the default, as long as the
  // label fits it. A phone is usually next to one particular printer.
  // The page size does not change with the text, so once per label.
  const loaded = detail !== null
  const continuous = detail?.label_min_length_pt != null
  const checking = loaded && judgedFor !== id
  // Two steps: the printers right away, then which ones the label fits,
  // which may mean asking a printer.
  useEffect(() => {
    if (!loaded) return
    let cancelled = false
    let judged = false
    const show = (network: Printer[], page: PageQuestion | null) => {
      const printers = withDevicePrinters({ available: true, printers: network }, page).printers
      setPrinterList(printers)
      setPrinter((current) =>
        chosenHere.current && printers.some((item) => item.name === current) ? current : choosePrinter(printers, id),
      )
    }
    printerApi
      .list(false)
      .then((list) => {
        if (!cancelled && !judged) show(list.printers, null)
      })
      .catch(() => undefined)
    const load = async () => {
      let page: PageQuestion | null = null
      try {
        const info = await api.previewInfo(id, PREVIEW_SETTINGS)
        page = { widthPt: info.page_width_pt, heightPt: info.page_height_pt, continuous }
      } catch {
        // Without a preview the printers are listed all the same.
      }
      try {
        const list = await printerApi.list(false, page ?? undefined)
        if (cancelled) return
        judged = true
        setPageQuestion(page)
        show(list.printers, page)
      } catch {
        if (!cancelled) setPrinterList((current) => current ?? [])
      } finally {
        if (!cancelled) setJudgedFor(id)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
    // printersVersion: again after the printers were managed.
  }, [id, loaded, continuous, printersVersion])

  // How many pages the whole print has, for paging through it.
  const pendingStamp = list?.rows.filter((row) => !row.printed).map((row) => `${row.id}:${row.copies}`).join(',') ?? ''
  useEffect(() => {
    if (!wholeSheet || !detail) return
    api
      .previewInfo(detail.id, { ...PREVIEW_SETTINGS, pending_only: true })
      .then((info) => {
        setSheetPages(info.pages)
        setSheetPage((page) => Math.min(page, info.pages))
      })
      .catch(() => setSheetPages(1))
  }, [wholeSheet, detail, pendingStamp])

  // The list, kept up to date: other devices add rows too, and a job that
  // completes marks its rows printed.
  useEffect(() => {
    let stopped = false
    const load = () =>
      lists
        .get(id)
        .then((loaded) => {
          if (!stopped) setList(loaded)
        })
        .catch(() => undefined)
    void load()
    const interval = window.setInterval(load, 5000)
    return () => {
      stopped = true
      window.clearInterval(interval)
    }
  }, [id, printState.phase])

  // The label may change on the desktop meanwhile: take that over when the
  // phone is looked at again, unless something typed here is not saved yet.
  useEffect(() => {
    const look = () => {
      if (document.visibilityState !== 'visible' || dirty.current) return
      api
        .getDocument(id)
        .then((loaded) => {
          if (dirty.current) return
          setDetail(loaded)
          const loadedTexts = textObjects(loaded.content.objects).map((object) => object.lines.join('\n'))
          setTexts(loadedTexts)
          // The fields stay as they were when the label was opened; only a
          // label that gained or lost text objects meanwhile is grouped anew.
          setGroups((current) =>
            current.flat().length === loadedTexts.length ? current : sameTextGroups(loadedTexts),
          )
          setFontsOf(textObjects(loaded.content.objects))
        })
        .catch(() => undefined)
    }
    window.addEventListener('focus', look)
    document.addEventListener('visibilitychange', look)
    return () => {
      window.removeEventListener('focus', look)
      document.removeEventListener('visibilitychange', look)
    }
  }, [id])

  const save = useCallback(async () => {
    const { detail: current, texts: values } = latest.current
    if (!current || !dirty.current) return
    dirty.current = false
    setSaving(true)
    let index = 0
    const objects = current.content.objects.map((object) => {
      if (object.type !== 'text') return object
      const value = values[index++] ?? ''
      return { ...object, lines: value.split('\n') }
    })
    try {
      const saved = await api.saveDocument(current.id, { rotate: current.content.rotate, objects })
      setDetail(saved)
    } catch (error) {
      dirty.current = true
      setProblem(String(error instanceof Error ? error.message : error))
    } finally {
      setSaving(false)
      // Saved, unless more was typed meanwhile: the new picture is on its way.
      if (!dirty.current) setEdited(false)
    }
  }, [])

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current)
    if (dirty.current) pendingSave.current = save()
    await pendingSave.current
  }, [save])

  // Leaving the screen must not lose the last few characters.
  useEffect(() => () => void flush(), [flush])

  const changeText = (indexes: number[], value: string) => {
    setTexts((current) => current.map((text, i) => (indexes.includes(i) ? value : text)))
    setPrintState({ phase: 'idle' })
    setEdited(true)
    dirty.current = true
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      pendingSave.current = save()
    }, 400)
  }

  const print = async () => {
    if (!detail || !printer) return
    if (fitWarning && selectedPrinter?.fit === 'no') {
      if (!window.confirm(t('print.fitQuestion', { reason: fitWarning }))) return
    }
    setProblem(null)
    setPrintState({ phase: 'sending' })
    const device = selectedPrinter?.device
    if (device) {
      const settings = listMode
        ? { ...DEFAULT_PRINT_SETTINGS, copies: 1, sheets: null, first: 1, pending_only: true }
        : { ...DEFAULT_PRINT_SETTINGS, copies, sheets: null, first: 1 }
      // The rows this print covers, marked printed once it completed.
      const rows = listMode ? (list?.rows.filter((row) => !row.printed).map((row) => row.id) ?? []) : []
      try {
        await flush()
        const info = await api.previewInfo(detail.id, settings)
        const { recorded } = await printOnDevice(device, {
          documentId: detail.id,
          title: detail.name,
          pages: info.pages,
          pageUrl: (number, dpi) => `${api.previewImageUrl(detail.id, settings, number, dpi, detail.revision)}&v=${info.key}`,
          listRows: rows,
        })
        // The server marks the rows; if the report did not get through, mark
        // them here, so they are not printed again.
        if (rows.length) setList(recorded ? await lists.get(detail.id) : await lists.markPrinted(detail.id, true, rows))
        setPrintState({ phase: 'done', printer: device.name })
      } catch (error) {
        setPrintState({ phase: 'failed', reason: deviceProblem(t, error) })
      }
      return
    }
    try {
      await flush()
      const requestId = newRequestId()
      await printerApi.print(
        detail.id,
        printer,
        listMode
          ? { ...DEFAULT_PRINT_SETTINGS, copies: 1, sheets: null, first: 1, pending_only: true }
          : { ...DEFAULT_PRINT_SETTINGS, copies, sheets: null, first: 1 },
        requestId,
      )
      if (listMode) setList(await lists.get(detail.id))
      setPrintState({ phase: 'waiting', requestId, printer })
    } catch (error) {
      setPrintState({ phase: 'failed', reason: String(error instanceof Error ? error.message : error) })
    }
  }

  // Follow the job until the printer says it is finished.
  useEffect(() => {
    if (printState.phase !== 'waiting') return
    let stopped = false
    const started = Date.now()
    const check = async () => {
      try {
        const { items } = await printerApi.jobs(10)
        const job = items.find((item) => item.request_id === printState.requestId)
        if (stopped || !job) return
        if (job.state_code === 9) setPrintState({ phase: 'done', printer: printState.printer })
        else if (job.state_code === 7 || job.state_code === 8)
          setPrintState({ phase: 'failed', reason: job.state_message || job.state })
      } catch {
        // A hiccup while asking is not a failed print; try again.
      }
    }
    const interval = window.setInterval(() => {
      // Give up following after two minutes; the job itself carries on.
      if (Date.now() - started > 120_000) window.clearInterval(interval)
      else void check()
    }, 1500)
    return () => {
      stopped = true
      window.clearInterval(interval)
    }
  }, [printState])

  // What the preview shows: one label, cut out of the sheet. With a list:
  // the values being typed, else the chosen row, else the first still to
  // print; or the whole sheet as it will print, page by page.
  const waiting = list?.rows.filter((row) => !row.printed) ?? []
  const draftShown = draft && Object.values(draft).some((value) => value.trim()) ? draft : null
  const shownRow =
    waiting.find((row) => row.id === chosenRow) ?? list?.rows.find((row) => row.id === chosenRow) ?? waiting[0] ?? null
  const previewUrl = !detail
    ? ''
    : listMode && wholeSheet && (list?.pending_rows ?? 0) > 0
      ? `${api.previewImageUrl(detail.id, { ...PREVIEW_SETTINGS, pending_only: true }, sheetPage, 110, detail.revision)}&list=${waiting.map((row) => `${row.id}:${row.copies}`).join(',')}`
      : listMode && draftShown
        ? api.labelImageUrl(detail.id, { values: draftShown, dpi: 150, revision: detail.revision })
        : listMode && shownRow
          ? api.labelImageUrl(detail.id, {
              row: shownRow.id,
              dpi: 150,
              revision: detail.revision,
              stamp: JSON.stringify(shownRow.values),
            })
          : api.labelImageUrl(detail.id, { dpi: 150, revision: detail.revision })
  // A single label is turned back to how it was designed; a whole sheet is
  // shown as the paper comes out of the printer.
  const showingSheet = listMode && wholeSheet && (list?.pending_rows ?? 0) > 0
  // A tape is as long as chosen for this label.
  const labelLength = (continuous ? detail?.content.length_pt : null) ?? detail?.label_height_pt ?? 0
  // One label shows the guides of its product, as the editor does. The
  // previous picture stays, blurred, until the new one is ready.
  const preview = useSteadyPreview(
    previewUrl,
    detail && !showingSheet
      ? {
          markups: detail.markups,
          labelWidthPt: detail.label_width_pt,
          labelHeightPt: labelLength,
          pageWidthPt: detail.label_width_pt,
          pageHeightPt: labelLength,
          cells: [{ x: 0, y: 0 }],
        }
      : null,
    !showingSheet && (detail?.content.rotate ?? false),
  )
  const previewStale = preview.updating || edited || (listMode && typing)
  const rowIndex = shownRow ? waiting.indexOf(shownRow) : -1
  const step = (delta: number) => {
    if (waiting.length === 0) return
    const next = waiting[(Math.max(0, rowIndex) + delta + waiting.length) % waiting.length]
    setChosenRow(next.id)
    setDraft(null)
  }

  const locked = detail?.limitations.some((limitation) => limitation.blocks_editing) ?? false
  const busy = printState.phase === 'sending' || printState.phase === 'waiting'

  return (
    <>
      <header className="mobile-bar">
        <button type="button" className="mobile-back" onClick={onBack}>
          ‹ {t('mobile.labels')}
        </button>
        <h1>{detail?.name ?? ''}</h1>
        <DesktopButton
          onClick={async () => {
            await flush()
            openFullEditor(id)
          }}
        />
      </header>

      <main className="mobile-body">
        {problem ? <p className="mobile-problem">{problem}</p> : null}

        {detail ? (
          <>
            <div className="mobile-preview">
              {preview.src ? (
                <img src={preview.src} alt={detail.name} className={previewStale ? 'updating' : undefined} />
              ) : null}
              {preview.failed && !previewStale ? <span className="mobile-saving">{t('mobile.previewFailed')}</span> : null}
              {saving ? <span className="mobile-saving">{t('mobile.saving')}</span> : null}
            </div>
            {listMode && list && list.rows.length > 0 ? (
              <div className="mobile-preview-bar">
                {wholeSheet ? (
                  <>
                    <button type="button" aria-label="‹" disabled={sheetPage <= 1} onClick={() => setSheetPage(sheetPage - 1)}>
                      ‹
                    </button>
                    <span>{t('mobile.sheetPage', { page: sheetPage, pages: sheetPages })}</span>
                    <button
                      type="button"
                      aria-label="›"
                      disabled={sheetPage >= sheetPages}
                      onClick={() => setSheetPage(sheetPage + 1)}
                    >
                      ›
                    </button>
                  </>
                ) : draftShown ? (
                  <span>{t('mobile.previewTyping')}</span>
                ) : (
                  <>
                    <button type="button" aria-label="‹" disabled={waiting.length < 2} onClick={() => step(-1)}>
                      ‹
                    </button>
                    <span>
                      {rowIndex >= 0 ? `${rowIndex + 1} / ${waiting.length}` : t('mobile.previewPrinted')}
                    </span>
                    <button type="button" aria-label="›" disabled={waiting.length < 2} onClick={() => step(1)}>
                      ›
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="mobile-link"
                  disabled={!wholeSheet && list.pending_rows === 0}
                  onClick={() => {
                    setWholeSheet(!wholeSheet)
                    setSheetPage(1)
                  }}
                >
                  {wholeSheet ? t('mobile.oneLabel') : t('mobile.wholeSheet')}
                </button>
              </div>
            ) : null}

            {listMode && list ? (
              <ListPanel
                docId={detail.id}
                list={list}
                chosenRow={shownRow?.id ?? null}
                onChange={(next) => {
                  // A row just added is the one to look at.
                  const added = next.rows.find((row) => !list.rows.some((old) => old.id === row.id))
                  setList(next)
                  if (added) {
                    setChosenRow(added.id)
                    setWholeSheet(false)
                  }
                }}
                onDraft={setDraft}
                onTyping={setTyping}
                onChoose={(id) => {
                  setChosenRow(id)
                  setDraft(null)
                  setWholeSheet(false)
                }}
                onProblem={setProblem}
              />
            ) : null}
            {!listMode && texts.length === 0 ? <p className="mobile-note">{t('mobile.noText')}</p> : null}
            {locked ? <p className="mobile-note">{t('mobile.readOnly')}</p> : null}
            {(listMode ? [] : groups).map((group, number) => {
              const text = texts[group[0]] ?? ''
              return (
                <label key={group.join('-')} className="mobile-field">
                  {groups.length > 1 || group.length > 1 ? (
                    <span>
                      {groups.length > 1 ? t('mobile.text', { number: number + 1 }) : t('mobile.textOnly')}
                      {group.length > 1 ? ` · ${t('mobile.textPlaces', { count: group.length })}` : ''}
                    </span>
                  ) : null}
                  <textarea
                    style={fontStyle(fontsOf[group[0]])}
                    value={text}
                    rows={Math.max(2, text.split('\n').length)}
                    disabled={locked}
                    onChange={(event) => changeText(group, event.target.value)}
                  />
                </label>
              )
            })}

            {listMode ? null : (
              <div className="mobile-copies">
                <span>{t('mobile.copies')}</span>
                <button type="button" aria-label="−" disabled={copies <= 1} onClick={() => setCopies(copies - 1)}>
                  −
                </button>
                <output>{copies}</output>
                <button type="button" aria-label="+" disabled={copies >= 99} onClick={() => setCopies(copies + 1)}>
                  +
                </button>
              </div>
            )}

            <div className="mobile-field">
              <span>{t('mobile.printer')}</span>
              <div className="mobile-printer-row">
                {printerList && printerList.length > 1 ? (
                  <select
                    aria-label={t('mobile.printer')}
                    value={printer}
                    onChange={(event) => {
                      chosenHere.current = true
                      setPrinter(event.target.value)
                      rememberPrinter(id, event.target.value)
                    }}
                  >
                    {byFit(printerList).map((item) => (
                      <option key={item.name} value={item.name}>
                        {printerOption(t, item)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <p className="mobile-printer">
                    {printerList && printerList.length === 1 ? printer : printerList ? t('mobile.noPrinter') : ''}
                  </p>
                )}
                <button
                  type="button"
                  className="mobile-gear"
                  aria-label={t('print.managePrinters')}
                  title={t('print.managePrinters')}
                  onClick={() => setManaging(true)}
                >
                  ⚙
                </button>
              </div>
            </div>
            {checking ? (
              <p className="mobile-note mobile-checking" role="status">
                <span className="spinner" aria-hidden="true" />
                {t('print.checkingPrinters')}
              </p>
            ) : fitWarning && (selectedPrinter?.fit === 'no' || selectedPrinter?.fit === 'maybe') ? (
              <p className="mobile-note">{fitWarning}</p>
            ) : null}
          </>
        ) : null}
      </main>

      {managing ? (
        <PrintersDialog
          page={pageQuestion}
          onClose={() => {
            setManaging(false)
            setPrintersVersion((value) => value + 1)
          }}
          onChanged={(network) => setPrinterList(withDevicePrinters(network, pageQuestion).printers)}
        />
      ) : null}

      {detail ? (
        <footer className="mobile-action">
          <PrintStatus state={printState} />
          <button
            type="button"
            className="mobile-print"
            disabled={!printer || busy || (listMode && (list?.pending_labels ?? 0) === 0)}
            onClick={() => void print()}
          >
            {busy
              ? t('mobile.sending')
              : t('mobile.print', { count: listMode ? (list?.pending_labels ?? 0) : copies })}
          </button>
        </footer>
      ) : null}
    </>
  )
}

/** The object's font in its field; the size stays 16 px so iOS does not zoom. */
function fontStyle(object: TextObject | undefined) {
  if (!object) return undefined
  return {
    fontFamily: `${JSON.stringify(object.font_family)}, system-ui, sans-serif`,
    fontWeight: object.font_weight,
    fontStyle: object.font_italic ? 'italic' : 'normal',
  }
}

function PrintStatus({ state }: { state: PrintState }) {
  const t = useT()
  switch (state.phase) {
    case 'waiting':
      return <p className="mobile-status">{t('mobile.printing', { printer: state.printer })}</p>
    case 'done':
      return <p className="mobile-status done">✓ {t('mobile.printed', { printer: state.printer })}</p>
    case 'failed':
      return <p className="mobile-status failed">{t('mobile.failed', { reason: state.reason })}</p>
    default:
      return null
  }
}

/** Back to the full editor; the device remembers that choice. */
function DesktopButton({ onClick }: { onClick: () => void }) {
  const t = useT()
  return (
    <button type="button" className="mobile-link" onClick={onClick}>
      {t('mobile.desktop')}
    </button>
  )
}
