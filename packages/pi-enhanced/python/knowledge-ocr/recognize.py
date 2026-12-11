"""Offline, page-bounded OCR. Only stdin and the container's temporary directory are used."""
import io
import json
import re
import subprocess
import sys
from pathlib import Path
from PIL import Image


def command(args, seconds=5):
    return subprocess.run(args, check=True, timeout=seconds, capture_output=True).stdout


def recognize(raw, kind, selection):
    if len(raw) > 8 * 1024 * 1024:
        raise ValueError("limit-exceeded")
    source = Path("/tmp/attachment")
    source.write_bytes(raw)
    if kind == "pdf":
        info = command(["pdfinfo", str(source)]).decode("utf8", "replace")
        count = int(re.search(r"^Pages:\s+(\d+)$", info, re.M)[1])
        pages = list(range(1, count + 1)) if selection == "all" else [int(n) for n in selection.split(",")]
        if count > 300 or len(pages) > 12 or any(n < 1 or n > count for n in pages):
            raise ValueError("limit-exceeded")
    else:
        pages = [1]
    result = []
    for page in pages:
        if kind == "pdf":
            command(["pdftoppm", "-f", str(page), "-l", str(page), "-scale-to", "1800",
                     "-singlefile", "-png", str(source), "/tmp/page"])
        else:
            with Image.open(io.BytesIO(raw)) as image:
                if image.format not in ("PNG", "JPEG") or image.width * image.height > 12_000_000:
                    raise ValueError("limit-exceeded")
                image.thumbnail((2400, 2400))
                image.convert("RGB").save("/tmp/page.png")
        text = command(["tesseract", "/tmp/page.png", "stdout", "-l", "eng+chi_sim"], 8).decode().strip()
        if text:
            result.append({"pageNumber": page, "text": text})
    if not result:
        raise ValueError("ocr-required")
    return {"pages": result, "warnings": ["ocr-page:" + str(item["pageNumber"]) for item in result]}


try:
    frame = {"result": recognize(sys.stdin.buffer.read(8 * 1024 * 1024 + 1), *sys.argv[1:])}
except ValueError as error:
    frame = {"error": str(error) if str(error) in ("limit-exceeded", "ocr-required") else "invalid-document"}
except (OSError, subprocess.SubprocessError, TypeError, Image.DecompressionBombError):
    frame = {"error": "invalid-document"}
print(json.dumps(frame, ensure_ascii=False))
