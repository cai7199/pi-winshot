# Changelog

## [0.2.0] - 2026-12-04

- A read-only subagent is now confined without configuration. `pi-subagent` launches its read-only children with `SUBAGENT_SHELL=readonly` and exports their writable roots; this tool reads the same two variables and refuses to write outside them. Before this, only the `PI_WINSHOT_READONLY` opt-in existed, so a read-only subagent that happened to capture the screen wrote into the global cache directory — outside its own workspace, where nobody was looking.
- The confinement error no longer names a variable that may not be set: it says confined mode is on with no writable root.

## [0.1.1] - 2026-12-04

Documentation only; the code is identical to 0.1.0.

- The README told people to `pi install npm:pi-winshot`. The package is not on npm — it installs from git. A reader following the old line got a 404 and no explanation.
- `SKILL.md` still named `~/.cache/pi-shot` as the default output directory, but `paths.ts` writes to `~/.cache/pi-winshot` since 0.1.0. The one line a model reads before `read`ing the file pointed at a path that never exists.

## [0.1.0] - 2026-12-04

First release.

- `screenshot` tool (codemode only) with four targets: `screen` (multi-monitor stitched), `window` (title substring or handle), `region` (native-pixel rectangle), `list`.
- Window captures use `PrintWindow`, so occluded windows keep their own content; an all-black bitmap falls back to a screen grab and reports `mode: "copy"`.
- Per-monitor DPI awareness and `capture_rect` / `desktop_origin` in the result for PNG-to-screen coordinate conversion.
- Optional OCR via rapidocr (PP-OCRv6), merged into lines with a box per line, plus a `crop_warning` when a line touches the region edge.
- A model without image input gets OCR turned on automatically, and a result that says `vision: false` instead of inviting `read` on a placeholder.
- Default output directory trimmed to the newest 200 files / 128 MB.
