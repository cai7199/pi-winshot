/**
 * Smoke test without the pi host: stub `pi.exec` with a real child process and
 * drive the registered tool directly. Proves the engine path, the result shape,
 * and the vision/OCR branch. Run with:
 *
 *   node --experimental-strip-types test/smoke.ts
 */
import { spawn } from "node:child_process";

import screenshot from "../extensions/screenshot/index.ts";

type ExecResult = { stdout: string; stderr: string; code: number; killed: boolean };

function execCommand(command: string, args: string[], timeoutMs: number): Promise<ExecResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { windowsHide: true });
		let stdout = "";
		let stderr = "";
		let killed = false;
		const timer = setTimeout(() => {
			killed = true;
			child.kill();
		}, timeoutMs);
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		child.stderr.on("data", (chunk) => (stderr += String(chunk)));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ stdout, stderr, code: code ?? -1, killed });
		});
	});
}

type Registered = {
	name: string;
	description: string;
	exposure?: string;
	execute: (id: string, params: any, signal: undefined, onUpdate: undefined, ctx: any) => Promise<any>;
};

let registered: Registered | undefined;
const pi = {
	exec: (command: string, args: string[], options?: { timeout?: number }) =>
		execCommand(command, args, options?.timeout ?? 30_000),
	registerTool: (definition: Registered) => {
		registered = definition;
	},
};

await screenshot(pi as any);
if (!registered) throw new Error("the extension registered no tool");

const shot = registered;
console.log(`tool=${shot.name} exposure=${shot.exposure}`);
console.log(`description=${shot.description}`);

const call = (params: Record<string, unknown>, input: string[]) =>
	shot.execute("call", params, undefined, undefined, { cwd: process.cwd(), model: { id: "stub", input } });

const list = await call({ target: "list" }, ["text"]);
console.log(`\n[list] ok=${list.structuredContent.ok} count=${list.structuredContent.count}`);
if (!list.structuredContent.count) throw new Error("list found no windows");
console.log(list.content[0].text.split("\n").slice(0, 4).join("\n"));

const blind = await call({ target: "region", region: "0,0,600,300" }, ["text"]);
const blindOut = blind.structuredContent;
console.log(
	`\n[blind] vision=${blindOut.vision} ocr_used=${blindOut.ocr_used} lines=${blindOut.lines?.length ?? 0}` +
		` ocr_error=${blindOut.ocr_error ? "yes" : "no"}`,
);
console.log(blind.content[0].text.split("\n").slice(0, 3).join("\n"));
if (blindOut.vision !== false) throw new Error("a text-only model was reported as able to see images");
if (!blind.content[0].text.includes("no image input")) throw new Error("the blind branch did not announce itself");
if (!blindOut.ocr_used && !blindOut.ocr_error) throw new Error("neither OCR text nor an OCR error came back");

const sighted = await call({ target: "region", region: "0,0,600,300" }, ["text", "image"]);
const sightedOut = sighted.structuredContent;
console.log(`\n[sighted] vision=${sightedOut.vision} ocr_used=${sightedOut.ocr_used} mode=${sightedOut.mode}`);
console.log(sighted.content[0].text.split("\n").slice(0, 2).join("\n"));
if (sightedOut.vision !== true) throw new Error("a vision model was reported as blind");
if (sightedOut.ocr_used) throw new Error("OCR ran for a sighted model without ocr: true");
if (!sighted.content[0].text.includes("View it with read")) throw new Error("the sighted branch lost its read hint");

const bad = await call({ target: "region", region: "nope" }, ["text"]);
console.log(`\n[bad region] isError=${bad.isError} text=${bad.content[0].text.split("\n")[0]}`);
if (!bad.isError) throw new Error("a malformed region was accepted");

console.log("\nOK");
