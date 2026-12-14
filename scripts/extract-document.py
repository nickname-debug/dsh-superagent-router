"""Extract plain text from an inbound document so the agent can read it.

Usage: python extract-document.py <path> [maxChars]

Prints one JSON object: {ok, name, ext, chars, truncated, text} or {ok:false, error}.
No third-party service is involved; every parser is local.
"""
import json
import os
import sys
import zipfile

MAX_DEFAULT = 200_000


def read_text_file(path):
    for encoding in ("utf-8", "utf-8-sig", "gb18030", "latin-1"):
        try:
            with open(path, "r", encoding=encoding) as handle:
                return handle.read()
        except UnicodeDecodeError:
            continue
    with open(path, "rb") as handle:
        return handle.read().decode("utf-8", "replace")


def extract_pdf(path):
    try:
        import fitz  # PyMuPDF

        doc = fitz.open(path)
        pages = [page.get_text() for page in doc]
        text = "\n".join(pages)
        doc.close()
        if text.strip():
            return text, f"{len(pages)} 页"
    except Exception:
        pass
    import pypdf

    reader = pypdf.PdfReader(path)
    text = "\n".join(page.extract_text() or "" for page in reader.pages)
    return text, f"{len(reader.pages)} 页"


def extract_docx(path):
    import docx

    document = docx.Document(path)
    parts = [paragraph.text for paragraph in document.paragraphs]
    for table in document.tables:
        for row in table.rows:
            parts.append("\t".join(cell.text for cell in row.cells))
    return "\n".join(parts), ""


def extract_xlsx(path):
    import openpyxl

    workbook = openpyxl.load_workbook(path, data_only=True)
    parts = []
    for sheet in workbook.worksheets:
        parts.append(f"## 工作表：{sheet.title}")
        for row in sheet.iter_rows(values_only=True):
            if row is None:
                continue
            cells = ["" if value is None else str(value) for value in row]
            if any(cell.strip() for cell in cells):
                parts.append("\t".join(cells))
    return "\n".join(parts), f"{len(workbook.worksheets)} 个工作表"


def extract_pptx(path):
    from pptx import Presentation

    presentation = Presentation(path)
    parts = []
    for index, slide in enumerate(presentation.slides, start=1):
        parts.append(f"## 第 {index} 页")
        for shape in slide.shapes:
            if getattr(shape, "has_text_frame", False) and shape.text_frame is not None:
                parts.append(shape.text_frame.text)
    return "\n".join(parts), f"{len(presentation.slides)} 页"


def extract_zip_text(path):
    with zipfile.ZipFile(path) as archive:
        names = [name for name in archive.namelist() if not name.endswith("/")]
        listing = "ZIP 内容清单：\n" + "\n".join(names[:200])
        return listing, ""


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else ""
    max_chars = int(sys.argv[2]) if len(sys.argv) > 2 else MAX_DEFAULT
    if not path or not os.path.isfile(path):
        print(json.dumps({"ok": False, "error": "file not found"}, ensure_ascii=False))
        return
    ext = os.path.splitext(path)[1].lower()
    size = os.path.getsize(path)
    name = os.path.basename(path)
    note = ""
    try:
        if ext == ".pdf":
            text, note = extract_pdf(path)
        elif ext == ".docx":
            text, note = extract_docx(path)
        elif ext in (".xlsx", ".xlsm"):
            text, note = extract_xlsx(path)
        elif ext == ".pptx":
            text, note = extract_pptx(path)
        elif ext == ".zip":
            text, note = extract_zip_text(path)
        elif ext in (".txt", ".md", ".csv", ".json", ".log", ".py", ".js", ".ts", ".html", ".htm", ".xml", ".yaml", ".yml", ".tex", ".c", ".cpp", ".h", ".java", ".go", ".sql", ".ini", ".conf"):
            text = read_text_file(path)
        else:
            try:
                text = read_text_file(path)
                if "\ufffd" in text[:2000] and ext not in (".txt", ".md"):
                    text = ""
            except Exception:
                text = ""
            if not text:
                text = f"（{ext or '未知'} 文件的二进制内容暂不支持直接提取，大小 {size} 字节；可转成 PDF/DOCX/TXT 再发。）"
        truncated = len(text) > max_chars
        if truncated:
            text = text[:max_chars] + f"\n…（已截断，原文共 {len(text)} 字符）"
        print(json.dumps({
            "ok": True,
            "name": name,
            "ext": ext,
            "bytes": size,
            "chars": len(text),
            "truncated": truncated,
            "note": note,
            "text": text,
        }, ensure_ascii=False))
    except Exception as error:  # noqa: BLE001 - report the parser failure verbatim
        print(json.dumps({"ok": False, "name": name, "ext": ext, "error": str(error)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
