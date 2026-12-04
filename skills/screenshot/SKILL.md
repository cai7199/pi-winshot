---
name: screenshot
description: "Codemode screenshot tool manual: capture the desktop screen, a specific window, or a screen region to PNG. Reachable only from a codemode script."
---

# Looking at the screen

`screen` / `window` / `region` / `list` have exactly one entry point: call `screenshot` from a codemode script. It is **not** in the tool list (codemode only by default), so not seeing `take_screenshot` or similar is expected — don't go looking for it.

```js
const shot = await tools.screenshot({ target: "screen" });
image(await tools.read({ path: shot.path }));
```

The tool **saves a PNG and hands back a path** — plus its size, `mode`, and the OCR text when you asked for it; it never returns the image itself. Viewing always goes through `read`, the only path an image takes into context.

## Four targets

| target | what it captures | parameters needed |
| --- | --- | --- |
| `screen` | the whole desktop (multiple monitors stitched together), default | `monitor` (`"all"` or a 1-based index) |
| `window` | one window | `window` (title substring or window handle) |
| `region` | a rectangle on screen | `region: "x,y,w,h"` or `[x,y,w,h]` |
| `list` | enumerate windows first; minimized ones are marked `[minimized]` | — |

Don't know the title? Start with `list`:

```js
const r = await tools.screenshot({ target: "list" });
console.log(r.windows.map((w) => `${w.title} [${w.process}] ${w.handle}${w.minimized ? " [minimized]" : ""}`).join("\n"));
```

## Three hard rules

1. **List first, and pass a handle when the title is not unique.** `window` matches a title substring (case-insensitive), and the numeric handle from `list` is the only unambiguous choice. A wrong title fails with `capture_failed`, costing a wasted round trip. Title matching skips minimized windows; if every match is minimized, it fails with the candidate handles.
2. **Look at what you captured.** Getting a path back and not `read`ing it is a wasted capture.
3. **To read text, capture a region — the full screen is only for locating.** `read` caps the long edge at 2000px, so a wide full-screen image gets downscaled and small code text turns illegible — `s` comes out as `c`, `[` as `{`. The `scaled: true` in the result tells you the image was downscaled. A `region` capture with both edges at most 2000 pixels keeps its native resolution. It is cheaper too — images are billed by area.

## When the text won't read: `ocr: true`

The model is strong on structure and paragraph ownership, weak on single characters (the scaling problem above is exactly that). rapidocr (PP-OCRv6) fills that gap: paths, menus, button hints and the spaces between English words in the UI mostly come out right.

But it is glyph recognition, so similar letters still fail (`l`/`i`, `r`/`t`, `W`/`V`) and thin symbols such as `|` disappear entirely. Use it to check "does this paragraph mean what I think", not to blindly transcribe a run of identifiers — for key strings, still compare against the image.

The split: **structure, paragraph ownership and what happened on screen → the image; verbatim copying (paths, version numbers, error messages) → OCR.**

```js
const shot = await tools.screenshot({ target: "region", region: "820,300,620,420", ocr: true });
image(await tools.read({ path: shot.path }));   // the model reads it too
console.log(shot.text);                          // OCR text, merged by line
```

The cost is latency: it loads an ONNX model, on the order of ten times a plain capture; a region is far faster. Off by default — turn it on only when "this text must be exact", and **prefer a small `region`**, because OCR only reads that image.

**Also don't tile to improve accuracy.** Splitting left/right cuts every line in half, and the reading order across tiles cannot be reassembled; more tiles means slower and more fragments. If it is unreadable, capture a smaller `region` — don't cut the image up.

`ocr_ms` in the result is how long it took; `ocr_error` means OCR failed while **the capture itself still succeeded** (a missing rapidocr or a missing Python never fails the capture).

Each entry in `lines` carries a `score`, but that number only reflects how confident the model is about its own segmentation, not whether the characters are right — a high score can still read `W` as `V`. Use it to filter noise (very low scores are icon debris; drop them), not as an accuracy readout.

It also carries `box: [x, y, w, h]` — where that line sits inside the PNG. That is how you turn "the third line says X" into a precise `region`: convert the PNG box to a native-pixel region using the capture geometry below.

A box is only valid for the capture it came from. If the target keeps moving — scrolling, animation, a UI that repaints — crop immediately, or take a fresh full-screen capture and use the new box.

If an OCR line touches the right or bottom edge of the PNG, the result carries `crop_warning`: the region may have cut the line. Widen the region and capture again. Without OCR the tool cannot detect clipped text, so leave a little margin around anything you need to read verbatim.

## Two `mode` values

`mode` in the result tells you where the image came from:

- `printwindow` — uses `PrintWindow`, so **it captures the window even when occluded**, and the content is that window's own.
- `copy` — grabbed off the screen, so **whatever is in front gets captured too**.

So "what does that background app look like" means switching to that window first, or accepting that `copy` mode drags occluders along.

Also, some Chromium/Electron/Terminal windows give `PrintWindow` nothing (an all-black bitmap), and the tool then falls back to `copy` automatically — so check `mode`; don't assume it is always `printwindow`. `blank: true` means both paths came back empty: that window's content never reaches GDI (Windows Terminal is the usual case), so no window capture can see it — retake the same rectangle as a `region`.

## Coordinates

`region` and `capture_rect` use native pixels relative to the virtual desktop's top-left. `capture_rect` gives the original rectangle for a full desktop, monitor, window, or region capture. Result `width` and `height` describe the saved PNG.

To convert a PNG box, multiply x and w by `capture_rect.width / width`, and y and h by `capture_rect.height / height`. Add `capture_rect.x` and `capture_rect.y` to the scaled x and y. Round the rectangle outward to whole pixels for a `region` call. If `read` scales the PNG further, first apply the ratio shown by `read` to the measurements. `desktop_origin` gives the Windows desktop offset to add when you need Windows coordinates, including negative offsets for monitors to the left or above the primary display.

## Where output goes

Default is `~/.cache/pi-winshot/shot-<timestamp>.png`; names never collide. To keep evidence, name it yourself:

```js
await tools.screenshot({ target: "window", window: "Excel", name: "before-edit" });
await tools.screenshot({ target: "window", window: "Excel", name: "after-edit" });
```

## When not to use it

- **Information the thing can tell you itself** — a page's layout, a cell's value, a file's metadata: read it from the source instead of capturing a window. Pixels are one lossy rendering of something you can usually get exactly.
- **Reading code or files** — use `read`; a screenshot only gives you a pile of illegible anti-aliasing.
- **Browser page content while controlling a browser** — use Playwright `browser_screenshot` / `browser_snapshot` instead; it captures DOM-level page content without desktop DPI/scaling effects.
- **Handing a screenshot to a human as a deliverable** — this is not a screenshot service; it is how I look at the world for myself.
