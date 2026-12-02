import type {
  DocumentContent,
  DocumentDetail,
  DocumentInfo,
  DocumentListItem,
  Health,
  MergePreview,
  PreviewInfo,
  PrintSettings,
  Template,
} from './types'

function printQuery(settings: PrintSettings): string {
  const query = new URLSearchParams()
  if (settings.sheets) query.set('sheets', String(settings.sheets))
  else query.set('copies', String(settings.copies ?? 1))
  query.set('first', String(settings.first ?? 1))
  if (settings.outlines) query.set('outlines', 'true')
  if (settings.crop_marks) query.set('crop_marks', 'true')
  if (settings.reverse) query.set('reverse', 'true')
  if (settings.collate) query.set('collate', 'true')
  if (settings.group_per_page) query.set('group_per_page', 'true')
  if (settings.pending_only) query.set('pending_only', 'true')
  return query.toString()
}

export class ApiError extends Error {
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      // JSON bodies are strings; a FormData upload sets its own multipart type.
      ...(typeof init?.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  })
  if (!response.ok) {
    let detail = `${response.status} ${response.statusText}`
    try {
      const body = await response.json()
      if (typeof body?.detail === 'string') detail = body.detail
    } catch {
      // no JSON body; the status text will do
    }
    throw new ApiError(detail, response.status)
  }
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

export const api = {
  health: () => request<Health>('/api/health'),

  brands: () => request<string[]>('/api/templates/brands'),

  searchTemplates: (params: {
    q?: string
    brand?: string
    category?: string
    paper_size?: string
    limit?: number
    offset?: number
  }) => {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== '') query.set(key, String(value))
    }
    return request<{ total: number; items: Template[] }>(`/api/templates?${query}`)
  },

  saveTemplate: (template: Template) =>
    request<Template>('/api/templates', { method: 'POST', body: JSON.stringify(template) }),

  deleteTemplate: (brand: string, part: string) =>
    request<void>(`/api/templates/${encodeURIComponent(brand)}/${encodeURIComponent(part)}`, {
      method: 'DELETE',
    }),

  templateShortlist: () =>
    request<{ favorites: Template[]; recent: Template[] }>('/api/templates/shortlist'),

  setFavoriteTemplate: (brand: string, part: string, favorite: boolean) =>
    request<void>(`/api/templates/${encodeURIComponent(brand)}/${encodeURIComponent(part)}/favorite`, {
      method: 'PUT',
      body: JSON.stringify({ favorite }),
    }),

  markTemplateUsed: (brand: string, part: string) =>
    request<void>(`/api/templates/${encodeURIComponent(brand)}/${encodeURIComponent(part)}/used`, {
      method: 'POST',
    }),

  listDocuments: () => request<DocumentListItem[]>('/api/documents'),

  createDocument: (body: { name: string; brand: string; part: string; rotate?: boolean }) =>
    request<DocumentDetail>('/api/documents', { method: 'POST', body: JSON.stringify(body) }),

  importDocument: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return request<DocumentDetail>('/api/documents/import', { method: 'POST', body: form })
  },

  getDocument: (id: string) => request<DocumentDetail>(`/api/documents/${id}`),

  saveAs: (id: string, body: { path: string; name: string; overwrite?: boolean }) =>
    request<DocumentDetail>(`/api/documents/${id}/save-as`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  resolveFile: (id: string, keep: 'app' | 'file') =>
    request<DocumentDetail>(`/api/documents/${id}/file/resolve`, {
      method: 'POST',
      body: JSON.stringify({ keep }),
    }),

  renameDocument: (id: string, name: string) =>
    request<DocumentInfo>(`/api/documents/${id}/name`, {
      method: 'PUT',
      body: JSON.stringify({ name }),
    }),

  importFromFile: (path: string) =>
    request<DocumentDetail>('/api/documents/import-from-file', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),

  exportToFile: (id: string, path: string, name: string) =>
    request<DocumentInfo>(`/api/documents/${id}/export-to-file`, {
      method: 'POST',
      body: JSON.stringify({ path, name, overwrite: false }),
    }),

  mergePreview: (id: string) => request<MergePreview>(`/api/documents/${id}/merge`),

  setMerge: (id: string, type: string, sourcePath: string | null) =>
    request<DocumentDetail>(`/api/documents/${id}/merge`, {
      method: 'PUT',
      body: JSON.stringify({ type, source_path: sourcePath }),
    }),

  saveDocument: (id: string, content: DocumentContent, name?: string) =>
    request<DocumentDetail>(`/api/documents/${id}`, {
      method: 'PUT',
      body: JSON.stringify({ content, name }),
    }),

  deleteDocument: (id: string) =>
    request<void>(`/api/documents/${id}`, { method: 'DELETE' }),

  downloadUrl: (id: string) => `/api/documents/${id}/file`,

  previewInfo: (id: string, settings: PrintSettings) =>
    request<PreviewInfo>(`/api/documents/${id}/preview?${printQuery(settings)}`),

  previewImageUrl: (id: string, settings: PrintSettings, page: number, dpi: number, revision: number) =>
    `/api/documents/${id}/preview.png?${printQuery(settings)}&page=${page}&dpi=${dpi}&rev=${revision}`,

  /** One label, cut out of the page: for a row of the label's list, for
   *  values still being typed, or as the label stands. */
  labelImageUrl: (
    id: string,
    options: { row?: string; values?: Record<string, string>; dpi: number; revision: number; stamp?: string },
  ) => {
    const query = new URLSearchParams({ dpi: String(options.dpi), rev: String(options.revision) })
    if (options.row) query.set('row', options.row)
    if (options.values) query.set('values', JSON.stringify(options.values))
    if (options.stamp) query.set('v', options.stamp)
    return `/api/documents/${id}/label.png?${query}`
  },

  /** Embed a picture (PNG or SVG) in the document; an image object then
   *  refers to it by the returned name. */
  addImage: (id: string, blob: Blob, filename: string) => {
    const form = new FormData()
    form.append('file', blob, filename)
    return request<{ name: string; mimetype: string; size_bytes: number; revision: number }>(
      `/api/documents/${id}/images`,
      { method: 'POST', body: form },
    )
  },

  /** An image embedded in the document, for drawing it in the editor. */
  /** A barcode as the renderer draws it, in its frame, as SVG. */
  barcodePreviewUrl: (barcode: {
    backend: string
    style: string
    data: string
    w_pt: number
    h_pt: number
    show_text: boolean
    checksum: boolean
    color: string
  }) => {
    const query = new URLSearchParams({
      backend: barcode.backend,
      style: barcode.style,
      data: barcode.data,
      w: barcode.w_pt.toFixed(2),
      h: barcode.h_pt.toFixed(2),
      text: String(barcode.show_text),
      checksum: String(barcode.checksum),
      color: barcode.color,
    })
    return `/api/barcodes/preview.svg?${query}`
  },

  embeddedFileUrl: (id: string, name: string) =>
    `/api/documents/${id}/embedded?name=${encodeURIComponent(name)}`,

  printPdfUrl: (id: string, settings: PrintSettings) =>
    `/api/documents/${id}/print.pdf?${printQuery(settings)}`,
}
