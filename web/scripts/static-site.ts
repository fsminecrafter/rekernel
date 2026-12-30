// SPDX-License-Identifier: MIT
// Copyright (C) 2026 The rekernel authors
// A built page as a site of plain files, for a host that runs no server and
// sets no headers (GitHub Pages; .agents/web.md, Running and deploying):
//
//   KW_BASE=/rekernel/ pnpm build:web
//   node web/scripts/static-site.ts <dir>
//
// It copies web/.output/public, and the index.html that the built server renders, without the precompressed copies (.br, .gz,
// .zst: only the Node server picks them) into <dir>, which must be new or
// empty, and adds .nojekyll, so Pages serves every file as it is. It refuses
// a file over 100 MB, which GitHub does not take.
import { cp, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import path from "node:path";

const out = process.argv[2];
if (!out) throw new Error("usage: node web/scripts/static-site.ts <dir>");
const from = path.join(import.meta.dirname, "../.output/public");
const html = await indexHtml();
if (!html.includes("isolate-sw.js")) throw new Error("web/.output/public is no KW_BASE build: KW_BASE=/<repository>/ pnpm build:web first");
await mkdir(out, { recursive: true });
if ((await readdir(out)).length) throw new Error(`${out} is not empty`);

let files = 0, bytes = 0;
await cp(from, out, {
	recursive: true,
	async filter(src) {
		const st = await stat(src);
		if (st.isDirectory()) return true;
		if (/\.(br|gz|zst)$/.test(src)) return false;
		if (st.size > 100e6) throw new Error(`${src}: ${(st.size / 1e6).toFixed(0)} MB, over GitHub's 100 MB`);
		files++;
		bytes += st.size;
		return true;
	},
});
await writeFile(path.join(out, "index.html"), html);
await writeFile(path.join(out, ".nojekyll"), "");
console.log(`${files} files, ${(bytes / 1e6).toFixed(0)} MB in ${out}`);

/** The page's document: Nitro keeps it in the server, so ask that for it. */
async function indexHtml(): Promise<string> {
	const port = await new Promise<number>((resolve, reject) => {
		const s = createServer().once("error", reject).listen(0, "127.0.0.1", () => { const a = s.address() as { port: number }; s.close(() => resolve(a.port)); });
	});
	const server = spawn(process.execPath, [path.join(from, "../server/index.mjs")], { env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" }, stdio: ["ignore", "ignore", "inherit"] });
	try {
		for (let i = 0; i < 100 && server.exitCode === null; i++) {
			const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { accept: "text/html" } }).catch(() => null);
			if (res?.ok) return await res.text();
			await new Promise((r) => setTimeout(r, 100));
		}
		throw new Error("the built server did not answer: pnpm build:web first");
	} finally {
		server.kill();
	}
}
