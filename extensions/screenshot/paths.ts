/**
 * Where screenshots land.
 *
 * The extension must work on a machine it has never seen: no build step, no
 * config file, no `.env`. Every value here therefore has a working default and
 * an environment override, in that order of precedence:
 *
 *   output directory  PI_WINSHOT_DIR        > ~/.cache/pi-winshot
 *   sandbox roots     SUBAGENT_* (automatic) > PI_WINSHOT_WRITE_ROOTS > (none; unrestricted)
 *
 * The sandbox guard has two sources. The `pi-subagent` package exports its
 * writable roots as SUBAGENT_TASK_DIR / SUBAGENT_WORKTREE with
 * SUBAGENT_SHELL=readonly, so a read-only subagent is confined without any
 * extra configuration; every other harness opts in with PI_WINSHOT_READONLY=1
 * and PI_WINSHOT_WRITE_ROOTS. With neither present the whole layer is a no-op
 * and an ordinary session keeps the plain out_dir semantics.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

/** Default cache directory: a fixed path, because a temp dir gets swept by the OS. */
export const DEFAULT_DIR = (() => {
	const override = process.env.PI_WINSHOT_DIR?.trim();
	if (override) return resolve(expandTilde(override));
	return join(homedir(), ".cache", "pi-winshot");
})();

export class ShotDirError extends Error {
	constructor(
		message: string,
		readonly hint: string,
		readonly standalone = false,
	) {
		super(message);
		this.name = "ShotDirError";
	}
}

/**
 * Comparison key: absolute, symlinks resolved, trailing separators dropped,
 * lower-cased on Windows. Realpath matters for the sandbox check: a junction
 * pointing outside the allowed root must be judged by where it points, not by
 * how it was spelled.
 */
function pathKey(input: string): string {
	const absolute = resolve(input);
	let value: string;
	try {
		value = realpathSync.native(absolute);
	} catch {
		// The tail may not exist yet (we are about to create the directory).
		// Anchor on the deepest existing ancestor so a pre-built junction cannot
		// slip past inside() via a path that realpath cannot resolve.
		value = resolveMissingTail(absolute);
	}
	const root = parse(value).root;
	const trimmed = value.length > root.length ? value.replace(/[\\/]+$/, "") : value;
	return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function resolveMissingTail(absolute: string): string {
	const root = parse(absolute).root;
	const missing: string[] = [];
	let cursor = absolute;
	while (cursor.length > root.length && !existsSync(cursor)) {
		missing.unshift(basename(cursor));
		cursor = dirname(cursor);
	}
	let anchored = cursor;
	try {
		anchored = realpathSync.native(cursor);
	} catch {
		/* Permission denied on the ancestor: keep the surface path, no worse than before. */
	}
	return missing.length > 0 ? join(anchored, ...missing) : anchored;
}

/** child is ancestor itself, or lies inside it. */
export function inside(child: string, ancestor: string): boolean {
	const a = pathKey(ancestor);
	const c = pathKey(child);
	return c === a || c.startsWith(a.endsWith(sep) ? a : a + sep);
}

/** Expand a leading ~ only; quoting and spacing are left untouched. */
export function expandTilde(input: string): string {
	const value = input;
	if (value === "~") return homedir();
	if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
	return value;
}

function resolveDir(dir: string, cwd: string): string {
	const trimmed = dir.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(homedir(), trimmed.slice(2));
	return isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
}

/**
 * Roots a confined agent may write to; `null` means unrestricted.
 *
 * Why the tool enforces this itself: the sandbox hook in the `subagent`
 * extension only matches the `powershell`/`bash` tool names, and this tool
 * spawns pwsh through `pi.exec` — outside the hook. The Node permission model
 * does not reach a spawned non-Node child either. So this is the last place
 * that can refuse the write.
 *
 * Deliberately not a security boundary against a hostile model — anything that
 * can spawn a process can write anywhere. It stops accidents, not attacks.
 */
function confinedRoots(): string[] | null {
	if (process.env.SUBAGENT_SHELL === "readonly") {
		return [process.env.SUBAGENT_TASK_DIR, process.env.SUBAGENT_WORKTREE]
			.map((value) => String(value ?? "").trim())
			.filter(Boolean)
			.map((value) => resolve(expandTilde(value)));
	}
	if (process.env.PI_WINSHOT_READONLY !== "1") return null;
	const listed = (process.env.PI_WINSHOT_WRITE_ROOTS ?? "")
		.split(process.platform === "win32" ? ";" : ":")
		.map((value) => value.trim())
		.filter(Boolean)
		.map((value) => resolve(expandTilde(value)));
	return listed;
}

/**
 * Pick the directory for one capture.
 *
 * Unconfined: honour out_dir, else the default cache dir.
 * Confined: out_dir must resolve inside an allowed root; otherwise default to
 * `<first root>/screenshots`, because the global cache dir is outside the root
 * and using it would fail on every single call.
 */
export function shotDir(raw: string | undefined, cwd: string): string {
	const roots = confinedRoots();
	if (roots === null) return resolveDir(raw?.trim() ? raw : DEFAULT_DIR, cwd);
	if (roots.length === 0) {
		throw new ShotDirError(
			"confined mode is on but no writable root was provided; refusing to write anywhere",
			"",
			true,
		);
	}
	const fallback = join(roots[0] as string, "screenshots");
	const dir = raw?.trim() ? resolveDir(raw, cwd) : fallback;
	if (!roots.some((root) => inside(dir, root))) {
		throw new ShotDirError(
			`outside the writable roots (${roots.join(" / ")})`,
			`omit out_dir to save to ${fallback}`,
		);
	}
	return dir;
}

/** Keep only characters that are safe to hand to PowerShell as a file name. */
export function safeName(name?: string): string | undefined {
	if (!name) return undefined;
	const cleaned = name
		.trim()
		.replace(/\.png$/i, "")
		.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
		.replace(/^\.+/, "")
		.slice(0, 80);
	return cleaned || undefined;
}

/** Timestamped default name. Milliseconds included: two captures inside one second must not collide. */
export function stamp(): string {
	const d = new Date();
	const pad = (n: number, width = 2) => String(n).padStart(width, "0");
	return `shot-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
}
