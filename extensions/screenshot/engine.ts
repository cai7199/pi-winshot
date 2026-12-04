import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The engine lives next to this file. */
const ENGINE = fileURLToPath(new URL("./capture.ps1", import.meta.url));

export type ScreenshotDetails = { target: string; path?: string; code?: string; trace?: string };

/** Metadata handed back by capture.ps1 (names follow its Write-Result payload). */
type EngineReply = {
	ok?: boolean;
	target?: string;
	path?: string;
	width?: number;
	height?: number;
	bytes?: number;
	scaled?: boolean;
	capture_rect?: { x: number; y: number; width: number; height: number };
	desktop_origin?: { x: number; y: number };
	mode?: string;
	/** true = the bitmap came back entirely black; the content never reaches GDI. */
	blank?: boolean;
	title?: string;
	windows?: { title: string; process: string; handle: number; width: number; height: number; minimized?: boolean }[];
	count?: number;
	error?: string;
	trace?: string;
};

/**
 * Uniform failure result.
 *
 * `details` always carries `{ target, code }`; engine failures add `trace` (the
 * tail of stderr), because a hint that says "see the trace" must actually have
 * one to point at.
 */
export function fail(
	code: string,
	error: string,
	hint?: string,
	details?: Partial<ScreenshotDetails>,
): AgentToolResult<ScreenshotDetails> {
	const merged: ScreenshotDetails = { target: "", code, ...details };
	return {
		content: [{ type: "text" as const, text: hint ? `${code}: ${error}\n${hint}` : `${code}: ${error}` }],
		structuredContent: { ok: false, target: merged.target ?? "", code, error },
		isError: true,
		details: merged,
	};
}

/**
 * Run capture.ps1.
 *
 * Arguments go on the command line (UTF-16, so non-ASCII window titles survive);
 * the result comes back through a file, never stdout — PowerShell's stdout
 * encoding follows the console code page, which mangles JSON and turns Chinese
 * titles into '?'.
 *
 * Host selection degrades instead of failing: PowerShell 7 first (UTF-8 clean,
 * consistent behaviour), then Windows PowerShell 5.1. The 5.1 leg is why
 * capture.ps1 is pure ASCII: 5.1 reads a BOM-less .ps1 as ANSI, and a single
 * non-ASCII byte there eats a quote and produces a bogus "Unexpected token".
 * Retrying is safe because success is detected by the result file: a script
 * that ran and failed still writes one, so only a host that could not run the
 * script at all falls through to the next candidate.
 */
export async function runEngine(
	pi: ExtensionAPI,
	params: Record<string, unknown>,
	signal: AbortSignal | undefined,
	timeout: number,
): Promise<EngineReply> {
	const dir = mkdtempSync(join(tmpdir(), "pi-winshot-"));
	const resultFile = join(dir, "result.json");
	const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ENGINE];
	const tried: string[] = [];
	let lastError = "no PowerShell host available";
	let lastTrace: string | undefined;

	try {
		const push = (flag: string, value: unknown) => {
			if (value === undefined || value === null || value === "") return;
			args.push(flag, String(value));
		};
		push("-Target", params.target ?? "screen");
		if (typeof params.window === "number") push("-Handle", params.window);
		else push("-Window", params.window);
		push("-Region", Array.isArray(params.region) ? params.region.join(",") : params.region);
		push("-Monitor", String(params.monitor ?? "all"));
		push("-Out", params.out);
		args.push("-Result", resultFile);

		const deadline = Date.now() + timeout;
		for (const host of powershellCandidates()) {
			if (signal?.aborted) break;
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			tried.push(host);
			let result: Awaited<ReturnType<typeof pi.exec>>;
			try {
				result = await pi.exec(host, args, {
					timeout: remaining,
					maxBuffer: 4 * 1024 * 1024,
					...(signal ? { signal } : {}),
				});
			} catch (error) {
				lastError = error instanceof Error ? error.message : String(error);
				continue;
			}

			if (existsSync(resultFile)) {
				try {
					return JSON.parse(readFileSync(resultFile, "utf8")) as EngineReply;
				} catch {
					/* Truncated/garbled JSON: treat as this host having failed, try the next. */
				}
			}
			const tail = result.stderr.trim().split(/\r?\n/).slice(-12).join("\n");
			lastTrace = tail || undefined;
			lastError = result.killed
				? `capture did not finish within ${Math.round(remaining / 1000)}s`
				: `PowerShell exited with code=${result.code}`;
			// A timeout is not a host problem: another host would burn the same budget again.
			if (result.killed) break;
		}

		const where = tried.length ? ` (tried ${tried.join(", ")})` : "";
		return { ok: false, error: `${lastError}${where}`, ...(lastTrace ? { trace: lastTrace } : {}) };
	} finally {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Temp dir already gone or locked: nothing to recover, the shot itself succeeded.
		}
	}
}

/** Candidate hosts, best first. A path that exists is preferred over a bare name resolved by PATH. */
function powershellCandidates(): string[] {
	const out: string[] = [];
	for (const exe of ["pwsh.exe", "pwsh"]) {
		const found = findOnPath(exe);
		if (found) {
			out.push(found);
			break;
		}
	}
	const root = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
	const legacy = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	if (existsSync(legacy)) out.push(legacy);
	if (out.length === 0) out.push("powershell.exe");
	return out;
}

/** Scan PATH by hand: holding the concrete path is what lets a failure say which binary it tried. */
export function findOnPath(exe: string): string | undefined {
	for (const entry of (process.env.PATH ?? "").split(";")) {
		const dir = entry.trim();
		if (!dir) continue;
		const full = join(dir, exe);
		if (existsSync(full)) return full;
	}
	return undefined;
}
