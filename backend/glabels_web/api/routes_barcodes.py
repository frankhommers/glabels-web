"""A barcode as the renderer draws it, for the editor's canvas."""

from __future__ import annotations

import logging
import os
import shutil
import tempfile
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse

from ..render.barcode import BarcodeSpec, barcode_document
from ..render.runner import RenderError, RenderRequest
from .deps import AppState, state

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/barcodes", tags=["barcodes"])

# A frame larger than this is no barcode on a label; it only costs time.
MAX_SIZE_PT = 2000.0
MAX_DATA = 4096


@router.get("/preview.svg")
async def barcode_preview(
    backend: str = Query("", max_length=40),
    style: str = Query(..., min_length=1, max_length=40),
    data: str = Query(..., min_length=1, max_length=MAX_DATA),
    w: float = Query(..., gt=0, le=MAX_SIZE_PT),
    h: float = Query(..., gt=0, le=MAX_SIZE_PT),
    text: bool = True,
    checksum: bool = True,
    color: str = Query("#000000ff", pattern=r"^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$"),
    app: AppState = Depends(state),
) -> FileResponse:
    spec = BarcodeSpec(
        backend=backend, style=style, data=data, show_text=text, checksum=checksum, w_pt=w, h_pt=h, color=color
    )
    # The text under the bars is set in a font; a font added later counts.
    app.fonts.refresh_if_changed()
    folder = Path(app.settings.data_dir) / "cache" / "barcodes"
    target = folder / f"{spec.key()}-{app.fonts.stamp[:12]}.svg"
    if not target.exists():
        folder.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="glw-barcode-") as tmp:
            work = Path(tmp)
            document = work / "barcode.glabels"
            document.write_bytes(barcode_document(spec))
            try:
                await app.renderer.render_pdf(document, work / "barcode.pdf", RenderRequest(copies=1))
                await app.renderer.vectorize(work / "barcode.pdf", work / "barcode.svg")
            except RenderError as exc:
                log.warning("barcode preview failed: %s (%s)", exc, exc.stderr.strip()[-300:])
                raise HTTPException(status_code=422, detail=str(exc)) from exc
            # Two requests for the same barcode may race; either result is
            # right. Move next to the target first: the temporary folder may
            # be on another file system.
            staged = folder / f".{target.name}.{os.getpid()}.{id(work)}"
            shutil.move(str(work / "barcode.svg"), staged)
            os.replace(staged, target)
    # Data the barcode cannot hold (letters in an EAN) is drawn as nothing,
    # on paper too: say so, rather than show an empty frame.
    drawing = target.read_bytes()
    if b"<path" not in drawing and b"<use" not in drawing and b"<image" not in drawing:
        raise HTTPException(status_code=422, detail="this barcode cannot hold this data")
    # The address holds everything the drawing depends on except the fonts.
    return FileResponse(target, media_type="image/svg+xml", headers={"Cache-Control": "private, max-age=3600"})
