"""Optional OCR leg for the screenshot tool: reads text off a PNG with rapidocr.

Results are written to a file, never to stdout -- on Windows the console code
page corrupts UTF-8, turning Chinese (and accented) text into mojibake. The Node
side reads the file. capture.ps1 uses the same convention for the same reason.

Usage:
    python -X utf8 ocr.py --png <image.png> --out <result.json>

Output:
    {"ok": true, "text": "line per line", "lines": [{"text": "...", "score": 0.98, "box": [x, y, w, h]}], "elapse_ms": 15234, "device": "cuda"}
    {"ok": false, "error": "rapidocr is not installed: ..."}

Install (one of):
    pip install rapidocr onnxruntime            # CPU
    pip install rapidocr onnxruntime-gpu        # NVIDIA GPU, much faster on full screens
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import sys
import time
from pathlib import Path
from typing import TypedDict


class Block(TypedDict):
    """One detector fragment, normalised to the fields line merging needs."""

    text: str
    score: float
    y: float
    h: float
    x: float
    x2: float


def enable_nvidia_dlls() -> None:
    """Register the CUDA DLLs that pip packages ship, before onnxruntime loads.

    onnxruntime-gpu carries only the runtime itself; cublas / cudnn / cudart /
    cufft come from the nvidia-*-cu12 wheels and land in
    site-packages\\nvidia\\<component>\\bin. Windows LoadLibrary does not search
    there, so they have to be registered explicitly -- and it must happen before
    `import onnxruntime`, because once the DLL is bound it is too late.
    """
    if os.name != "nt":
        return
    base = Path(sys.prefix) / "Lib" / "site-packages" / "nvidia"
    for directory in glob.glob(str(base / "*" / "bin")):
        try:
            os.add_dll_directory(directory)
        except (AttributeError, OSError):
            continue
        os.environ["PATH"] = directory + os.pathsep + os.environ.get("PATH", "")


def cuda_ready() -> bool:
    try:
        import onnxruntime as ort

        return "CUDAExecutionProvider" in ort.get_available_providers()
    except Exception:  # noqa: BLE001 -- failing to probe just means no acceleration
        return False


def write(payload: dict, out: Path) -> int:
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    return 0


def debug(message: str) -> None:
    """Diagnostics go to stderr, and only when asked for. stdout stays clean: the
    Node side parses the result file, and a stray print would be invisible noise."""
    if os.environ.get("PI_WINSHOT_DEBUG"):
        print(message, file=sys.stderr)


def merge_rows(items: list) -> list[dict[str, object]]:
    """Rebuild whole lines from rapidocr's fragments.

    The detector splits a line into several boxes ("this sentence is in /
    contract.ts / and needs"), which is unreadable when glued back together
    naively. Two fragments belong to the same line when their vertical centres
    are within 0.6x the taller one's height; inside a line, sort by x. Fragments
    are joined with a space -- an extra space in Chinese is harmless, but an
    English word split in two is an incident.
    """
    blocks: list[Block] = []
    for item in items:
        try:
            box, text, score = item[0], item[1], item[2]
            points = list(box)
            # Empty / half boxes happen. Without coordinates a fragment cannot be
            # placed, so skip it -- and skip it BEFORE the division: sum(ys)/len(ys)
            # on an empty list raises ZeroDivisionError, which would turn the whole
            # OCR run into "failed" and lose every other line too.
            if len(points) < 4:
                continue
            ys = [float(point[1]) for point in points]
            xs = [float(point[0]) for point in points]
            center_y = sum(ys) / len(ys)
            height = max(ys) - min(ys)
        except Exception as exc:  # noqa: BLE001
            debug(f"skipped an unparseable fragment: {exc}")
            continue
        blocks.append(
            Block(
                text=str(text),
                score=float(score),
                y=center_y,
                h=height,
                x=min(xs),
                x2=max(xs),
            )
        )

    blocks.sort(key=lambda b: (b["y"], b["x"]))
    rows: list[list[Block]] = []
    for block in blocks:
        if rows:
            last = rows[-1]
            row_y = sum(i["y"] for i in last) / len(last)
            row_h = max(i["h"] for i in last)
            if abs(block["y"] - row_y) <= max(block["h"], row_h) * 0.6:
                last.append(block)
                continue
        rows.append([block])

    lines: list[dict[str, object]] = []
    for row in rows:
        row.sort(key=lambda i: i["x"])
        # Bounding box of the whole line, in this PNG's pixel coordinates.
        x1 = min(i["x"] for i in row)
        x2 = max(i["x2"] for i in row)
        y1 = min(i["y"] - i["h"] / 2 for i in row)
        y2 = max(i["y"] + i["h"] / 2 for i in row)
        lines.append(
            {
                "text": " ".join(i["text"] for i in row),
                "score": round(min(i["score"] for i in row), 3),
                "box": [round(x1), round(y1), round(x2 - x1), round(y2 - y1)],
            }
        )
    return lines


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--png", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    out = Path(args.out)
    png = Path(args.png)
    started = time.time()

    if not png.is_file():
        return write({"ok": False, "error": f"image not found: {png}"}, out)

    # CPU is the floor, GPU is a bonus: PI_WINSHOT_OCR_CUDA=0 (or PI_OCR_CUDA=0)
    # forces it off, which is the quickest way to rule the GPU in or out.
    flag = (
        os.environ.get("PI_WINSHOT_OCR_CUDA")
        or os.environ.get("PI_OCR_CUDA")
        or "auto"
    ).lower()
    use_cuda = flag not in ("0", "false", "off") and cuda_ready()

    try:
        # rapidocr 3.x. The older rapidocr_onnxruntime (1.2.3) is discontinued and
        # noticeably worse on the same image, so it is not supported.
        from rapidocr import RapidOCR
    except Exception as exc:  # noqa: BLE001 -- a missing dependency is an expected state
        return write(
            {
                "ok": False,
                "error": (
                    f"rapidocr is not installed for this interpreter ({exc}). "
                    "Install it with: "
                    f'"{sys.executable}" -m pip install rapidocr onnxruntime'
                ),
            },
            out,
        )

    try:
        try:
            engine = RapidOCR(params={"EngineConfig.onnxruntime.use_cuda": True}) if use_cuda else RapidOCR()
            result = engine(str(png))
        except Exception:
            if not use_cuda:
                raise
            # Out of VRAM, driver mismatch, missing DLL -- all of it falls back to
            # CPU: same result, just slower.
            engine = RapidOCR()
            result = engine(str(png))
            use_cuda = False
    except Exception as exc:  # noqa: BLE001
        return write({"ok": False, "error": f"OCR failed: {exc}"}, out)

    # 3.x returns a RapidOCROutput (parallel txts / scores / boxes sequences);
    # normalise it back into the (box, text, score) triples merge_rows expects.
    txts = list(getattr(result, "txts", None) or ())
    scores = list(getattr(result, "scores", None) or ())
    boxes = getattr(result, "boxes", None)
    items: list = []
    for index, content in enumerate(txts):
        box = [list(point) for point in boxes[index]] if boxes is not None and index < len(boxes) else []
        items.append((box, content, scores[index] if index < len(scores) else 0.0))

    lines = merge_rows(items)

    return write(
        {
            "ok": True,
            "text": "\n".join(str(line["text"]) for line in lines),
            "lines": lines,
            "device": "cuda" if use_cuda else "cpu",
            "elapse_ms": int((time.time() - started) * 1000),
        },
        out,
    )


if __name__ == "__main__":
    sys.exit(main())
