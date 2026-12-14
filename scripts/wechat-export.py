#!/usr/bin/env python
"""Convert a text document into a WeChat-viewable artifact.

Contract: print one JSON object on stdout.
  text/html/markdown/json -> {"kind":"pdf","pdf":"...","png":"...","pages":N}
  csv                     -> {"kind":"xlsx","xlsx":"..."}
On failure: exit non-zero and print a readable error to stderr.
"""
from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import mimetypes
import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import fitz  # PyMuPDF
import markdown

CSS = """
@page { size: A4; margin: 16mm 14mm 16mm 14mm; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body {
  font-family: "Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif;
  font-size: 11.5pt; line-height: 1.6; color: #202124; margin: 0;
}
h1 { font-size: 20pt; margin: 0 0 10pt; border-bottom: 2px solid #d0d7de; padding-bottom: 6pt; }
h2 { font-size: 15pt; margin: 16pt 0 8pt; border-bottom: 1px solid #e1e4e8; padding-bottom: 3pt; }
h3 { font-size: 13pt; margin: 12pt 0 6pt; }
h4, h5, h6 { font-size: 12pt; margin: 10pt 0 4pt; }
p { margin: 5pt 0; }
ul, ol { margin: 5pt 0 5pt 20pt; padding: 0; }
li { margin: 2pt 0; }
table { border-collapse: collapse; width: 100%; margin: 8pt 0; font-size: 10pt; }
th, td { border: 1px solid #c9d1d9; padding: 4pt 6pt; text-align: left; vertical-align: top; }
th { background: #f3f5f7; font-weight: 600; }
tr:nth-child(even) td { background: #fafbfc; }
pre { background: #f6f8fa; border: 1px solid #e1e4e8; border-radius: 4pt;
      padding: 7pt 9pt; white-space: pre-wrap; word-break: break-word; font-size: 9.5pt; }
code { font-family: "Cascadia Mono", "Consolas", monospace; font-size: 9.5pt; }
:not(pre) > code { background: #f0f2f4; padding: 1pt 3pt; border-radius: 3pt; }
blockquote { margin: 6pt 0; padding: 4pt 10pt; border-left: 3px solid #c9d1d9; color: #57606a; background: #fafbfc; }
img { max-width: 100%; max-height: 200mm; object-fit: contain; display: block; margin: 6pt auto; }
hr { border: 0; border-top: 1px solid #d0d7de; margin: 12pt 0; }
a { color: #0969da; text-decoration: none; }
"""


def fail(message: str) -> "None":
    print(message, file=sys.stderr)
    raise SystemExit(1)


def safe_stem(path: Path) -> str:
    stem = re.sub(r"[^\w\u4e00-\u9fff.-]+", "_", path.stem).strip("._") or "document"
    return stem[:80]


def cache_key(path: Path) -> str:
    stat = path.stat()
    raw = f"{path.resolve()}|{stat.st_size}|{stat.st_mtime_ns}".encode("utf-8")
    return hashlib.sha1(raw).hexdigest()[:10]


def read_text(path: Path) -> str:
    for encoding in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return path.read_text(encoding=encoding)
        except UnicodeDecodeError:
            continue
    return path.read_text(encoding="utf-8", errors="replace")


def embed_images(body_html: str, base_dir: Path) -> str:
    """Embed local image references as data URIs so Edge needs no file access."""
    def replace(match: re.Match) -> str:
        tag = match.group(0)
        src_match = re.search(r"""src\s*=\s*(?:"([^"]*)"|'([^']*)')""", tag, re.I)
        if src_match is None:
            return tag
        src = (src_match.group(1) if src_match.group(1) is not None else src_match.group(2) or "").strip()
        if src == "" or src.startswith(("data:", "http://", "https://", "file://", "#")):
            return tag
        candidate = Path(src)
        if not candidate.is_absolute():
            candidate = (base_dir / candidate).resolve()
        if not candidate.is_file():
            return tag
        mime = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
        payload = base64.b64encode(candidate.read_bytes()).decode("ascii")
        data_uri = f"data:{mime};base64,{payload}"
        start = src_match.start(1) if src_match.group(1) is not None else src_match.start(2)
        end = src_match.end(1) if src_match.group(1) is not None else src_match.end(2)
        return tag[:start] + data_uri + tag[end:]

    return re.sub(r"<img\b[^>]*>", replace, body_html, flags=re.I | re.S)


def html_document(body_html: str, title: str, base_dir: Path) -> str:
    base_uri = base_dir.resolve().as_uri().rstrip("/") + "/"
    safe_title = html.escape(title)
    return (
        "<!doctype html><html><head><meta charset='utf-8'>"
        f"<base href='{html.escape(base_uri, quote=True)}'>"
        f"<title>{safe_title}</title><style>{CSS}</style></head>"
        f"<body>{body_html}</body></html>"
    )


