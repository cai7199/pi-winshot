/**
 * pi-winshot — screen / window / region capture for the pi coding agent.
 *
 * One tool, `screenshot`, dispatched by `target`: screen (default, the whole
 * virtual desktop) / window (by title or handle) / region (a rectangle) / list
 * (enumerate windows first). Registered with `exposure: "codemode"`, so it
 * costs nothing in the always-on prompt and is reachable only from a codemode
 * script as `tools.screenshot({...})`. Usage guide: skills/screenshot/SKILL.md.
 *
 * Why this is not a three-line PowerShell snippet at each call site: DPI
 * scaling, negative coordinates on multi-monitor desktops, occluded windows
 * (PrintWindow), and Chromium windows that return all-black all have to be
 * handled, and getting them right once is cheaper than every time.
 *
 * **Saves a PNG, never inlines one.** Returning an image block would bypass the
 * 2000px / 4.5MB scaling guard on the `read` tool, and a single full-screen
 * capture would blow up the tool result. Viewing always goes through `read`,
 * which downscales; the file stays on disk for a second look.
 *
 * **`ocr: true` is the verbatim-text fallback.** The model is strong on layout
 * and semantics and weak on single characters (the 2000px channel turns `s`
 * into `c`); rapidocr is the reverse, so the two cross-check. Off by default —
 * it loads an ONNX model per call.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";

import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

import { fail, runEngine } from "./engine.ts";
import type { ScreenshotDetails } from "./engine.ts";
import { runOcr } from "./ocr.ts";
import { DEFAULT_DIR, safeName, shotDir, ShotDirError, stamp } from "./paths.ts";
import { pruneCache } from "./retention.ts";

const TARGETS = ["screen", "window", "region", "list"] as const;
type Target = (typeof TARGETS)[number];

/** What a tool result can carry; `structuredContent` is typed as this by the host. */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const ScreenshotParams = Type.Object({
	target: Type.Optional(
		Type.Union(
			[Type.Literal("screen"), Type.Literal("window"), Type.Literal("region"), Type.Literal("list")],
			{
				default: "screen",
				description:
					"screen = whole desktop (default); window = one window; region = a rectangle; list = enumerate capturable windows first.",
			},
		),
	),
	window: Type.Optional(
		Type.Union([Type.String(), Type.Number()], {
			description:
				"target=window: title substring (case-insensitive) or window handle (number, unambiguous). Use target=list when the title is unknown.",
		}),
	),
	region: Type.Optional(
		Type.Union([Type.String(), Type.Array(Type.Number(), { minItems: 4, maxItems: 4 })], {
			description:
				'target=region: "x,y,w,h" or [x,y,w,h] in native pixels from the virtual desktop top-left (same origin as a full screen capture). Use it to read small text.',
		}),
	),
	monitor: Type.Optional(
		Type.Union([Type.Literal("all"), Type.Number({ minimum: 1 })], {
			default: "all",
			description:
				"target=screen: 'all' (default) stitches every display into one virtual desktop, or a 1-based display index.",
		}),
	),
	out_dir: Type.Optional(Type.String({ description: `Directory for the PNG. Default ${DEFAULT_DIR}.` })),
	name: Type.Optional(
		Type.String({ description: "File name without extension. Default is timestamped so earlier shots are never overwritten." }),
	),
	ocr: Type.Optional(
		Type.Boolean({
			description:
				"Also return the text (rapidocr) as text/lines. Omit to decide from the model's image support; false forces it off.",
		}),
	),
});

const WindowInfo = Type.Object({
	title: Type.String(),
	process: Type.String(),
	handle: Type.Number(),
	width: Type.Number(),
	height: Type.Number(),
	minimized: Type.Optional(
		Type.Boolean({ description: "true = minimized; it stays listed but cannot be captured until restored." }),
	),
});

const Point = Type.Object({ x: Type.Number(), y: Type.Number() });
const CaptureRect = Type.Object({ x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number() });

