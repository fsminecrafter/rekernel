# Rust

`rust/` is a trial of Rust for what is Zig now. Nothing in it ships: the
kernel links the Zig kwemu, and the SDK embeds the modules built from
`js/core/simd.zig` and `camera-simd.zig`.

| Crate | Port of |
| --- | --- |
| `kwfp` | `src/cpu/fpu.zig` (`fpu.rs`) and `src/a64/fparith.zig` (`fparith.rs`), no_std |
| `kwfp-ffi` | the C interface of `kwfp` for the fuzz and the timings, a static library |
| `kwsimd`, `kwcam` | `js/core/simd.zig`, `js/core/camera-simd.zig`, same exports |

`rust/fuzz.sh` (rustup, Zig, the patched wasm-ld and node) builds all of it
and compares with Zig: `kwfp-ffi` for wasm64, plain and with atomics,
linked with `src/fpfuzz_rust.zig` (`zig build rust-fuzz`), must give the same
bits and flags for random operations (`--rounds N`, `--seed N`), and the
SIMD modules the same memory. `--bench` prints timings of both.

- wasm64 is a tier 3 target: a pinned nightly (`rust-toolchain.toml`) and
  `-Zbuild-std=core`. `+atomics` is an unstable target feature
  (`-Zunstable-target-features`).
- rustc's LLVM (23) is newer than the kernel's wasm-ld (22), which links its
  objects, for memories with and without sharing. The kernel itself has not
  been linked with Rust.
- Traps found by timing against Zig: LLVM 23 turns the shifts that reorder
  five flag bits into a general `bitreverse` (some 25 instructions on wasm;
  a table avoids it); `if s { x.wrapping_neg() } else { x }` can become a
  branch on the data's sign; fast paths need `#[inline(always)]` where Zig
  inlined them by itself.
- Timings (2026-12-29, Node 24, 4-core 2.3 GHz Xeon, medians of 101
  alternating runs, Rust over Zig): round to nearest: add 0.88-1.05, mul
  0.83-0.88, div 0.84, fused multiply-add 0.94-0.97, square root 0.72-0.79,
  f64 to f32 0.80, to integer 1.07; directed rounding
  0.62-1.07. The SIMD exports: 0.51-1.04. Part of it is LLVM 23 against Zig 0.16's older LLVM, not the language.
