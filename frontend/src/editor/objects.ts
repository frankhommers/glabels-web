import type { DocumentObject } from '../api/types'

const noShadow = () => ({
  enabled: false,
  x_pt: 1.3,
  y_pt: 1.3,
  opacity: 0.5,
  color: { color: '#000000ff' },
})

const base = (x: number, y: number) => ({
  x_pt: x,
  y_pt: y,
  affine: [1, 0, 0, 1, 0, 0],
  shadow: noShadow(),
})

export function createObject(
  type: Exclude<DocumentObject['type'], 'unsupported' | 'image'>,
  x: number,
  y: number,
  /** First line of a new text object, in the user's language. */
  defaultText = 'Text',
): DocumentObject {
  switch (type) {
    case 'text':
      return {
        ...base(x, y),
        type: 'text',
        w_pt: 144,
        h_pt: 36,
        lock_aspect_ratio: false,
        lines: [defaultText],
        font_family: 'Liberation Sans',
        font_size: 12,
        font_weight: 'normal',
        font_italic: false,
        font_underline: false,
        color: { color: '#000000ff' },
        line_spacing: 1,
        align: 'left',
        valign: 'top',
        wrap: 'word',
        auto_shrink: false,
      }
    case 'box':
    case 'ellipse':
      return {
        ...base(x, y),
        type,
        w_pt: 72,
        h_pt: 48,
        lock_aspect_ratio: false,
        line_width_pt: 1,
        line_color: { color: '#000000ff' },
        fill_color: { color: '#00000000' },
      }
    case 'line':
      return {
        ...base(x, y),
        type: 'line',
        dx_pt: 72,
        dy_pt: 0,
        line_width_pt: 1,
        line_color: { color: '#000000ff' },
      }
    case 'barcode':
      return {
        ...base(x, y),
        type: 'barcode',
        w_pt: 144,
        h_pt: 54,
        lock_aspect_ratio: false,
        // Zint is available in our image and covers Code 128 and QR.
        backend: 'zint',
        style: 'code128',
        show_text: true,
        checksum: true,
        data: '1234567890',
        color: { color: '#000000ff' },
      }
  }
}

export function isSized(
  object: DocumentObject,
): object is Extract<DocumentObject, { w_pt: number }> {
  return 'w_pt' in object
}

/** Is the object's matrix the identity (not rotated, flipped or moved)? */
export function isUpright(object: DocumentObject): boolean {
  const [a0, a1, a2, a3, a4, a5] = object.affine
  return a0 === 1 && a1 === 0 && a2 === 0 && a3 === 1 && a4 === 0 && a5 === 0
}

/** A point in the object's own frame, in label coordinates: the object is
 *  drawn as `translate(x, y) matrix(affine)`. */
export function toLabel(object: DocumentObject, px: number, py: number) {
  const [a0, a1, a2, a3, a4, a5] = object.affine
  return { x: object.x_pt + a0 * px + a2 * py + a4, y: object.y_pt + a1 * px + a3 * py + a5 }
}

/** A direction (or distance) on the label, in the object's own frame. */
export function toLocalVector(object: DocumentObject, dx: number, dy: number) {
  const [a0, a1, a2, a3] = object.affine
  const det = a0 * a3 - a1 * a2
  if (Math.abs(det) < 1e-9) return { x: dx, y: dy }
  return { x: (a3 * dx - a2 * dy) / det, y: (-a1 * dx + a0 * dy) / det }
}

/** A direction in the object's own frame, on the label. */
export function toLabelVector(object: DocumentObject, dx: number, dy: number) {
  const [a0, a1, a2, a3] = object.affine
  return { x: a0 * dx + a2 * dy, y: a1 * dx + a3 * dy }
}

/** The object's frame in its own coordinates (a line: from start to end). */
export function frameOf(object: DocumentObject) {
  if (object.type === 'line') return { x: 0, y: 0, w: object.dx_pt, h: object.dy_pt }
  if (isSized(object)) return { x: 0, y: 0, w: object.w_pt, h: object.h_pt }
  return { x: 0, y: 0, w: 0, h: 0 }
}

/** Bounding box in label coordinates of the object as it is drawn, so with
 *  its matrix (rotation, flip) applied. */
export function boundsOf(object: DocumentObject) {
  const frame = frameOf(object)
  const corners = [
    toLabel(object, 0, 0),
    toLabel(object, frame.w, 0),
    toLabel(object, 0, frame.h),
    toLabel(object, frame.w, frame.h),
  ]
  const x = Math.min(...corners.map((c) => c.x))
  const y = Math.min(...corners.map((c) => c.y))
  const right = Math.max(...corners.map((c) => c.x))
  const bottom = Math.max(...corners.map((c) => c.y))
  return { x, y, w: right - x, h: bottom - y }
}

export function cssColor(spec: { color?: string | null; field?: string | null } | undefined): string {
  if (!spec) return 'none'
  // A field reference only gets a value when printing; in the editor we show
  // a neutral fill, like the desktop app.
  if (spec.field) return '#c0c0c080'
  return spec.color ?? 'none'
}

export function isTransparent(spec: { color?: string | null; field?: string | null } | undefined): boolean {
  if (!spec || spec.field) return false
  const value = spec.color
  if (!value) return true
  return value.length === 9 && value.slice(7) === '00'
}