const ScreenshotOutput = Type.Object({
	ok: Type.Boolean(),
	target: Type.String(),
	path: Type.Optional(Type.String()),
	width: Type.Optional(Type.Number()),
	height: Type.Optional(Type.Number()),
	bytes: Type.Optional(Type.Number()),
	scaled: Type.Optional(Type.Boolean()),
	capture_rect: Type.Optional(CaptureRect),
	desktop_origin: Type.Optional(Point),
	mode: Type.Optional(Type.String()),
	blank: Type.Optional(
		Type.Boolean({
			description:
				"true = the captured bitmap is entirely black. Windows Terminal and Electron windows do not paint through GDI, so neither PrintWindow nor a screen grab sees them; capture that rectangle with target=region instead.",
		}),
	),
	title: Type.Optional(Type.String()),
	crop_warning: Type.Optional(
		Type.String({
			description: "Present when an OCR line touches the captured region's edge; the text may be clipped.",
		}),
	),
	text: Type.Optional(Type.String({ description: "OCR text, merged by line; cross-check it against the image." })),
	vision: Type.Optional(
		Type.Boolean({
			description:
				"Whether the current model can see images. false means the PNG is on disk but this model cannot look at it, so only OCR text is usable.",
		}),
	),
	ocr_used: Type.Optional(Type.Boolean({ description: "Whether OCR actually ran for this capture." })),
	lines: Type.Optional(
		Type.Array(
			Type.Object({
				text: Type.String(),
				score: Type.Number(),
				box: Type.Array(Type.Number(), {
					description:
						"[x, y, w, h] of this line inside the PNG (origin at its top-left). Scale x/w by capture_rect.width/width and y/h by capture_rect.height/height, then add capture_rect.x/y to get region coordinates.",
				}),
			}),
			{ description: "Per-line text, confidence and position when ocr=true." },
		),
	),
	ocr_ms: Type.Optional(Type.Number()),
	device: Type.Optional(Type.String({ description: "cuda or cpu, when ocr=true." })),
	ocr_error: Type.Optional(Type.String()),
	windows: Type.Optional(Type.Array(WindowInfo)),
	count: Type.Optional(Type.Number()),
	code: Type.Optional(Type.String()),
	error: Type.Optional(Type.String()),
});

type ScreenshotArgs = {
	target?: Target;
	window?: string | number;
	region?: string | number[];
	monitor?: "all" | number;
	out_dir?: string;
	name?: string;
	ocr?: boolean;
};

