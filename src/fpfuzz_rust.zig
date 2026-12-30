// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 The rekernel authors
//! The differential fuzz of kwfp (Rust) against src/a64/fparith.zig and
//! src/cpu/fpu.zig: `rust_fp` of the static library rust/kwfp-ffi and the
//! same operation here must give the same bits and flags. Also the timing
//! loops of both. Built by `zig build rust-fuzz` (wasm64) for rust/fuzz.sh.
const std = @import("std");
const fa = @import("a64/fparith.zig");
const fpu = @import("cpu/fpu.zig");

extern fn rust_fp(op: u32, bits: u32, a: u64, b: u64, c: u64, fpcr: u32, fl: *u32) u64;

const nops = 39;

fn conv(comptime T: type, comptime F: type, x: F, r: u64, fpcr: u32, fl: *u32) u64 {
    return fa.convert(T, F, x, @enumFromInt(r), fpcr, fl);
}

fn run(comptime B: type, op: u32, a: u64, b: u64, c: u64, fpcr: u32, fl: *u32) u64 {
    const x: B = @truncate(a);
    const y: B = @truncate(b);
    const z: B = @truncate(c);
    const F = fpu.Fmt(B);
    const rm: u32 = @intCast(c & 7);
    const r5: fa.Rounding = @enumFromInt(c % 5);
    const n: u7 = if (c & 512 != 0) 64 else 32;
    return switch (op) {
        0 => fa.add(B, x, y, fpcr, fl),
        1 => fa.sub(B, x, y, fpcr, fl),
        2 => fa.mul(B, x, y, fpcr, fl),
        3 => fa.div(B, x, y, fpcr, fl),
        4 => fa.mulAdd(B, z, x, y, fpcr, fl),
        5 => fa.sqrt(B, x, fpcr, fl),
        6 => fa.max(B, x, y, fpcr, fl),
        7 => fa.min(B, x, y, fpcr, fl),
        8 => fa.maxNum(B, x, y, fpcr, fl),
        9 => fa.minNum(B, x, y, fpcr, fl),
        10 => fa.compare(B, x, y, c & 1 != 0, fpcr, fl),
        11 => @intFromBool(fa.cmpEq(B, x, y, fpcr, fl)),
        12 => @intFromBool(fa.cmpGe(B, x, y, fpcr, fl)),
        13 => @intFromBool(fa.cmpGt(B, x, y, fpcr, fl)),
        14 => fa.recipStep(B, x, y, fpcr, fl),
        15 => fa.rsqrtStep(B, x, y, fpcr, fl),
        16 => fa.recipEstimate(B, x, fpcr, fl),
        17 => fa.rsqrtEstimate(B, x, fpcr, fl),
        18 => fa.recpX(B, x, fpcr, fl),
        19 => fa.roundInt(B, x, r5, c & 256 != 0, fpcr, fl),
        20 => if (B != u16) conv(u16, B, x, c % 5, fpcr, fl) else 0,
        21 => if (B != u32) conv(u32, B, x, c % 6, fpcr, fl) else 0,
        22 => if (B != u64) conv(u64, B, x, c % 5, fpcr, fl) else 0,
        23 => fa.toFixed(B, x, @intCast(b % 65), c & 256 != 0, n, r5, fpcr, fl),
        24 => fa.fromFixed(B, a, n, @intCast(b % 65), c & 256 != 0, r5, fpcr, fl),
        25 => fa.expandImm(B, @truncate(a)),
        26 => fa.mulx(B, x, y, fpcr, fl),
        27 => blk: {
            const r = fa.toFixedJS(a, fpcr, fl);
            break :blk r.value | @as(u64, @intFromBool(r.exact)) << 32;
        },
        28 => if (B == u16) rust_fp(op, 16, a, b, c, fpcr, fl) else F.min(x, y, fl),
        29 => if (B == u16) rust_fp(op, 16, a, b, c, fpcr, fl) else F.max(x, y, fl),
        30 => if (B == u16) rust_fp(op, 16, a, b, c, fpcr, fl) else @as(u64, @intFromBool(F.eq(x, y, fl))) |
            @as(u64, @intFromBool(F.lt(x, y, fl))) << 1 | @as(u64, @intFromBool(F.le(x, y, fl))) << 2,
        31 => F.classify(x),
        32 => switch ((c >> 8) & 3) {
            0 => F.toInt(x, rm, false, 32, fl),
            1 => F.toInt(x, rm, true, 32, fl),
            2 => F.toInt(x, rm, false, 64, fl),
            else => F.toInt(x, rm, true, 64, fl),
        },
        33 => F.fromInt(b & 1 != 0, a, rm, fl),
        34 => fpu.mulh(a, b),
        35 => F.add(x, y, rm, fl),
        36 => F.mul(x, y, rm, fl),
        37 => F.div(x, y, rm, fl),
        38 => F.fma(x, y, @truncate(std.math.rotl(u64, c, 17)), rm, fl),
        else => unreachable,
    };
}

