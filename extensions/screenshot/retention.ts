import { readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import { DEFAULT_DIR } from "./paths.ts";

/**
 * Cache retention, applied to the default directory only.
 *
 * Screenshots are made to be looked at once; the directory would otherwise grow
 * without bound. Caps: 200 files and 128 MiB, roughly a few days of 2000px
 * captures. Over the cap, the oldest files by mtime go first. Runs after every
 * successful save and swallows its own errors — housekeeping must never fail a
 * capture.
 */
export const RETENTION_MAX_FILES = 200;
export const RETENTION_MAX_BYTES = 128 * 1024 * 1024; // 128 MiB

/**
 * Trim the default cache dir to its caps. An explicit out_dir is left alone:
 * naming a directory is how a caller says "keep these".
 */
export async function pruneCache(dir: string): Promise<void> {
	if (!dir || resolve(dir) !== resolve(DEFAULT_DIR)) return;
	try {
		const names = (await readdir(dir)).filter((name) => name.toLowerCase().endsWith(".png"));
		const entries = await Promise.all(
			names.map(async (name) => {
				try {
					const info = await stat(join(dir, name));
					return { name, size: info.size, mtimeMs: info.mtimeMs };
				} catch {
					// Vanished or locked: treat as absent, it must not block the sweep.
					return null;
				}
			}),
		);
		const files = entries.filter((entry) => entry !== null).sort((a, b) => a.mtimeMs - b.mtimeMs);
		let remaining = files.length;
		let total = files.reduce((sum, f) => sum + f.size, 0);
		for (const file of files) {
			if (remaining <= RETENTION_MAX_FILES && total <= RETENTION_MAX_BYTES) break;
			try {
				await rm(join(dir, file.name));
				remaining -= 1;
				total -= file.size;
			} catch {
				// One undeletable file is skipped; the rest of the sweep continues.
			}
		}
	} catch {
		// Directory unreadable or unwritable: retention is cache hygiene, not the job.
	}
}
