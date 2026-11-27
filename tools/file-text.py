#!/usr/bin/env python3
"""本地抽取文件文本（不联网）。供 privacy-guard 在文件附件出境前做敏感检测用。

用法：
  python3 file-text.py <path> [--max-chars N]
输出（JSON）：
  {"ok":true,"kind":"docx","chars":1234,"text":"..."}
  {"ok":false,"error":"unsupported"} / {"ok":false,"error":"pdf-text-unavailable"}

支持：txt/md/csv/json/xml/yaml/log/html/rtf/tex，
      docx/xlsx/pptx（zip + XML，标准库解析），
      pdf（优先 ~/.ocr-tool/bin/pdf-text，其次 Spotlight mdls）。

安全约定：
- 只读本地文件，不写任何东西、不联网；
- 单次最多输出 max-chars（默认 20000）个字符，足够做敏感检测与文本替换；
- 出错只返回简短错误码，不回显文件内容。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile
import xml.etree.ElementTree as ET
from html import unescape
from pathlib import Path

MAX_CHARS_DEFAULT = 20000
PDF_TEXT_BIN = Path(os.path.expanduser("~/.ocr-tool/bin/pdf-text"))

TEXT_EXTS = {
    ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".xml", ".yaml",
    ".yml", ".toml", ".ini", ".cfg", ".conf", ".log", ".tex", ".rtf", ".html",
    ".htm", ".py", ".js", ".ts", ".java", ".c", ".h", ".cpp", ".go", ".rs", ".sh",
}


def squash(text: str, max_chars: int) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text[:max_chars]


def read_plain(path: Path, max_chars: int) -> str:
    raw = path.read_bytes()[: max(max_chars * 4, 65536)]
    for enc in ("utf-8", "utf-16", "gb18030", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")


def strip_html(text: str) -> str:
    text = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", text)
    text = re.sub(r"(?s)<[^>]+>", " ", text)
    return unescape(text)


def strip_rtf(text: str) -> str:
    text = re.sub(r"\\'[0-9a-fA-F]{2}", " ", text)
    text = re.sub(r"\\[a-zA-Z]+-?\d* ?", " ", text)
    text = text.replace("{", " ").replace("}", " ")
    return text


def docx_text(path: Path) -> str:
    with zipfile.ZipFile(path) as zf:
        xml = zf.read("word/document.xml")
    root = ET.fromstring(xml)
    ns = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    paras = []
    for p in root.iter(ns + "p"):
        parts = []
        for node in p.iter():
            if node.tag == ns + "t" and node.text:
                parts.append(node.text)
            elif node.tag == ns + "tab":
                parts.append("\t")
            elif node.tag == ns + "br":
                parts.append("\n")
        line = "".join(parts).strip()
        if line:
            paras.append(line)
    return "\n".join(paras)


def xlsx_text(path: Path) -> str:
    with zipfile.ZipFile(path) as zf:
        shared = []
        if "xl/sharedStrings.xml" in zf.namelist():
            root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
            for si in root.iter(ns + "si"):
                shared.append("".join(t.text or "" for t in si.iter(ns + "t")))
        sheets = sorted(n for n in zf.namelist() if re.match(r"xl/worksheets/sheet\d+\.xml$", n))
        out = []
        for name in sheets:
            root = ET.fromstring(zf.read(name))
            ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
            for row in root.iter(ns + "row"):
                cells = []
                for c in row.iter(ns + "c"):
                    value = ""
                    v = c.find(ns + "v")
                    if c.get("t") == "s" and v is not None and v.text is not None:
                        try:
                            value = shared[int(v.text)]
                        except (ValueError, IndexError):
                            value = ""
                    elif c.get("t") == "inlineStr":
                        value = "".join(t.text or "" for t in c.iter(ns + "t"))
                    elif v is not None and v.text is not None:
                        value = v.text
                    if value:
                        cells.append(value)
                if cells:
                    out.append("\t".join(cells))
        return "\n".join(out)


def pptx_text(path: Path) -> str:
    with zipfile.ZipFile(path) as zf:
        slides = sorted(
            (n for n in zf.namelist() if re.match(r"ppt/slides/slide\d+\.xml$", n)),
            key=lambda n: int(re.search(r"(\d+)", n).group(1)),
        )
        out = []
        for i, name in enumerate(slides, 1):
            root = ET.fromstring(zf.read(name))
            ns = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
            lines = [t.text for t in root.iter(ns + "t") if t.text]
            if lines:
                out.append(f"[slide {i}] " + " ".join(lines))
        return "\n".join(out)


def _pdf_text_pypdf(path: Path) -> str:
    """可选依赖：pip install pypdf（Windows 上读 PDF 文本最省事，无需外部二进制）。"""
    try:
        from pypdf import PdfReader  # type: ignore
    except Exception:
        return ""
    try:
        parts = [page.extract_text() or "" for page in PdfReader(str(path)).pages]
        return "\n".join(parts)
    except Exception:
        return ""


def _pdf_text_poppler(path: Path) -> str:
    """可选依赖：poppler 的 pdftotext 在 PATH 上（macOS: brew install poppler / Windows: scoop install poppler）。"""
    exe = shutil.which("pdftotext") or shutil.which("pdftotext.exe")
    if not exe:
        return ""
    try:
        proc = subprocess.run([exe, "-layout", str(path), "-"], capture_output=True, timeout=60)
        if proc.returncode == 0:
            return proc.stdout.decode("utf-8", "replace")
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


def pdf_text(path: Path, max_chars: int) -> tuple[bool, str]:
    if PDF_TEXT_BIN.exists():
        try:
            proc = subprocess.run(
                [str(PDF_TEXT_BIN), str(path), "--max-chars", str(max_chars)],
                capture_output=True, timeout=60,
            )
            if proc.returncode == 0:
                data = json.loads(proc.stdout.decode("utf-8", "replace").strip() or "{}")
                if data.get("ok"):
                    return True, str(data.get("text", ""))
        except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
            pass
    text = _pdf_text_pypdf(path)
    if text.strip():
        return True, text
    text = _pdf_text_poppler(path)
    if text.strip():
        return True, text
    try:
        proc = subprocess.run(
            ["mdls", "-name", "kMDItemTextContent", "-raw", str(path)],
            capture_output=True, timeout=30,
        )
        text = proc.stdout.decode("utf-8", "replace")
        if text and text.strip() and text.strip() != "(null)":
            return True, text
    except (OSError, subprocess.SubprocessError):
        pass
    return False, ""


def extract(path: Path, max_chars: int) -> dict:
    ext = path.suffix.lower()
    try:
        if ext == ".pdf":
            ok, text = pdf_text(path, max_chars)
            if not ok:
                return {"ok": False, "error": "pdf-text-unavailable"}
            return {"ok": True, "kind": "pdf", "text": squash(text, max_chars)}
        if ext == ".docx":
            text = docx_text(path)
        elif ext == ".xlsx":
            text = xlsx_text(path)
        elif ext == ".pptx":
            text = pptx_text(path)
        elif ext in (".html", ".htm"):
            text = strip_html(read_plain(path, max_chars))
        elif ext == ".rtf":
            text = strip_rtf(read_plain(path, max_chars))
        elif ext in TEXT_EXTS:
            text = read_plain(path, max_chars)
        else:
            return {"ok": False, "error": "unsupported"}
        text = squash(text, max_chars).strip()
        if not text:
            return {"ok": False, "error": "empty"}
        return {"ok": True, "kind": ext.lstrip(".") or "text", "text": text}
    except (OSError, zipfile.BadZipFile, ET.ParseError, KeyError) as exc:
        return {"ok": False, "error": type(exc).__name__}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="本地抽取文件文本")
    parser.add_argument("path")
    parser.add_argument("--max-chars", type=int, default=MAX_CHARS_DEFAULT)
    args = parser.parse_args(argv)

    path = Path(os.path.expanduser(args.path))
    if not path.is_file():
        result = {"ok": False, "error": "not-found"}
    else:
        result = extract(path, max(1, args.max_chars))
        if result.get("ok"):
            result["chars"] = len(result["text"])
    payload = json.dumps(result, ensure_ascii=False) + "\n"
    # Windows 下 stdout 被重定向时 Python 使用 ANSI 代码页（cp936），Node 侧按 UTF-8 解析会乱码或报错；
    # 直接写 UTF-8 字节，保证跨平台输出一致。
    buffer = getattr(sys.stdout, "buffer", None)
    if buffer is not None:
        sys.stdout.flush()
        buffer.write(payload.encode("utf-8", "replace"))
        buffer.flush()
    else:
        sys.stdout.write(payload)
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
