import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import type { BarcodeObject, DocumentDetail, DocumentObject, Markup, TextObject } from '../api/types'
import { useT } from '../i18n'
import { fillFields } from './fields'
import { labelSize } from './label'
import { boundsOf, cssColor, frameOf, isSized, isUpright, toLabelVector, toLocalVector } from './objects'
import { layoutText, useFontsVersion } from './textLayout'
import { TextEditor } from './TextEditor'

type Drag =
  | { kind: 'move'; startX: number; startY: number; origin: DocumentObject[] }
  /** `dir`: which way the grabbed handle points, on the label (-1, 0 or 1). */
  | { kind: 'resize'; dir: { x: number; y: number }; startX: number; startY: number; origin: DocumentObject[] }
  | { kind: 'marquee'; startX: number; startY: number; x: number; y: number }

type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

const HANDLES: { id: Handle; fx: number; fy: number; cursor: string }[] = [
  { id: 'nw', fx: 0, fy: 0, cursor: 'nwse-resize' },
  { id: 'n', fx: 0.5, fy: 0, cursor: 'ns-resize' },
  { id: 'ne', fx: 1, fy: 0, cursor: 'nesw-resize' },
  { id: 'e', fx: 1, fy: 0.5, cursor: 'ew-resize' },
  { id: 'se', fx: 1, fy: 1, cursor: 'nwse-resize' },
  { id: 's', fx: 0.5, fy: 1, cursor: 'ns-resize' },
  { id: 'sw', fx: 0, fy: 1, cursor: 'nesw-resize' },
  { id: 'w', fx: 0, fy: 0.5, cursor: 'ew-resize' },
]

export type CanvasProps = {
  document: DocumentDetail
  objects: DocumentObject[]
  selection: string[]
  zoom: number
  showGrid: boolean
  showMarkup: boolean
  snap: boolean
  gridPt: number
  onSelectionChange: (ids: string[]) => void
  onObjectsPreview: (objects: DocumentObject[]) => void
  onObjectsCommit: (objects: DocumentObject[]) => void
  /** The text object being typed in on the label, if any. */
  editing?: { id: string; selectAll: boolean } | null
  onEditingChange?: (editing: { id: string; selectAll: boolean } | null) => void
}

/** Where an object can be picked up: its whole frame, as in the desktop
 *  app, not only the pixels it draws. A line gets a band at least 8 screen
 *  pixels wide. */
function HitArea({ object, zoom }: { object: DocumentObject; zoom: number }) {
  if (object.type === 'line') {
    return (
      <line
        x1={0}
        y1={0}
        x2={object.dx_pt}
        y2={object.dy_pt}
        stroke="transparent"
        strokeWidth={Math.max(object.line_width_pt, 8 / zoom)}
        pointerEvents="stroke"
      />
    )
  }
  if (isSized(object)) {
    return (
      <rect
        x={Math.min(0, object.w_pt)}
        y={Math.min(0, object.h_pt)}
        width={Math.abs(object.w_pt)}
        height={Math.abs(object.h_pt)}
        fill="transparent"
        pointerEvents="all"
      />
    )
  }
  return null
}

/** The resize cursor for a handle pointing (dx, dy) on the label. */
function cursorFor(dx: number, dy: number): string {
  const angle = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 180
  if (angle < 22.5 || angle >= 157.5) return 'ew-resize'
  if (angle < 67.5) return 'nwse-resize'
  if (angle < 112.5) return 'ns-resize'
  return 'nesw-resize'
}

/** The outline and handles of one selected object, drawn in its own frame
 *  so they turn and flip with it, as in the desktop app. */
