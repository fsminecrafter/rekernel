#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 The rekernel authors
#
# The Rust ports against their Zig originals. Builds rust/kwfp-ffi as a
# wasm64 static library, plain and with atomics, links each with `zig build
# rust-fuzz`'s object by the kernel's wasm-ld, and runs rust/test/fpfuzz.mjs
# on them (--bench: the timings); builds the two SIMD modules and runs
# rust/test/simd.mjs.
#
#   rust/fuzz.sh [--rounds N] [--seed N] [--bench]
#
# Needs rustup (rust-toolchain.toml names the nightly), Zig 0.16, node and
# the patched wasm-ld (kernel/build.sh toolchain; WASM_LD for another).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(dirname "$here")"
ld="${WASM_LD:-$root/vendor/toolchain/bin/wasm-ld}"
zig="${ZIG:-$root/vendor/toolchain/zig/zig}"
out="${KW_RUST_OUT:-$root/vendor/build/rust}"
mkdir -p "$out"
export CARGO_TARGET_DIR="$out/target"
cd "$here"

common="-Ctarget-feature=+bulk-memory,+sign-ext,+nontrapping-fptoint,+mutable-globals,-reference-types,-multivalue"
for v in plain atomics; do
	flags="$common -Ctarget-cpu=mvp" zopt=() link=(--initial-memory=2097152)
	if [ "$v" = atomics ]; then
		flags+=" -Ctarget-feature=+atomics -Zunstable-target-features" zopt=(-Dkwemu-atomics)
		link+=(--shared-memory --max-memory=2097152 --import-memory)
	fi
	RUSTFLAGS="$flags" CARGO_TARGET_DIR="$out/target-$v" cargo build -q --release -p kwfp-ffi \
		--target wasm64-unknown-unknown -Zbuild-std=core
	(cd "$root" && "$zig" build rust-fuzz "${zopt[@]}" --prefix "$out/zig-$v")
	"$ld" -mwasm64 --no-entry --export-all "${link[@]}" -o "$out/fpfuzz-$v.wasm" \
		"$out/zig-$v/lib/fpfuzz.o" "$out/target-$v/wasm64-unknown-unknown/release/libkwfp_ffi.a"
done

link="-Clink-arg=--global-base=16 -Clink-arg=-zstack-size=0 -Clink-arg=--initial-memory=131072 -Clink-arg=--max-memory=131072"
simd="-Ctarget-cpu=mvp -Ctarget-feature=+simd128"
RUSTFLAGS="$simd $link" cargo build -q --release -p kwsimd --target wasm32-unknown-unknown -Zbuild-std=core
RUSTFLAGS="$simd $link -Clink-arg=--import-memory" cargo build -q --release -p kwcam --target wasm32-unknown-unknown -Zbuild-std=core

node "$here/test/simd.mjs" "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release" "$@"
node "$here/test/fpfuzz.mjs" "$out/fpfuzz-plain.wasm" "$@"
node "$here/test/fpfuzz.mjs" "$out/fpfuzz-atomics.wasm" "$@"
