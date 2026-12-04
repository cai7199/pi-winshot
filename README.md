# pi-winshot

Windows screen, window and region capture for the [pi](https://github.com/earendil-works/pi) coding agent. One tool, `screenshot`, that saves a PNG and returns its path — plus optional OCR text when you need the characters, not the picture.

Windows only (`win32`). It drives PowerShell, which is already on the machine.

## Install

```bash
pi install git:github.com/cai7199/pi-winshot
```

Or from a clone, as a local package:

```bash
git clone https://github.com/cai7199/pi-winshot pi-winshot
pi install ./pi-winshot
```

Restart pi afterwards. Two resources load: the `screenshot` extension and the `screenshot` skill (the usage guide the model reads).

### Codemode must be on

The tool is registered with `exposure: "codemode"`, which means it lives inside the `codemode` tool and is **invisible while codemode is off**. If the model cannot find it, that is why:

```bash
pi --tools +codemode          # this session only
```

or make it permanent by adding `codemode` to `defaultTools` in `settings.json`. No other package enables it for you.

## Use

The tool is registered with `exposure: "codemode"`: it is **not** in the tool list and costs nothing in the always-on prompt. Call it from a codemode script:

```js
const shot = await tools.screenshot({ target: "screen" });
image(await tools.read({ path: shot.path }));
```

| `target` | captures | needs |
| --- | --- | --- |
| `screen` (default) | the whole desktop, monitors stitched | `monitor`: `"all"` or 1-based index |
| `window` | one window, by title substring or handle | `window` |
| `region` | a rectangle in native pixels | `region: "x,y,w,h"` |
| `list` | enumerates capturable windows | — |

On a machine reached over SSH, the session has no desktop: the window list is empty and every screen grab fails with an invalid handle. Run it in the console session (the one `explorer.exe` lives in), e.g. with `schtasks /create ... /it`.

The image never travels back through the tool result: returning an image block would bypass the `read` tool's 2000px / 4.5MB scaling guard, and one full-screen capture would fill a tool result on its own. The file stays on disk, so a second look costs no second capture.

## Optional: OCR

OCR is off by default and never required — a capture succeeds with no Python installed. It is worth having when the model has to copy a path, a version number or an error message verbatim, because the image channel caps at 2000px and turns 14px text into 11px (`s` reads as `c`).

1. Install Python 3.10+ and make sure `python` (or `py -3`) is on `PATH`.
2. Install the engine:

   ```bash
   python -m pip install rapidocr onnxruntime
   ```

3. Check it:

   ```bash
   python -m rapidocr --help
   ```

`rapidocr` 3.x runs PP-OCRv6 and is what this was tested with; the older `rapidocr_onnxruntime` package runs PP-OCRv3 and reads noticeably worse. If `python` is ambiguous on the machine, point the extension at one interpreter:

| variable | effect |
| --- | --- |
| `PI_WINSHOT_PYTHON` | interpreter to use (skips PATH detection) |
| `PI_WINSHOT_OCR_CUDA=1` | let `onnxruntime` use CUDA when available |
| `PI_WINSHOT_DEBUG=1` | OCR diagnostics on stderr |

A missing package never fails a capture: the PNG is saved and the result carries `ocr_error` with the `pip install` line to run.

### Models without image input

A model that declares no image input cannot see a PNG; `read` hands it a placeholder instead. The tool checks the current model and turns OCR **on automatically** in that case, so the content still arrives — as text, with each line's box — and the result says `vision: false` so the model does not go looking at the file. Pass `ocr: false` to suppress it.

## Where files go

`~/.cache/pi-winshot/shot-<timestamp>.png` by default. Name a shot to keep it:

```js
await tools.screenshot({ target: "window", window: "Excel", name: "before-edit" });
```

The default directory is treated as disposable: after each save it is trimmed to the newest 200 files / 128 MB. A named file is not protected from that — use `out_dir` for anything that has to survive.

| variable | effect |
| --- | --- |
| `PI_WINSHOT_DIR` | replace the default output directory |
| `PI_WINSHOT_READONLY=1` | refuse to write outside `PI_WINSHOT_WRITE_ROOTS` (a `;`-separated list) |
| `PI_WINSHOT_WRITE_ROOTS` | the directories a read-only agent may write to |

If you use [`pi-subagent`](https://github.com/cai7199/pi-subagent), nothing here needs setting: a subagent launched with `shell: readonly` exports `SUBAGENT_SHELL=readonly` and its writable roots, and this tool confines itself to those automatically — the subagent sandbox hook only sees `powershell`/`bash`, and this tool spawns pwsh itself.

## What it captures, and what it cannot

- **Occluded windows are fine.** Window captures use `PrintWindow`, so a window behind another still yields its own content (`mode: "printwindow"`). When that returns an all-black bitmap — some Chromium/Electron windows — it falls back to a screen grab (`mode: "copy"`), which includes whatever is in front.
- **Minimized windows are not captured.** `list` marks them `[minimized]`; restore first.
- **Windows Terminal, and some Electron apps, never reach GDI.** Both paths come back empty and the result says `blank: true`. Capture that rectangle as a `region` instead.
- **Multi-monitor, DPI and negative coordinates are handled.** The engine is per-monitor DPI aware, and `capture_rect` / `desktop_origin` in the result let a PNG coordinate be converted back to a screen coordinate.
- **Screen-locked, session 0 and a different user's session** cannot be read; the tool does not run there.

## Alternatives

- **Just want to drive an app?** [`agent-desktop`](https://github.com/vercel-labs/agent-desktop) (Vercel Labs) is the mature computer-use CLI: it reads the Windows UI Automation tree, exposes every element as a `ref`, and ships 67 MCP tools. It also has a `screenshot` command. Reach for it when the goal is *operating* a window; reach for this one when the goal is *looking* at a screen region, reading its text, and moving on. It has no region capture and no OCR, and returns images base64-inline by default.
- **Browser page content?** Use Playwright / the `browser_screenshot` tool. A desktop capture of a browser window carries DPI and scaling artefacts that a DOM-level screenshot does not.
- **Linux or macOS?** This extension does not run there.

## Licence

MIT.