function SelectionFrame({
  object,
  zoom,
  withHandles,
  onHandleDown,
}: {
  object: DocumentObject
  zoom: number
  withHandles: boolean
  onHandleDown: (event: React.PointerEvent, dir: { x: number; y: number }) => void
}) {
  const frame = frameOf(object)
  const handles =
    object.type === 'line'
      ? [{ id: 'end', fx: 1, fy: 1 }]
      : HANDLES
  return (
    <g transform={transformOf(object)}>
      {object.type === 'line' ? null : (
        <rect
          pointerEvents="none"
          x={Math.min(0, frame.w)}
          y={Math.min(0, frame.h)}
          width={Math.abs(frame.w)}
          height={Math.abs(frame.h)}
          fill="none"
          stroke="#1668c1"
          strokeDasharray="3 2"
          strokeWidth={0.6}
          vectorEffect="non-scaling-stroke"
        />
      )}
      {withHandles
        ? handles.map((handle) => {
            // Which way this handle points on the label, for the drag and the cursor.
            const local = { x: handle.fx * 2 - 1, y: handle.fy * 2 - 1 }
            const onLabel = toLabelVector(object, local.x, local.y)
            return (
              <rect
                key={handle.id}
                x={frame.w * handle.fx - 3 / zoom}
                y={frame.h * handle.fy - 3 / zoom}
                width={6 / zoom}
                height={6 / zoom}
                fill="#ffffff"
                stroke="#1668c1"
                strokeWidth={0.5}
                vectorEffect="non-scaling-stroke"
                style={{ cursor: object.type === 'line' ? 'crosshair' : cursorFor(onLabel.x, onLabel.y) }}
                onPointerDown={(event) => onHandleDown(event, onLabel)}
              />
            )
          })
        : null}
    </g>
  )
}

/** A barcode as the renderer draws it (Zint, libqrencode or built in), so
 *  the canvas shows what prints. Typing or resizing asks for a new drawing
 *  after a short pause; until it is in, the previous one stays, at its own
 *  size. While none is in yet, or the data cannot be drawn: a placeholder. */
