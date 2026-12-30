// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 The rekernel authors
// Runs a module of rust/fuzz.sh: the differential fuzz, or with --bench the
// timing loops of both languages, alternating.
//
//   node rust/test/fpfuzz.mjs FILE.wasm [--rounds N] [--seed N] [--bench [--runs N] [--only add64,...]]
import { readFileSync } from "node:fs";
const [file, ...args] = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i < 0 ? def : Number(args[i + 1]); };
const module = await WebAssembly.compile(readFileSync(file));
const env = {};
for (const i of WebAssembly.Module.imports(module)) {
	if (i.kind !== "memory") throw new Error(`${file}: imports ${i.module}.${i.name}`);
	env.memory = new WebAssembly.Memory({ initial: 32n, maximum: 32n, shared: true, address: "i64" });
}
const { exports: x } = await WebAssembly.instantiate(module, { env });
x.__wasm_init_memory?.();
const mem = (x.memory ?? env.memory).buffer;

if (args.includes("--bench")) {
	const len = new DataView(mem).getUint32(Number(x.vec_len.value), true), n = 200_000n;
	const runs = opt("--runs", 41), only = args.includes("--only") ? args[args.indexOf("--only") + 1].split(",") : null;
	const median = (a) => a.sort((p, q) => p - q)[a.length >> 1];
	console.log(`${file.split("/").pop()}: ns an operation, medians of ${runs} alternating runs\nloop       mode   zig   rust  rust/zig`);
	for (const name of ["add64", "mul64", "div64", "fma64", "add32", "mul32", "fma32", "add16", "sqrt64", "cvt", "cmp64", "tofix"]) {
		if (only && !only.includes(name)) continue;
		x.fill(name.endsWith("32") ? 32 : name.endsWith("16") ? 16 : 64);
		// RN takes the host-float paths, RP the integer ones.
		for (const [mode, fpcr] of [["RN", 0], ["RP", 1 << 22]]) {
			const t = { zig: [], rs: [] };
			let sum;
			for (let i = 0; i < runs + 3; i++) for (const l of i & 1 ? ["zig", "rs"] : ["rs", "zig"]) {
				const t0 = process.hrtime.bigint();
				const r = x[`${l}_bench_${name}`](x.vec.value, BigInt(len), n, fpcr);
				if (i >= 3) t[l].push(Number(process.hrtime.bigint() - t0) / Number(n));
				if ((sum ??= r) !== r) throw new Error(`${name} ${mode}: the sums differ`);
			}
			const z = median(t.zig), r = median(t.rs);
			console.log(`${name.padEnd(10)} ${mode} ${z.toFixed(2).padStart(7)} ${r.toFixed(2).padStart(6)} ${(r / z).toFixed(3).padStart(8)}`);
		}
	}
} else {
	const rounds = opt("--rounds", 20_000_000), seed = opt("--seed", 1), step = 1_000_000;
	for (let i = 0; i * step < rounds; i++) {
		if (!x.fuzz(BigInt(seed + i), BigInt(Math.min(step, rounds - i * step)))) continue;
		const b = [...new BigUint64Array(mem, Number(x.bad.value), 8)];
		const hex = (v) => "0x" + v.toString(16);
		console.error(`seed ${seed + i}: op ${b[0]} on ${b[1]} bits, a ${hex(b[2])} b ${hex(b[3])} c ${hex(b[4])} fpcr ${hex(b[5] & 0xffffffffn)}: ` +
			`zig ${hex(b[6])} flags ${hex((b[5] >> 32n) & 0xffffn)}, rust ${hex(b[7])} flags ${hex(b[5] >> 48n)}`);
		process.exit(1);
	}
	console.log(`${file.split("/").pop()}: ${rounds} operations from seed ${seed}, the same bits and flags`);
}