fn zig_fp(op: u32, bits: u32, a: u64, b: u64, c: u64, fpcr: u32, fl: *u32) u64 {
    return switch (bits) {
        16 => run(u16, op, a, b, c, fpcr, fl),
        32 => run(u32, op, a, b, c, fpcr, fl),
        else => run(u64, op, a, b, c, fpcr, fl),
    };
}

/// Bits that reach the edges: random, special values and their neighbours,
/// exponents near those of `near`, short significands.
fn operand(r: std.Random, bits: u32, near: u64) u64 {
    const mb: u6 = switch (bits) {
        16 => 10,
        32 => 23,
        else => 52,
    };
    const top: u6 = @intCast(bits - 1);
    const emax = (@as(u64, 1) << (top - mb)) - 1;
    const mmask = (@as(u64, 1) << mb) - 1;
    const v = r.int(u64);
    const s = (v >> 63) << top;
    return switch (r.uintLessThan(u8, 13)) {
        0, 1 => v,
        2 => s | ([_]u64{ 0, 1, mmask, mmask + 1, mmask + 2, emax << mb, (emax << mb) - 1, (emax << mb) + 1, (emax << mb) | (@as(u64, 1) << (mb - 1)), (emax >> 1) << mb })[v % 10],
        3 => s | (v & mmask), // denormal
        4, 5, 6 => blk: { // an exponent near the other operand's
            const e: i64 = @intCast((near >> mb) & emax);
            const d = e + @as(i64, @intCast((v >> 56) % 9)) - 4;
            break :blk s | @as(u64, @intCast(std.math.clamp(d, 0, @as(i64, @intCast(emax))))) << mb | (v & mmask);
        },
        7, 8 => s | ((v >> 55) & emax) << mb | (v & mmask & ~(mmask >> @intCast(1 + (v >> 58) % 9))), // few bits
        9 => s | @min(emax - 1, (emax >> 1) + ((v >> 55) % 70)) << mb | (v & mmask), // integers' range
        10 => near ^ (@as(u64, 1) << @intCast(v % bits)),
        11 => s | (@min(emax - 1, (emax >> 1) + ((v >> 55) % 70)) << mb) + (v % 3) -% 1, // powers of two and their neighbours
        else => near,
    };
}

/// The first difference, for the caller to print.
export var bad: [8]u64 = @splat(0);

/// `n` rounds from `seed`: 0, or 1 with `bad` = op, format, a, b, c, fpcr and
/// the two results with their flags.
export fn fuzz(seed: u64, n: u64) u32 {
    var prng = std.Random.DefaultPrng.init(seed);
    const r = prng.random();
    var i: u64 = 0;
    while (i < n) : (i += 1) {
        const op = r.uintLessThan(u32, nops);
        const bits = ([_]u32{ 16, 32, 64 })[r.uintLessThan(u32, 3)];
        const a = if (op == 24 or op == 33) r.int(u64) >> r.int(u6) else operand(r, bits, r.int(u64));
        const b = operand(r, bits, a);
        // op 38 takes its addend and op's rounding mode from the same word
        const c = if (op == 38) std.math.rotr(u64, operand(r, bits, a), 17) else operand(r, bits, if (op == 4) a else r.int(u64));
        const fpcr = (r.int(u32) & 0x07c80000) & (if (r.boolean()) @as(u32, 0) else 0xffffffff);
        var fz: u32 = 0;
        var fr: u32 = 0;
        const vz = zig_fp(op, bits, a, b, c, fpcr, &fz);
        const vr = rust_fp(op, bits, a, b, c, fpcr, &fr);
        if (vz != vr or fz != fr) {
            bad = .{ op, bits, a, b, c, fpcr, vz, vr };
            bad[5] |= @as(u64, fz) << 32 | @as(u64, fr) << 48;
            return 1;
        }
    }
    return 0;
}