export default async function screenshot(pi: ExtensionAPI): Promise<void> {
	pi.registerTool<typeof ScreenshotParams, ScreenshotDetails>({
		name: "screenshot",
		label: "Screenshot",
		exposure: "codemode",
		description:
			"Capture the screen, a window or a rectangle to a PNG file. Without image input on the current model the PNG is OCR text instead.",
		parameters: ScreenshotParams,
		outputSchema: ScreenshotOutput,

		async execute(
			_toolCallId: string,
			params: ScreenshotArgs,
			signal: AbortSignal | undefined,
			_onUpdate: AgentToolUpdateCallback<ScreenshotDetails> | undefined,
			ctx: ExtensionToolContext,
		): Promise<AgentToolResult<ScreenshotDetails>> {
			// Models declare image input or they do not; `read` silently substitutes a
			// placeholder for a model without it (core/tools/read.ts sets
			// imageUnsupportedByModel). So a capture handed to a text-only model is a
			// wasted round trip unless OCR supplies the content instead. Undefined model
			// (unusual contexts) is treated as capable, to avoid forcing slow OCR blindly.
			const vision = ctx.model?.input.includes("image") ?? true;
			const target = (params?.target ?? "screen") as Target;
			if (!TARGETS.includes(target)) {
				return fail("bad_param", `target "${String(target)}" invalid; use ${TARGETS.join(" | ")}`);
			}
			const hasWindow = typeof params.window === "number" || Boolean(params.window?.trim());
			if (target === "window" && !hasWindow) {
				return fail("bad_param", "target=window needs window (title substring or handle)", "Run { target: 'list' } first if the title is unknown.");
			}
			if (target === "region") {
				const parts = String(params.region ?? "")
					.split(/[,\s]+/)
					.filter(Boolean);
				if (parts.length !== 4 || parts.some((p) => Number.isNaN(Number(p)))) {
					return fail("bad_param", 'region must be "x,y,w,h"', "Capture the full screen first, then compute the rectangle from that image.");
				}
			}

			let outPng = "";
			let shotOutDir = "";
			if (target !== "list") {
				try {
					shotOutDir = shotDir(params.out_dir, ctx.cwd);
					mkdirSync(shotOutDir, { recursive: true });
					outPng = join(shotOutDir, `${safeName(params.name) ?? stamp()}.png`);
				} catch (error) {
					const requested =
						typeof params.out_dir === "string" && params.out_dir.trim() ? params.out_dir.trim() : "(default)";
					const detail = error instanceof Error ? error.message : String(error);
					if (error instanceof ShotDirError && error.standalone) return fail("bad_param", error.message);
					const hint = error instanceof ShotDirError ? error.hint : "choose a writable path or omit out_dir";
					return fail("bad_param", `out_dir "${requested}" unusable: ${detail}${hint ? `; ${hint}` : ""}`);
				}
			}

			const reply = await runEngine(
				pi,
				{ ...params, target, out: outPng },
				signal,
				target === "list" ? 45_000 : 30_000,
			);
			if (reply.ok === false) {
				const message = String(reply.error ?? "capture failed");
				// trace is the stderr tail (engine crashed or timed out). It has to land in
				// details: it is the only thing that explains why nothing was captured.
				const details: Partial<ScreenshotDetails> = { target };
				if (reply.trace) details.trace = reply.trace;
				return fail("capture_failed", message, undefined, details);
			}

			if (target === "list") {
				const windows = reply.windows ?? [];
				const minimized = windows.filter((w) => w.minimized).length;
				const lines = windows.map(
					(w) =>
						`- ${w.title}  [${w.process}] handle=${w.handle} ${w.width}x${w.height}${w.minimized ? " [minimized]" : ""}`,
				);
				return {
					content: [{ type: "text" as const, text: wiresText(windows.length, minimized, lines) }],
					structuredContent: { ok: true, target, count: windows.length, windows },
					details: { target },
				};
			}

			// Retention: shots in the default directory are disposable; trim the oldest
			// after each save. Awaited, not fire-and-forget, so the caller never sees a
			// directory that disagrees with the result text.
			if (!params.out_dir) await pruneCache(shotOutDir);

			const width = Number(reply.width ?? 0);
			const height = Number(reply.height ?? 0);
			const kB = Math.round(Number(reply.bytes ?? 0) / 1024);
			const how =
				reply.mode === "printwindow" ? "PrintWindow, captures occluded windows" : "screen grab, occluders included";
			// The model cannot see that an image was downscaled, and the 2000px channel
			// turns 14px text into 11px (measured: s read as c). Saying it here, at the
			// moment it matters, works better than saying it in the description.
			const scaleNote = reply.scaled
				? `\nDownscaled to ${Math.max(width, height)}px on the long edge: for verbatim text use target=region on the area, or add ocr: true.`
				: "";
			// A black bitmap means the content never reached GDI. Without this note the
			// model can only guess whether the capture failed.
			const blankNote =
				reply.blank === true
					? "\nThis image is entirely black: the content does not paint through GDI (common with Windows Terminal and Electron). Capture that rectangle with target=region, or switch the window to software rendering."
					: "";

			// OCR is an enhancement for a sighted model and the only channel for a blind
			// one. It never fails a capture: its errors land in ocr_error.
			const wantOcr = params.ocr ?? !vision;
			const ocr = wantOcr ? await runOcr(pi, String(reply.path ?? outPng), signal) : undefined;
			const cropWarning = target === "region" && ocr?.ok ? edgeCropWarning(ocr.lines ?? [], width, height) : undefined;
			const cropNote = cropWarning ? `\nNote: ${cropWarning}` : "";
			const ocrNote = ocr
				? ocr.ok
					? `\nOCR ${ocr.lines?.length ?? 0} lines (${Math.round(Number(ocr.elapse_ms ?? 0) / 1000)}s, ${ocr.device ?? "cpu"}):\n${ocr.text ?? ""}`
					: `\nOCR did not run: ${ocr.error ?? "unknown reason"}`
				: "";
			// The open instruction differs by capability. Telling a text-only model to
			// `read` the PNG sends it at a placeholder; it must be told the pixels are
			// unavailable, not invited to look.
			let open: string;
			if (vision) {
				open = `Saved ${reply.path}  ${width}x${height}  ${kB}KB  (${how})\nView it with read: { path: "${reply.path}" }`;
			} else if (ocr?.ok) {
				open = `Saved ${reply.path}  ${width}x${height}  ${kB}KB  (${how})\nThis model has no image input, so the PNG is only useful to a human. The text below is OCR, which is all you can get from it.`;
			} else {
				open = `Saved ${reply.path}  ${width}x${height}  ${kB}KB  (${how})\nThis model has no image input and OCR did not run, so nothing was read from the capture. Do not call read on it; give the user the path and say OCR is unavailable.`;
			}

			const structured: Record<string, Json> = {
				ok: true,
				target,
				path: String(reply.path ?? outPng),
				width,
				height,
				bytes: Number(reply.bytes ?? 0),
				scaled: Boolean(reply.scaled),
				mode: String(reply.mode ?? ""),
				title: String(reply.title ?? ""),
				vision,
				ocr_used: Boolean(ocr?.ok),
			};
			if (reply.capture_rect) structured.capture_rect = reply.capture_rect;
			if (reply.desktop_origin) structured.desktop_origin = reply.desktop_origin;
			if (reply.blank === true) structured.blank = true;
			if (cropWarning) structured.crop_warning = cropWarning;
			if (ocr?.ok) {
				structured.text = ocr.text ?? "";
				structured.lines = ocr.lines ?? [];
				structured.ocr_ms = Number(ocr.elapse_ms ?? 0);
				structured.device = String(ocr.device ?? "cpu");
			}
			if (ocr && !ocr.ok) structured.ocr_error = String(ocr.error ?? "OCR failed");

			return {
				content: [
					{
						type: "text" as const,
						text: `${open}${scaleNote}${blankNote}${cropNote}${ocrNote}`,
					},
				],
				structuredContent: structured,
				details: { target, path: String(reply.path ?? outPng) },
			};
		},
	});
}

