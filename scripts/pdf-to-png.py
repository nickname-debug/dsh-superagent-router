"""Render PDF pages to PNG images so a vision model can read them directly.

Usage: python pdf-to-png.py <pdf-path> <out-dir> [maxPages] [dpi]

Prints one JSON object: {ok, total, rendered, truncated, pages:[{index, path, width, height}], error?}
Scanned PDFs have no text layer, so this is the path that keeps their layout and figures.
"""
import json
import os
import sys


def main():
    pdf_path = sys.argv[1] if len(sys.argv) > 1 else ""
    out_dir = sys.argv[2] if len(sys.argv) > 2 else ""
    max_pages = int(sys.argv[3]) if len(sys.argv) > 3 else 10
    dpi = int(sys.argv[4]) if len(sys.argv) > 4 else 120
    if not pdf_path or not os.path.isfile(pdf_path):
        print(json.dumps({"ok": False, "error": "pdf not found"}, ensure_ascii=False))
        return
    if not out_dir:
        print(json.dumps({"ok": False, "error": "out-dir required"}, ensure_ascii=False))
        return
    try:
        import pymupdf as fitz  # PyMuPDF >= 1.24 prefers this name
    except Exception:
        import fitz  # noqa: F401 - older PyMuPDF

    os.makedirs(out_dir, exist_ok=True)
    document = fitz.open(pdf_path)
    total = document.page_count
    rendered = []
    for index in range(min(total, max_pages)):
        page = document.load_page(index)
        pixmap = page.get_pixmap(dpi=dpi)
        target = os.path.join(out_dir, f"page-{index + 1:03d}.png")
        pixmap.save(target)
        rendered.append({
            "index": index + 1,
            "path": target,
            "width": pixmap.width,
            "height": pixmap.height,
        })
    document.close()
    print(json.dumps({
        "ok": True,
        "total": total,
        "rendered": len(rendered),
        "truncated": total > len(rendered),
        "pages": rendered,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