def edge_pdf(html_text: str, html_path: Path, pdf_path: Path, edge: str) -> None:
    if not Path(edge).is_file():
        fail(f"Edge not found: {edge}")
    profile = Path(tempfile.mkdtemp(prefix="wechat-edge-", dir=str(html_path.parent)))
    try:
        cmd = [
            edge,
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            f"--user-data-dir={profile}",
            "--allow-file-access-from-files",
            f"--print-to-pdf={pdf_path}",
            "--no-pdf-header-footer",
            html_path.resolve().as_uri(),
        ]
        completed = subprocess.run(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=120,
            check=False,
        )
        if completed.returncode != 0 and not pdf_path.is_file():
            detail = completed.stderr.decode("utf-8", "replace").strip()
            fail(f"Edge PDF failed ({completed.returncode}): {detail[:800]}")
    finally:
        shutil.rmtree(profile, ignore_errors=True)
    if not pdf_path.is_file() or pdf_path.stat().st_size < 512:
        fail("Edge did not produce a usable PDF")


def pdf_and_preview(html_text: str, out_dir: Path, stem: str, key: str, edge: str) -> dict:
    artifact_dir = out_dir / f"{stem}-{key}"
    artifact_dir.mkdir(parents=True, exist_ok=True)
    html_path = artifact_dir / f".{stem}.html"
    pdf_path = artifact_dir / f"{stem}.pdf"
    png_path = artifact_dir / f"{stem}-preview.png"
    for stale in (pdf_path, png_path):
        try:
            stale.unlink()
        except FileNotFoundError:
            pass
    html_path.write_text(html_text, encoding="utf-8")
    try:
        edge_pdf(html_text, html_path, pdf_path, edge)
        doc = fitz.open(str(pdf_path))
        try:
            pages = doc.page_count
            if pages < 1:
                fail("converted PDF has no pages")
            page = doc[0]
            pix = page.get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
            pix.save(str(png_path))
        finally:
            doc.close()
    finally:
        try:
            html_path.unlink()
        except FileNotFoundError:
            pass
    return {
        "kind": "pdf",
        "pdf": str(pdf_path),
        "png": str(png_path),
        "pages": int(pages),
    }


def convert_text(path: Path, out_dir: Path, edge: str) -> dict:
    suffix = path.suffix.lower()
    text = read_text(path)
    stem = safe_stem(path)
    key = cache_key(path)

    if suffix in (".md", ".markdown"):
        body = markdown.markdown(
            text,
            extensions=["extra", "tables", "fenced_code", "sane_lists", "toc"],
            output_format="html5",
        )
    elif suffix == ".html" or suffix == ".htm":
        body = text
    elif suffix == ".json":
        try:
            body = f"<pre>{html.escape(json.dumps(json.loads(text), ensure_ascii=False, indent=2))}</pre>"
        except json.JSONDecodeError:
            body = f"<pre>{html.escape(text)}</pre>"
    else:  # .txt, .log
        body = f"<pre>{html.escape(text)}</pre>"

    body = embed_images(body, path.parent)
    return pdf_and_preview(html_document(body, path.stem, path.parent), out_dir, stem, key, edge)


def convert_csv(path: Path, out_dir: Path) -> dict:
    from openpyxl import Workbook
    from openpyxl.styles import Font
    from openpyxl.utils import get_column_letter

    text = read_text(path)
    sample = text[:4096]
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t")
        delimiter = dialect.delimiter
    except csv.Error:
        delimiter = ","
    rows = list(csv.reader(text.splitlines(), delimiter=delimiter))
    if not rows:
        fail("CSV is empty")
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Sheet1"
    for row in rows:
        sheet.append(row)
    for cell in sheet[1]:
        cell.font = Font(bold=True)
    for index in range(1, min(sheet.max_column, 40) + 1):
        width = 10
        for row in range(1, min(sheet.max_row, 200) + 1):
            value = sheet.cell(row=row, column=index).value
            if value is not None:
                width = max(width, min(len(str(value)) * 1.6 + 2, 50))
        sheet.column_dimensions[get_column_letter(index)].width = width
    sheet.freeze_panes = "A2"
    artifact_dir = out_dir / f"{safe_stem(path)}-{cache_key(path)}"
    artifact_dir.mkdir(parents=True, exist_ok=True)
    out = artifact_dir / f"{safe_stem(path)}.xlsx"
    workbook.save(out)
    return {"kind": "xlsx", "xlsx": str(out)}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--outdir", required=True)
    parser.add_argument("--edge", required=True)
    args = parser.parse_args()

    source = Path(args.input)
    if not source.is_file():
        fail(f"input not found: {source}")
    out_dir = Path(args.outdir)
    out_dir.mkdir(parents=True, exist_ok=True)
    suffix = source.suffix.lower()

    if suffix == ".csv":
        result = convert_csv(source, out_dir)
    elif suffix in (".md", ".markdown", ".txt", ".log", ".html", ".htm", ".json"):
        result = convert_text(source, out_dir, args.edge)
    else:
        fail(f"unsupported conversion format: {suffix}")

    print(json.dumps(result, ensure_ascii=False))
    if result["kind"] == "pdf":
        for key in ("pdf", "png"):
            file = Path(result[key])
            if not file.is_file() or file.stat().st_size < 256:
                fail(f"missing output: {file}")


if __name__ == "__main__":
    main()
