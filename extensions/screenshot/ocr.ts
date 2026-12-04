import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { findOnPath } from "./engine.ts";

/** OCR helper, optional. Missing rapidocr is reported as `ocr_error`, never as a capture failure. */
const OCR_SCRIPT = fileURLToPath(new URL("./ocr.py", import.meta.url));

/**
 * A model without image input runs OCR on every capture, so a missing rapidocr
 * would spawn Python once per call to learn the same thing. A negative read is
 * remembered briefly: long enough to stop the repeat, short enough that
 * installing the package mid-session works without a restart.
 */
const NEGATIVE_TTL_MS = 60_000;
let negative: { at: number; result: OcrResult } | undefined;

function rememberedNegative(): OcrResult | undefined {
	if (!negative) return undefined;
	if (Date.now() - negative.at < NEGATIVE_TTL_MS) return negative.result;
	negative = undefined;
	return undefined;
}

export type OcrLine = { text: string; score: number; box?: number[] };
export type OcrResult = {
	ok: boolean;
	text?: string;
	lines?: OcrLine[];
	elapse_ms?: number;
	device?: string;
	error?: string;
};

/**
 * Locate a Python interpreter that can import rapidocr.
 *
 * Order: PI_WINSHOT_PYTHON, then whichever of python / python3 / py -3 is on
 * PATH. Two Windows traps this avoids:
 *
 *  - `WindowsApps\python.exe` is an App Execution Alias that opens the Microsoft
 *    Store when the real Python is absent. It "exists", so a naive PATH probe
 *    picks it, and every OCR call fails with an unrelated message. Skipped.
 *  - `python` sometimes resolves to Python 2 or a broken shim. Candidates are
 *    tried in order at call time, so a bad one falls through to the next.
 *
 * Nothing here is required for capture: if no interpreter runs, OCR reports an
 * error and the PNG is still saved.
 */
function pythonCandidates(): [string, string[]][] {
	const out: [string, string[]][] = [];
	const fromEnv = process.env.PI_WINSHOT_PYTHON?.trim() || process.env.PI_SCREENSHOT_PYTHON?.trim();
	if (fromEnv) out.push([fromEnv, []]);
	for (const exe of ["python.exe", "python", "python3.exe", "python3"]) {
		const found = findOnPath(exe);
		if (!found) continue;
		if (isStoreStub(found)) continue;
		out.push([found, []]);
	}
	// The launcher can pick a specific modern version, which a bare `python` may not be.
	for (const exe of ["py.exe", "py"]) {
		const found = findOnPath(exe);
		if (found) out.push([found, ["-3"]]);
	}
	return out;
}

/** App Execution Aliases live outside a real installation and only open the Store. */
function isStoreStub(path: string): boolean {
	return /[\\/]WindowsApps[\\/]/i.test(path);
}

/**
 * Run ocr.py. Results travel through a file for the same reason as capture:
 * the console code page would corrupt them.
 *
 * Failures are values, not exceptions — the caller folds them into `ocr_error`.
 */
export async function runOcr(pi: ExtensionAPI, png: string, signal: AbortSignal | undefined): Promise<OcrResult> {
	const remembered = rememberedNegative();
	if (remembered) return remembered;
	const candidates = pythonCandidates();
	if (candidates.length === 0) {
		const result = {
			ok: false,
			error:
				"no Python found on PATH. Install Python 3.10+ and `pip install rapidocr onnxruntime`, or set PI_WINSHOT_PYTHON to the interpreter that has rapidocr.",
		};
		negative = { at: Date.now(), result };
		return result;
	}

	const dir = mkdtempSync(join(tmpdir(), "pi-winshot-ocr-"));
	const outFile = join(dir, "ocr.json");
	let lastError = "";
	let tried = "";
	try {
		for (const [cmd, prefix] of candidates) {
			if (signal?.aborted) return { ok: false, error: "cancelled" };
			tried = `${cmd} ${prefix.join(" ")}`.trim();
			let result: Awaited<ReturnType<typeof pi.exec>>;
			try {
				result = await pi.exec(cmd, [...prefix, "-X", "utf8", OCR_SCRIPT, "--png", png, "--out", outFile], {
					timeout: 120_000,
					maxBuffer: 4 * 1024 * 1024,
					...(signal ? { signal } : {}),
				});
			} catch (error) {
				lastError = error instanceof Error ? error.message : String(error);
				continue;
			}
			if (existsSync(outFile)) {
				try {
					const parsed = JSON.parse(readFileSync(outFile, "utf8")) as OcrResult;
					// A *working* interpreter that merely lacks rapidocr will report that here;
					// another candidate might have it, so keep looking while `ok` is false and the
					// failure is a missing dependency rather than a bad image.
					if (parsed.ok || !looksLikeMissingDependency(parsed.error)) return parsed;
					lastError = String(parsed.error ?? "");
					continue;
				} catch {
					/* Unreadable JSON: try the next interpreter. */
				}
			}
			const tail = result.stderr.trim().split(/\r?\n/).slice(-6).join("\n");
			lastError = result.killed ? "OCR did not finish within 120s" : `OCR exited with code=${result.code}`;
			if (tail) lastError += `: ${tail}`;
			if (result.killed) break;
		}
		const failure: OcrResult = {
			ok: false,
			error: `${tried ? `[${tried}] ` : ""}${lastError || "OCR failed"}${
				looksLikeMissingDependency(lastError)
					? ` — install it with: ${candidates[0]?.[0]} ${(candidates[0]?.[1] ?? []).join(" ")} -m pip install rapidocr onnxruntime`
					: ""
			}`,
		};
		// Only a missing package is worth remembering; a timeout or a cancelled run is
		// about this one image and must not poison the next call.
		if (looksLikeMissingDependency(lastError)) negative = { at: Date.now(), result: failure };
		return failure;
	} finally {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Temp dir already gone: nothing to clean up, and OCR is optional anyway.
		}
	}
}

function looksLikeMissingDependency(message: string | undefined): boolean {
	if (!message) return false;
	const text = message.toLowerCase();
	return text.includes("rapidocr") || text.includes("modulenotfound") || text.includes("no module named");
}
