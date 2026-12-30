// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 The rekernel authors
//! `rust_fp`: every operation of kwfp behind one C function, which
//! src/fpfuzz_rust.zig calls beside the Zig originals (its `zig_fp` has the
//! same operation numbers).
#![no_std]
use kwfp::fparith::{self as fa, Rounding};
use kwfp::fpu::{self, Bits};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

#[inline(always)]
fn rounding(v: u64) -> Rounding {
    match v & 7 {
        0 => Rounding::TieEven,
        1 => Rounding::PosInf,
        2 => Rounding::NegInf,
        3 => Rounding::Zero,
        4 => Rounding::TieAway,
        _ => Rounding::Odd,
    }
}

#[inline(always)]
fn run<B: Bits>(op: u32, a: u64, b: u64, c: u64, fpcr: u32, fl: &mut u32) -> u64 {
    let (x, y, z) = (B::of(a), B::of(b), B::of(c));
    let rm = (c & 7) as u32;
    match op {
        0 => fa::add(x, y, fpcr, fl).u(),
        1 => fa::sub(x, y, fpcr, fl).u(),
        2 => fa::mul(x, y, fpcr, fl).u(),
        3 => fa::div(x, y, fpcr, fl).u(),
        4 => fa::mul_add(z, x, y, fpcr, fl).u(),
        5 => fa::sqrt(x, fpcr, fl).u(),
        6 => fa::max(x, y, fpcr, fl).u(),
        7 => fa::min(x, y, fpcr, fl).u(),
        8 => fa::max_num(x, y, fpcr, fl).u(),
        9 => fa::min_num(x, y, fpcr, fl).u(),
        10 => fa::compare(x, y, c & 1 != 0, fpcr, fl) as u64,
        11 => fa::cmp_eq(x, y, fpcr, fl) as u64,
        12 => fa::cmp_ge(x, y, fpcr, fl) as u64,
        13 => fa::cmp_gt(x, y, fpcr, fl) as u64,
        14 => fa::recip_step(x, y, fpcr, fl).u(),
        15 => fa::rsqrt_step(x, y, fpcr, fl).u(),
        16 => fa::recip_estimate(x, fpcr, fl).u(),
        17 => fa::rsqrt_estimate(x, fpcr, fl).u(),
        18 => fa::recp_x(x, fpcr, fl).u(),
        19 => fa::round_int(x, rounding(c % 5), c & 256 != 0, fpcr, fl).u(),
        20 if B::NBITS != 16 => fa::convert::<B, u16>(x, rounding(c % 5), fpcr, fl).u(),
        21 if B::NBITS != 32 => fa::convert::<B, u32>(x, rounding(c % 6), fpcr, fl).u(),
        22 if B::NBITS != 64 => fa::convert::<B, u64>(x, rounding(c % 5), fpcr, fl).u(),
        23 => fa::to_fixed(x, (b % 65) as u32, c & 256 != 0, if c & 512 != 0 { 64 } else { 32 }, rounding(c % 5), fpcr, fl),
        24 => fa::from_fixed::<B>(a, if c & 512 != 0 { 64 } else { 32 }, (b % 65) as u32, c & 256 != 0, rounding(c % 5), fpcr, fl).u(),
        25 => fa::expand_imm::<B>(a as u8).u(),
        26 => fa::mulx(x, y, fpcr, fl).u(),
        27 => {
            let (v, exact) = fa::to_fixed_js(a, fpcr, fl);
            v as u64 | (exact as u64) << 32
        }
        28 => fpu::min(x, y, fl).u(),
        29 => fpu::max(x, y, fl).u(),
        30 => fpu::eq(x, y, fl) as u64 | (fpu::lt(x, y, fl) as u64) << 1 | (fpu::le(x, y, fl) as u64) << 2,
        31 => fpu::classify(x),
        32 => match (c >> 8) & 3 {
            0 => fpu::to_int::<B, false, 32>(x, rm, fl),
            1 => fpu::to_int::<B, true, 32>(x, rm, fl),
            2 => fpu::to_int::<B, false, 64>(x, rm, fl),
            _ => fpu::to_int::<B, true, 64>(x, rm, fl),
        },
        33 => fpu::from_int::<B>(b & 1 != 0, a, rm, fl).u(),
        34 => fpu::mulh(a, b),
        35 => fpu::add(x, y, rm, fl).u(),
        36 => fpu::mul(x, y, rm, fl).u(),
        37 => fpu::div(x, y, rm, fl).u(),
        38 => fpu::fma(x, y, B::of(c.rotate_left(17)), rm, fl).u(),
        _ => 0,
    }
}

/// Operation `op` on format `bits` (16, 32, 64); flags are ORed into `fl`.
///
/// # Safety
/// `fl` is a valid pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_fp(op: u32, bits: u32, a: u64, b: u64, c: u64, fpcr: u32, fl: *mut u32) -> u64 {
    let fl = unsafe { &mut *fl };
    match bits {
        16 => run::<u16>(op, a, b, c, fpcr, fl),
        32 => run::<u32>(op, a, b, c, fpcr, fl),
        _ => run::<u64>(op, a, b, c, fpcr, fl),
    }
}

/// `n` times one operation over the pairs of `v` (length `len`, a power of
/// two): the loop both languages are timed on.
macro_rules! bench {
    ($name:ident, $t:ty, $f:expr) => {
        #[unsafe(no_mangle)]
        pub unsafe extern "C" fn $name(v: *const u64, len: usize, n: usize, fpcr: u32) -> u64 {
            let v = unsafe { core::slice::from_raw_parts(v, len) };
            let (mut acc, mut fl) = (0u64, 0u32);
            let f = $f;
            for i in 0..n {
                let (a, b, c) = unsafe { (*v.get_unchecked(i & (len - 1)), *v.get_unchecked((i + 1) & (len - 1)), *v.get_unchecked((i + 2) & (len - 1))) };
                acc = acc.wrapping_add(f(a as $t, b as $t, c as $t, fpcr, &mut fl) as u64);
            }
            acc ^ fl as u64
        }
    };
}
bench!(rust_bench_add64, u64, |a, b, _, m, f: &mut u32| fa::add(a, b, m, f));
bench!(rust_bench_mul64, u64, |a, b, _, m, f: &mut u32| fa::mul(a, b, m, f));
bench!(rust_bench_div64, u64, |a, b, _, m, f: &mut u32| fa::div(a, b, m, f));
bench!(rust_bench_fma64, u64, |a, b, c, m, f: &mut u32| fa::mul_add(a, b, c, m, f));
bench!(rust_bench_add32, u32, |a, b, _, m, f: &mut u32| fa::add(a, b, m, f));
bench!(rust_bench_mul32, u32, |a, b, _, m, f: &mut u32| fa::mul(a, b, m, f));
bench!(rust_bench_fma32, u32, |a, b, c, m, f: &mut u32| fa::mul_add(a, b, c, m, f));
bench!(rust_bench_add16, u16, |a, b, _, m, f: &mut u32| fa::add(a, b, m, f));
bench!(rust_bench_sqrt64, u64, |a, _, _, m, f: &mut u32| fa::sqrt(a, m, f));
bench!(rust_bench_cvt, u64, |a, _, _, m, f: &mut u32| fa::convert::<u64, u32>(a, Rounding::TieEven, m, f));
bench!(rust_bench_cmp64, u64, |a, b, _, m, f: &mut u32| fa::compare(a, b, false, m, f));
bench!(rust_bench_tofix, u64, |a, _, _, m, f: &mut u32| fa::to_fixed(a, 0, false, 64, Rounding::Zero, m, f));