function wiresText(count: number, minimized: number, lines: string[]): string {
	if (count === 0) return "No capturable windows (this is what you get when every main window is minimized).";
	const shown = lines.slice(0, 80);
	const more = count > shown.length ? `\n…and ${count - shown.length} more` : "";
	const header =
		minimized > 0
			? `${count} windows (${minimized} minimized and therefore uncapturable):`
			: `${count} capturable windows:`;
	return `${header}\n${shown.join("\n")}${more}`;
}

/**
 * An OCR line that touches the region's edge means the crop may have cut it.
 * Only for region + OCR: pixels cannot prove it, but a box hugging the border is
 * the cheapest available signal. Widening the region and recapturing is the fix.
 */
function edgeCropWarning(
	lines: { text: string; score: number; box?: number[] }[],
	width: number,
	height: number,
): string | undefined {
	if (!lines.length || width <= 0 || height <= 0) return undefined;
	const margin = 2;
	let right = false;
	let bottom = false;
	for (const line of lines) {
		const box = line.box;
		if (!box || box.length < 4) continue;
		const [x, y, w, h] = box;
		if (x + w >= width - margin) right = true;
		if (y + h >= height - margin) bottom = true;
	}
	if (!right && !bottom) return undefined;
	const edges = [right ? "right" : "", bottom ? "bottom" : ""].filter(Boolean).join(" and ");
	return `an OCR line touches the ${edges} edge, so the text may be clipped; widen the region and capture again.`;
}
