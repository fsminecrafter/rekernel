// SPDX-License-Identifier: MIT
// Copyright (C) 2026 The rekernel authors
// kwsimd and kwcam (Rust) against the modules the SDK embeds, built from
// js/core/simd.zig and js/core/camera-simd.zig: the same calls on the same
// memory must leave the same memory and results. --bench: timings of both.
//
//   node rust/test/simd.mjs DIR [--seed N] [--bench]     (DIR: cargo's wasm32 release directory)
import { readFileSync } from "node:fs";
import path from "node:path";
import { simdWasm } from "../../js/core/simd.ts";
import { CAMERA_SIMD_WASM_B64 } from "../../js/core/camera-simd.ts";

const [dir, ...args] = process.argv.slice(2);
const seedAt = args.indexOf("--seed");
let state = BigInt(seedAt < 0 ? 1 : args[seedAt + 1]);
/** xorshift64*, as 32 bits. */
const rnd = () => {
	state ^= state >> 12n; state = (state ^ (state << 25n)) & 0xffffffffffffffffn; state ^= state >> 27n;
	return Number((state * 0x2545f4914f6cdd1dn >> 32n) & 0xffffffffn);
};
const upto = (n) => rnd() % n;
const load = (bytes) => {
	const m = new WebAssembly.Module(bytes);
	const memory = WebAssembly.Module.imports(m).length ? new WebAssembly.Memory({ initial: 2, maximum: 2 }) : undefined;
	const x = new WebAssembly.Instance(m, { env: { memory } }).exports;
	return { x, size: bytes.length, mem: new Uint8Array((memory ?? x.memory).buffer) };
};
const rust = (name) => readFileSync(path.join(dir, name));
const same = (a, b) => Buffer.compare(a, b) === 0;
const random = (u8) => { const w = new Uint32Array(u8.buffer, u8.byteOffset, u8.length >> 2); for (let i = 0; i < w.length; i++) w[i] = rnd(); };

const simd = { zig: load(simdWasm), rust: load(rust("kwsimd.wasm")) };
for (const m of Object.values(simd)) m.scratch = m.mem.subarray(m.x.scratchOffset(), m.x.scratchOffset() + 65536);
const camera = { zig: load(Buffer.from(CAMERA_SIMD_WASM_B64, "base64")), rust: load(rust("kwcam.wasm")) };

const fail = (what) => { console.error(`${what}: Zig and Rust differ`); process.exit(1); };
const input = new Uint8Array(65536);
let calls = 0;
for (let i = 0; i < 400; i++) {
	random(input);
	if (i % 4 === 0) input.fill(0, 0, upto(65536));
	if (i % 16 === 1) input.fill(255);
	for (const m of Object.values(simd)) m.scratch.set(input);
	for (const [f, ...a] of [["isZero", upto(1025) * 64], ["isZero", upto(65537)], ["isZero", 65600], ["sum16", upto(65537)], ["sum16", 65535], ["sum16", upto(64)],
		["rgba", upto(4097) * 16, i & 1 ? 0xff000000 : 0], ["rgba", upto(70000), 0]]) {
		if (simd.zig.x[f](...a) !== simd.rust.x[f](...a) || !same(simd.zig.scratch, simd.rust.scratch)) fail(`${f}(${a})`);
		calls++;
	}
}
const even = (n) => upto(n >> 1) * 2 + 2;
const full = new Uint8Array(131072);
/** A random call of each export; IN at 64, outputs from 65536 (guard bytes between and after are compared too). */
const cases = (w = even(130), rows = even(20)) => {
	const out = 65536 + upto(16), n = w * rows, i = 64 + upto(16), any = 1 + upto(130), many = 1 + upto(20);
	const cam = [1220542, -19529728 + 524288, 2116026, 410982, 852492, 1673527];
	return [["rgba_to_420", i, out, out + n + 32, out + 2 * n + 64, w, rows, upto(2)], ["rgba_to_yuyv", i, out, w, rows],
		["interleave_uv", i, i + 9000, out, upto(5000)], ["deinterleave_uv", i, out, out + 9000, upto(5000)],
		["yuv420_to_yuyv_row", i, i + 9000, i + 18000, out, w * 8, upto(2)], ["rgba_to_nv12_va", i, out, out + 8000, any, many, upto(2)],
		["nv12_to_bgrx", i, i + 9000, out, any, many, ...cam]];
};
for (let i = 0; i < 1500; i++) {
	if (i % 8 === 0) random(full);
	if (i % 64 === 8) for (let k = 0; k < full.length; k++) full[k] = full[k] & 128 ? 255 : 0;
	for (const [f, ...a] of cases()) {
		for (const m of Object.values(camera)) m.mem.set(full);
		camera.zig.x[f](...a); camera.rust.x[f](...a);
		if (!same(camera.zig.mem, camera.rust.mem)) fail(`${f}(${a})`);
		calls++;
	}
}
console.log(`simd and camera-simd: ${calls} calls, the same results; bytes zig/rust: ${simd.zig.size}/${simd.rust.size}, ${camera.zig.size}/${camera.rust.size}`);

if (args.includes("--bench")) {
	const median = (a) => a.sort((p, q) => p - q)[a.length >> 1];
	console.log("export               zig us  rust us  rust/zig (medians of 41 alternating runs)");
	const time = (pair, f, a, n) => {
		const t = { zig: [], rust: [] };
		for (let i = 0; i < 44; i++) for (const l of i & 1 ? ["zig", "rust"] : ["rust", "zig"]) {
			const x = pair[l].x, t0 = process.hrtime.bigint();
			for (let k = 0; k < n; k++) x[f](...a);
			if (i >= 3) t[l].push(Number(process.hrtime.bigint() - t0) / n / 1000);
		}
		const z = median(t.zig), r = median(t.rust);
		console.log(`${f.padEnd(20)} ${z.toFixed(2).padStart(6)} ${r.toFixed(2).padStart(8)} ${(r / z).toFixed(3).padStart(9)}`);
	};
	for (const m of Object.values(simd)) m.scratch.fill(0);
	time(simd, "isZero", [65536], 300); time(simd, "sum16", [65535], 300); time(simd, "sum16", [1500], 5000); time(simd, "rgba", [65536, 0xff000000], 300);
	for (const m of Object.values(camera)) m.mem.set(full);
	const w = 640, i = 64, out = 65536, cam = [1220542, -19005440, 2116026, 410982, 852492, 1673527];
	time(camera, "rgba_to_420", [i, out, out + 20000, out + 30000, w, 16, 0], 100); time(camera, "rgba_to_yuyv", [i, out, w, 16], 100);
	time(camera, "interleave_uv", [i, i + 20000, out, 16000], 300); time(camera, "deinterleave_uv", [i, out, out + 30000, 16000], 300);
	time(camera, "yuv420_to_yuyv_row", [i, i + 20000, i + 40000, out, 16000, 0], 300);
	time(camera, "rgba_to_nv12_va", [i, out, out + 20000, w, 16, 1], 100); time(camera, "nv12_to_bgrx", [i, i + 20000, out, w, 16, ...cam], 100);
}