function BarcodeShape({ object, fields }: { object: BarcodeObject; fields: Record<string, string> }) {
  const t = useT()
  const color = object.color.field ? '#000000ff' : (object.color.color ?? '#000000ff')
  // The barcode is rendered on its own, without the merge source: fields
  // are filled in here, with the first record, as on the first label.
  const data = fillFields(object.data, fields)
  const url = data
    ? api.barcodePreviewUrl({ ...object, data, color: color.length === 7 ? `${color}ff` : color })
    : null
  const [shown, setShown] = useState<{ url: string; w: number; h: number } | null>(null)
  const [failed, setFailed] = useState<string | null>(null)

  useEffect(() => {
    if (!url) return
    const size = { w: object.w_pt, h: object.h_pt }
    let cancelled = false
    const timer = window.setTimeout(() => {
      const image = new Image()
      image.onload = () => {
        if (cancelled) return
        setShown({ url, ...size })
        setFailed(null)
      }
      image.onerror = () => {
        if (!cancelled) setFailed(url)
      }
      image.src = url
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
    // The size travels in the address.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url])

  if (url && failed === url) {
    return (
      <g>
        <rect width={object.w_pt} height={object.h_pt} fill="#fdf0f0" stroke="#c44" strokeDasharray="3 2" strokeWidth={0.5} vectorEffect="non-scaling-stroke" />
        <text x={object.w_pt / 2} y={object.h_pt / 2} dominantBaseline="middle" textAnchor="middle" fontSize={Math.max(4, Math.min(8, object.h_pt / 3))} fill="#a33">
          {t('barcode.cannotDraw')}
        </text>
      </g>
    )
  }
  if (url && shown) {
    return (
      <g>
        <rect width={object.w_pt} height={object.h_pt} fill="none" stroke="#c8c8c8" strokeDasharray="3 2" strokeWidth={0.5} vectorEffect="non-scaling-stroke" />
        <image href={shown.url} width={shown.w} height={shown.h} preserveAspectRatio="none" />
      </g>
    )
  }
  return <BarcodePlaceholder object={object} />
}

/** Stand-in bars where no drawing of the barcode is (yet) available. */
function BarcodePlaceholder({ object }: { object: BarcodeObject }) {
  return (
    <g>
      <rect width={object.w_pt} height={object.h_pt} fill="#f4f4f4" stroke="#9a9a9a" strokeDasharray="3 2" strokeWidth={0.5} />
      {Array.from({ length: 28 }, (_, index) => (
        <rect
          key={index}
          x={4 + index * ((object.w_pt - 8) / 28)}
          y={4}
          width={((object.w_pt - 8) / 28) * (index % 3 === 0 ? 0.7 : 0.35)}
          height={Math.max(0, object.h_pt - (object.show_text ? 14 : 8))}
          fill={cssColor(object.color)}
        />
      ))}
      {object.show_text ? (
        <text x={object.w_pt / 2} y={object.h_pt - 3} textAnchor="middle" fontSize={7} fill="#333">
          {object.data}
        </text>
      ) : null}
    </g>
  )
}

/** What ${name} stands for on the first label: the variables' starting
 *  values and the first record of the merge source, read again when another
 *  source is chosen or the document is saved. */
function useFieldValues(doc: DocumentDetail): Record<string, string> {
  const [record, setRecord] = useState<Record<string, string>>({})
  const hasMerge = Boolean(doc.merge?.type && doc.merge.type !== 'None')
  const source = `${doc.merge?.type ?? ''}|${doc.merge?.source_path ?? ''}`
  useEffect(() => {
    if (!hasMerge) return
    let current = true
    api
      .mergePreview(doc.id)
      .then((preview) => {
        if (current) setRecord(preview.records[0] ?? {})
      })
      .catch(() => {
        if (current) setRecord({})
      })
    return () => {
      current = false
    }
  }, [doc.id, hasMerge, source])
  const variables = doc.variables
  return useMemo(() => {
    const values: Record<string, string> = {}
    for (const variable of variables) values[variable.name] = variable.value
    return hasMerge ? { ...values, ...record } : values
  }, [variables, record, hasMerge])
}

function transformOf(object: DocumentObject): string {
  const [a0, a1, a2, a3, a4, a5] = object.affine
  const matrix = `matrix(${a0} ${a1} ${a2} ${a3} ${a4} ${a5})`
  return `translate(${object.x_pt} ${object.y_pt}) ${matrix}`
}

/** A guide from the product definition (margin, fold, area for text);
 *  shown while designing, never printed. */
export function Guide({ markup, labelWidth, labelHeight }: { markup: Markup; labelWidth: number; labelHeight: number }) {
  const v = markup.values
  switch (markup.type) {
    case 'margin': {
      const x = v.x_size ?? v.size ?? 0
      const y = v.y_size ?? v.size ?? 0
      return <rect x={x} y={y} width={labelWidth - 2 * x} height={labelHeight - 2 * y} />
    }
    case 'line':
      return <line x1={v.x1 ?? 0} y1={v.y1 ?? 0} x2={v.x2 ?? 0} y2={v.y2 ?? 0} />
    case 'rect':
      return <rect x={v.x1 ?? 0} y={v.y1 ?? 0} width={v.w ?? 0} height={v.h ?? 0} rx={v.r ?? 0} />
    case 'circle':
      return <circle cx={v.x0 ?? 0} cy={v.y0 ?? 0} r={v.radius ?? 0} />
    case 'ellipse':
      return <ellipse cx={(v.x1 ?? 0) + (v.w ?? 0) / 2} cy={(v.y1 ?? 0) + (v.h ?? 0) / 2} rx={(v.w ?? 0) / 2} ry={(v.h ?? 0) / 2} />
    default:
      return null
  }
}

function LabelOutline({ document: doc }: { document: DocumentDetail }) {
  const { label_width_pt: w, label_height_pt: h, label_shape: shape } = doc
  const style = { fill: '#ffffff', stroke: '#8a8a8a', strokeWidth: 0.5, vectorEffect: 'non-scaling-stroke' as const }

  if (shape === 'ellipse') return <ellipse cx={w / 2} cy={h / 2} rx={w / 2} ry={h / 2} {...style} />
  if (shape === 'round' || shape === 'cd') {
    const r = doc.label_radius_pt ?? Math.min(w, h) / 2
    return (
      <>
        <circle cx={w / 2} cy={h / 2} r={r} {...style} />
        {doc.label_hole_pt ? (
          <circle cx={w / 2} cy={h / 2} r={doc.label_hole_pt} fill="#e8e8e8" stroke="#8a8a8a" strokeWidth={0.5} />
        ) : null}
      </>
    )
  }
  return <rect x={0} y={0} width={w} height={h} rx={doc.label_round_pt || 0} ry={doc.label_round_pt || 0} {...style} />
}

function ObjectShape({
  object,
  docId,
  fields,
}: {
  object: DocumentObject
  docId: string
  fields: Record<string, string>
}) {
  const t = useT()
  // Text is measured with the label's fonts; measure again once they are in.
  useFontsVersion()
  switch (object.type) {
    case 'box':
      return (
        <rect
          width={object.w_pt}
          height={object.h_pt}
          fill={cssColor(object.fill_color)}
          stroke={cssColor(object.line_color)}
          strokeWidth={object.line_width_pt}
        />
      )
    case 'ellipse':
      return (
        <ellipse
          cx={object.w_pt / 2}
          cy={object.h_pt / 2}
          rx={Math.max(0, object.w_pt / 2 - object.line_width_pt / 2)}
          ry={Math.max(0, object.h_pt / 2 - object.line_width_pt / 2)}
          fill={cssColor(object.fill_color)}
          stroke={cssColor(object.line_color)}
          strokeWidth={object.line_width_pt}
        />
      )
    case 'line':
      return (
        <line
          x1={0}
          y1={0}
          x2={object.dx_pt}
          y2={object.dy_pt}
          stroke={cssColor(object.line_color)}
          strokeWidth={object.line_width_pt}
        />
      )
    case 'text': {
      const layout = layoutText(object)
      const clipId = `clip-${object.id ?? 'text'}`
      return (
        <g clipPath={`url(#${clipId})`}>
          <clipPath id={clipId}>
            <rect width={object.w_pt} height={object.h_pt} />
          </clipPath>
          <text
            fill={cssColor(object.color)}
            fontFamily={`${JSON.stringify(object.font_family)}, "DejaVu Sans", sans-serif`}
            fontSize={layout.fontSize}
            fontWeight={object.font_weight}
            fontStyle={object.font_italic ? 'italic' : 'normal'}
            textDecoration={object.font_underline ? 'underline' : 'none'}
            xmlSpace="preserve"
          >
            {layout.lines.map((line, index) => (
              <tspan key={index} x={line.x} y={line.y}>
                {line.text}
              </tspan>
            ))}
          </text>
        </g>
      )
    }
    case 'barcode':
      return <BarcodeShape object={object} fields={fields} />
    case 'image':
      // An embedded image is drawn stretched over its frame, as gLabels does.
      // One taken from a merge field differs per record: a placeholder.
      if (object.embedded && object.src && !object.src_field) {
        return (
          <image
            href={api.embeddedFileUrl(docId, object.src)}
            width={object.w_pt}
            height={object.h_pt}
            preserveAspectRatio="none"
          />
        )
      }
      return (
        <g>
          <rect width={object.w_pt} height={object.h_pt} fill="#f0f4f8" stroke="#9a9a9a" strokeDasharray="3 2" strokeWidth={0.5} />
          <text x={object.w_pt / 2} y={object.h_pt / 2} textAnchor="middle" fontSize={8} fill="#556">
            {object.src ?? object.src_field ?? t('object.image')}
          </text>
        </g>
      )
    case 'unsupported':
      return (
        <g>
          <rect width={40} height={20} fill="#fde8e8" stroke="#c44" strokeDasharray="2 2" strokeWidth={0.5} />
          <text x={20} y={13} textAnchor="middle" fontSize={7} fill="#a33">
            {object.tag}
          </text>
        </g>
      )
  }
}

export function LabelCanvas(props: CanvasProps) {
  const { document: doc, objects, selection, zoom, showGrid, showMarkup, snap, gridPt } = props
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const fields = useFieldValues(doc)

  const { w: width, h: height } = labelSize(doc)
  // The label itself (shape and markup) lies in the direction of the product
  // definition; when rotated we draw it a quarter turn. The renderer puts the
  // design on the label turned a quarter clockwise back (PageRenderer upstream:
  // rotate(-90), translate(-w)), so the label is drawn here the inverse way.
  // Upstream's editor turns it the same way as the renderer instead, which
  // shows a guide at one end of the label at the other end of the design
  // than where it prints; for a symmetric label that makes no difference.
  const frameTransform = doc.content.rotate ? `translate(${width} 0) rotate(90)` : undefined

  const selected = useMemo(
    () => objects.filter((object) => object.id && selection.includes(object.id)),
    [objects, selection],
  )

  // One object is outlined in its own frame, so the outline turns with it;
  // several get one box around all of them as they are drawn.
  const single = selected.length === 1 ? selected[0] : null

  const selectionBounds = useMemo(() => {
    if (selected.length < 2) return null
    const boxes = selected.map(boundsOf)
    const x = Math.min(...boxes.map((b) => b.x))
    const y = Math.min(...boxes.map((b) => b.y))
    const right = Math.max(...boxes.map((b) => b.x + b.w))
    const bottom = Math.max(...boxes.map((b) => b.y + b.h))
    return { x, y, w: right - x, h: bottom - y }
  }, [selected])

  const pointAt = useCallback(
    (event: { clientX: number; clientY: number }) => {
      const rect = svgRef.current?.getBoundingClientRect()
      if (!rect) return { x: 0, y: 0 }
      return { x: (event.clientX - rect.left) / zoom, y: (event.clientY - rect.top) / zoom }
    },
    [zoom],
  )

  const snapValue = useCallback(
    (value: number) => (snap ? Math.round(value / gridPt) * gridPt : value),
    [snap, gridPt],
  )

  /** A click while typing only ends the typing (which keeps the text); a
   *  drag straight away would work from the objects before that change. */
  const endTyping = () => {
    if (!props.editing) return false
    ;(document.activeElement as HTMLElement | null)?.blur()
    return true
  }

  const startMove = (event: React.PointerEvent, object: DocumentObject) => {
    event.stopPropagation()
    if (endTyping()) return
    const point = pointAt(event)
    const ids = object.id
      ? event.shiftKey
        ? selection.includes(object.id)
          ? selection.filter((id) => id !== object.id)
          : [...selection, object.id]
        : selection.includes(object.id)
          ? selection
          : [object.id]
      : selection
    props.onSelectionChange(ids)
    if (object.type === 'unsupported') return
    setDrag({ kind: 'move', startX: point.x, startY: point.y, origin: objects })
    ;(event.target as Element).setPointerCapture?.(event.pointerId)
  }

  const startResize = (event: React.PointerEvent, dir: { x: number; y: number }) => {
    event.stopPropagation()
    const point = pointAt(event)
    setDrag({ kind: 'resize', dir, startX: point.x, startY: point.y, origin: objects })
    ;(event.target as Element).setPointerCapture?.(event.pointerId)
  }

  const onPointerMove = (event: React.PointerEvent) => {
    if (!drag) return
    const point = pointAt(event)

    if (drag.kind === 'marquee') {
      setDrag({ ...drag, x: point.x, y: point.y })
      return
    }

    const dx = point.x - drag.startX
    const dy = point.y - drag.startY

    if (drag.kind === 'move') {
      props.onObjectsPreview(
        drag.origin.map((object) => {
          if (!object.id || !selection.includes(object.id) || object.type === 'unsupported') return object
          return { ...object, x_pt: snapValue(object.x_pt + dx), y_pt: snapValue(object.y_pt + dy) }
        }),
      )
      return
    }

    props.onObjectsPreview(
      drag.origin.map((object) => {
        if (!object.id || !selection.includes(object.id)) return object
        // Work in the object's own frame: a handle and the pointer's travel
        // on the label become a side and a distance of the unturned object.
        const upright = isUpright(object)
        const along = toLocalVector(object, drag.dir.x, drag.dir.y)
        const hx = Math.abs(along.x) < 0.5 ? 0 : Math.sign(along.x)
        const hy = Math.abs(along.y) < 0.5 ? 0 : Math.sign(along.y)
        const local = toLocalVector(object, dx, dy)
        const fit = (value: number) => (upright ? snapValue(value) : value)

        if (object.type === 'line') {
          if (hx > 0 || hy > 0) return { ...object, dx_pt: object.dx_pt + local.x, dy_pt: object.dy_pt + local.y }
          return object
        }
        if (!isSized(object)) return object

        let { x_pt, y_pt, w_pt, h_pt } = object
        // Moving the near side moves the frame's origin, which lies on the
        // label along the object's own axes.
        let shiftX = 0
        let shiftY = 0
        if (hx < 0) {
          const right = x_pt + w_pt
          shiftX = upright ? fit(x_pt + local.x) - x_pt : local.x
          w_pt = upright ? right - (x_pt + shiftX) : w_pt - shiftX
        }
        if (hy < 0) {
          const bottom = y_pt + h_pt
          shiftY = upright ? fit(y_pt + local.y) - y_pt : local.y
          h_pt = upright ? bottom - (y_pt + shiftY) : h_pt - shiftY
        }
        if (hx > 0) w_pt = fit(w_pt + local.x)
        if (hy > 0) h_pt = fit(h_pt + local.y)
        const shift = toLabelVector(object, shiftX, shiftY)
        x_pt += shift.x
        y_pt += shift.y

        if (object.lock_aspect_ratio && object.w_pt > 0 && object.h_pt > 0) {
          const ratio = object.h_pt / object.w_pt
          h_pt = w_pt * ratio
        }
        return { ...object, x_pt, y_pt, w_pt: Math.max(1, w_pt), h_pt: Math.max(1, h_pt) }
      }),
    )
  }

  const onPointerUp = () => {
    if (!drag) return
    if (drag.kind === 'marquee') {
      const x1 = Math.min(drag.startX, drag.x)
      const y1 = Math.min(drag.startY, drag.y)
      const x2 = Math.max(drag.startX, drag.x)
      const y2 = Math.max(drag.startY, drag.y)
      const ids = objects
        .filter((object) => {
          const b = boundsOf(object)
          return b.x >= x1 && b.y >= y1 && b.x + b.w <= x2 && b.y + b.h <= y2
        })
        .map((object) => object.id)
        .filter((id): id is string => Boolean(id))
      props.onSelectionChange(ids)
    } else if (objects !== drag.origin) {
      // Only a real move or resize is a change; a click merely selects.
      props.onObjectsCommit(objects)
    }
    setDrag(null)
  }

  const onBackgroundDown = (event: React.PointerEvent) => {
    if (endTyping()) return
    const point = pointAt(event)
    if (!event.shiftKey) props.onSelectionChange([])
    setDrag({ kind: 'marquee', startX: point.x, startY: point.y, x: point.x, y: point.y })
  }

  const editingObject = props.editing
    ? (objects.find((object) => object.id === props.editing?.id && object.type === 'text') as TextObject | undefined)
    : undefined

  const finishEditing = (lines: string[] | null) => {
    const target = editingObject
    props.onEditingChange?.(null)
    if (!target || lines === null || lines.join('\n') === target.lines.join('\n')) return
    props.onObjectsCommit(objects.map((object) => (object === target ? { ...target, lines } : object)))
  }

  return (
    <div className="canvas-stage">
    <svg
      ref={svgRef}
      className="label-canvas"
      width={width * zoom}
      height={height * zoom}
      viewBox={`0 0 ${width} ${height}`}
      onPointerDown={onBackgroundDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      <g transform={frameTransform}>
        <LabelOutline document={doc} />
      </g>

      {showGrid ? (
        <g pointerEvents="none" opacity={0.5}>
          {Array.from({ length: Math.floor(width / gridPt) }, (_, index) => (
            <line key={`v${index}`} x1={(index + 1) * gridPt} y1={0} x2={(index + 1) * gridPt} y2={height} stroke="#d5dde5" strokeWidth={0.25} />
          ))}
          {Array.from({ length: Math.floor(height / gridPt) }, (_, index) => (
            <line key={`h${index}`} x1={0} y1={(index + 1) * gridPt} x2={width} y2={(index + 1) * gridPt} stroke="#d5dde5" strokeWidth={0.25} />
          ))}
        </g>
      ) : null}

      {showMarkup ? (
        <g transform={frameTransform} pointerEvents="none" fill="none" stroke="#b0bcc8" strokeDasharray="4 3" strokeWidth={0.4}>
          {doc.markups.map((markup, index) => (
            <Guide key={index} markup={markup} labelWidth={doc.label_width_pt} labelHeight={doc.label_height_pt} />
          ))}
        </g>
      ) : null}

      {objects.map((object, index) => (
        <g
          key={object.id ?? `new-${index}`}
          transform={transformOf(object)}
          onPointerDown={(event) => startMove(event, object)}
          onDoubleClick={() => {
            if (object.type === 'text' && object.id) props.onEditingChange?.({ id: object.id, selectAll: false })
          }}
          style={{ cursor: object.type === 'unsupported' ? 'not-allowed' : 'move' }}
        >
          <HitArea object={object} zoom={zoom} />
          {/* While typing, the text field shows the text instead. */}
          <g opacity={editingObject?.id === object.id ? 0 : 1}>
            <ObjectShape object={object} docId={doc.id} fields={fields} />
          </g>
        </g>
      ))}

      {single ? (
        <SelectionFrame
          object={single}
          zoom={zoom}
          withHandles={single.type !== 'unsupported'}
          onHandleDown={startResize}
        />
      ) : null}

      {selectionBounds ? (
        <g pointerEvents="none">
          <rect
            x={selectionBounds.x}
            y={selectionBounds.y}
            width={selectionBounds.w}
            height={selectionBounds.h}
            fill="none"
            stroke="#1668c1"
            strokeDasharray="3 2"
            strokeWidth={0.6}
            vectorEffect="non-scaling-stroke"
          />
        </g>
      ) : null}

      {selectionBounds && selected.every((object) => object.type !== 'unsupported') ? (
        <g>
          {HANDLES.map((handle) => (
            <rect
              key={handle.id}
              x={selectionBounds.x + selectionBounds.w * handle.fx - 3 / zoom}
              y={selectionBounds.y + selectionBounds.h * handle.fy - 3 / zoom}
              width={6 / zoom}
              height={6 / zoom}
              fill="#ffffff"
              stroke="#1668c1"
              strokeWidth={0.5}
              style={{ cursor: handle.cursor }}
              onPointerDown={(event) => startResize(event, { x: handle.fx * 2 - 1, y: handle.fy * 2 - 1 })}
            />
          ))}
        </g>
      ) : null}

      {drag?.kind === 'marquee' ? (
        <rect
          pointerEvents="none"
          x={Math.min(drag.startX, drag.x)}
          y={Math.min(drag.startY, drag.y)}
          width={Math.abs(drag.x - drag.startX)}
          height={Math.abs(drag.y - drag.startY)}
          fill="#1668c11a"
          stroke="#1668c1"
          strokeWidth={0.4}
        />
      ) : null}
    </svg>
      {editingObject ? (
        <TextEditor
          key={editingObject.id ?? ''}
          object={editingObject}
          zoom={zoom}
          selectAll={props.editing?.selectAll ?? false}
          onDone={finishEditing}
        />
      ) : null}
    </div>
  )
}
