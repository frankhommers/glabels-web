"""One barcode as the renderer draws it, for the editor.

The editor cannot draw barcodes itself the way they print: Zint and
libqrencode each make their own choices (quiet zone, error correction, text
under the bars). So the editor shows what the renderer makes of a document
with nothing but that barcode, on a label exactly the size of its frame.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass

from lxml import etree

from ..colors import Rgba
from ..units import format_length

SUPPORTED_VERSION = "4.0"


@dataclass(frozen=True)
class BarcodeSpec:
    backend: str
    style: str
    data: str
    show_text: bool
    checksum: bool
    w_pt: float
    h_pt: float
    # A CSS colour (#rrggbbaa); a colour from a merge field is drawn black.
    color: str = "#000000ff"

    def key(self) -> str:
        parts = [
            self.backend,
            self.style,
            self.data,
            str(self.show_text),
            str(self.checksum),
            f"{self.w_pt:.3f}",
            f"{self.h_pt:.3f}",
            self.color,
        ]
        return hashlib.sha256("\x00".join(parts).encode("utf-8")).hexdigest()[:32]


def barcode_document(spec: BarcodeSpec) -> bytes:
    """A .glabels document of one label the size of the barcode's frame,
    holding only that barcode at its top left."""
    w = format_length(spec.w_pt)
    h = format_length(spec.h_pt)
    root = etree.Element("Glabels-document", version=SUPPORTED_VERSION)
    # Upstream refuses a template without brand and part.
    template = etree.SubElement(
        root, "Template", brand="glabels-web", part="barcode", size="Other", width=w, height=h, description=""
    )
    label = etree.SubElement(
        template, "Label-rectangle", id="0", width=w, height=h, round="0pt", x_waste="0pt", y_waste="0pt"
    )
    etree.SubElement(label, "Layout", nx="1", ny="1", x0="0pt", y0="0pt", dx=w, dy=h)
    objects = etree.SubElement(root, "Objects", id="0", rotate="false")
    etree.SubElement(
        objects,
        "Object-barcode",
        x="0pt",
        y="0pt",
        w=w,
        h=h,
        a0="1",
        a1="0",
        a2="0",
        a3="1",
        a4="0",
        a5="0",
        lock_aspect_ratio="false",
        backend=spec.backend,
        style=spec.style,
        text="true" if spec.show_text else "false",
        checksum="true" if spec.checksum else "false",
        data=spec.data,
        color=Rgba.from_css(spec.color).to_attr(),
    )
    etree.SubElement(root, "Data")
    return etree.tostring(root, xml_declaration=True, encoding="UTF-8")