// ---- timing: the loops of rust/kwfp-ffi's bench! -----------------------------

fn bench(comptime T: type, comptime f: anytype) fn ([*]const u64, usize, usize, u32) callconv(.c) u64 {
    return struct {
        fn go(v: [*]const u64, len: usize, n: usize, fpcr: u32) callconv(.c) u64 {
            var acc: u64 = 0;
            var fl: u32 = 0;
            for (0..n) |i| {
                const a: T = @truncate(v[i & (len - 1)]);
                const b: T = @truncate(v[(i + 1) & (len - 1)]);
                const c: T = @truncate(v[(i + 2) & (len - 1)]);
                acc +%= f(a, b, c, fpcr, &fl);
            }
            return acc ^ fl;
        }
    }.go;
}
fn Ops(comptime T: type) type {
    return struct {
        fn add(a: T, b: T, _: T, m: u32, fl: *u32) u64 {
            return fa.add(T, a, b, m, fl);
        }
        fn mul(a: T, b: T, _: T, m: u32, fl: *u32) u64 {
            return fa.mul(T, a, b, m, fl);
        }
        fn div(a: T, b: T, _: T, m: u32, fl: *u32) u64 {
            return fa.div(T, a, b, m, fl);
        }
        fn fma(a: T, b: T, c: T, m: u32, fl: *u32) u64 {
            return fa.mulAdd(T, a, b, c, m, fl);
        }
        fn sqrt(a: T, _: T, _: T, m: u32, fl: *u32) u64 {
            return fa.sqrt(T, a, m, fl);
        }
        fn cvt(a: T, _: T, _: T, m: u32, fl: *u32) u64 {
            return fa.convert(u32, T, a, .tieeven, m, fl);
        }
        fn cmp(a: T, b: T, _: T, m: u32, fl: *u32) u64 {
            return fa.compare(T, a, b, false, m, fl);
        }
        fn tofix(a: T, _: T, _: T, m: u32, fl: *u32) u64 {
            return fa.toFixed(T, a, 0, false, 64, .zero, m, fl);
        }
    };
}
export const vec_len: u32 = 4096;
export var vec: [4096]u64 = undefined;

const loops = .{
    .{ "add64", u64, "add" }, .{ "mul64", u64, "mul" },  .{ "div64", u64, "div" }, .{ "fma64", u64, "fma" },
    .{ "add32", u32, "add" }, .{ "mul32", u32, "mul" },  .{ "fma32", u32, "fma" }, .{ "add16", u16, "add" },
    .{ "sqrt64", u64, "sqrt" }, .{ "cvt", u64, "cvt" }, .{ "cmp64", u64, "cmp" }, .{ "tofix", u64, "tofix" },
};
comptime {
    for (loops) |l| {
        const f = bench(l[1], @field(Ops(l[1]), l[2]));
        @export(&f, .{ .name = "zig_bench_" ++ l[0] });
        // Reference the Rust loop, so that a static archive's member is linked and exported.
        const g = @extern(*const fn ([*]const u64, usize, usize, u32) callconv(.c) u64, .{ .name = "rust_bench_" ++ l[0] });
        const w = struct {
            fn go(v: [*]const u64, len: usize, n: usize, fpcr: u32) callconv(.c) u64 {
                return g(v, len, n, fpcr);
            }
        }.go;
        @export(&w, .{ .name = "rs_bench_" ++ l[0] });
    }
}

/// Typical operands of `bits`: magnitudes around 1, full significands.
export fn fill(bits: u32) void {
    var prng = std.Random.DefaultPrng.init(1);
    const r = prng.random();
    for (&vec) |*x| {
        const f = (r.float(f64) - 0.5) * 200;
        x.* = switch (bits) {
            16 => @as(u16, @bitCast(@as(f16, @floatCast(f)))),
            32 => @as(u32, @bitCast(@as(f32, @floatCast(f)))),
            else => @bitCast(f),
        };
    }
}
