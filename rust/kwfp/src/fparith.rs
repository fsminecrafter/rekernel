// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (C) 2026 The rekernel authors
//! A64 floating-point arithmetic: the port of src/a64/fparith.zig, whose
//! header lists the Arm rules that differ from `fpu`'s defaults (NaN
//! propagation, FZ, DN, AHP, tininess before rounding). `fl` collects FPSR
//! bits; formats are the bit types u16, u32 and u64.

use crate::fpu::{self, Bits, Un, expf, is_inf, is_nan, is_snan, is_zero, neg as sign_of, shr_jam, sign_bit, unpack};

pub const FPCR_FZ16: u32 = 1 << 19;
pub const FPCR_RMODE_SHIFT: u32 = 22;
pub const FPCR_FZ: u32 = 1 << 24;
pub const FPCR_DN: u32 = 1 << 25;
pub const FPCR_AHP: u32 = 1 << 26;

pub const IOC: u32 = 1 << 0;
pub const DZC: u32 = 1 << 1;
pub const OFC: u32 = 1 << 2;
pub const UFC: u32 = 1 << 3;
pub const IXC: u32 = 1 << 4;
pub const IDC: u32 = 1 << 7;

const N: u32 = 1 << 31;
const Z: u32 = 1 << 30;
const C: u32 = 1 << 29;
const V: u32 = 1 << 28;

/// FPSR's cumulative bits for fpu flags.
#[inline(always)]
fn fpsr_bits(f: u32) -> u32 {
    // The five flags in reverse order. A table, since LLVM 23 turns the shifts
    // into a bitreverse, which is some 25 instructions on wasm.
    const BITS: [u8; 32] = {
        let mut t = [0; 32];
        let mut f = 0;
        while f < 32 {
            t[f] = (f as u8).reverse_bits() >> 3;
            f += 1;
        }
        t
    };
    BITS[(f & 31) as usize] as u32
}
#[inline(always)]
fn ones(n: u32) -> u64 {
    u64::MAX >> (64 - n)
}

/// FPToFixedJS: truncate modulo 2^32. Only an exact signed int32 is `exact`;
/// unlike IEEE equality, JavaScript distinguishes the two zeros here.
pub fn to_fixed_js(raw: u64, fpcr: u32, fl: &mut u32) -> (u32, bool) {
    let mag = raw & 0x7fff_ffff_ffff_ffff;
    let negative = raw != mag;
    if mag == 0 {
        return (0, !negative);
    }
    let exp = (mag >> 52) as i32 - 1023;
    if exp < 0 {
        *fl |= if exp == -1023 && fpcr & FPCR_FZ != 0 { IDC } else { IXC };
        return (0, false);
    }
    // At 2^84 even a single ulp is a multiple of 2^32. NaNs and infinities
    // also return zero with invalid operation.
    if exp >= 84 {
        *fl |= IOC;
        return (0, false);
    }
    let sig = (mag & 0x000f_ffff_ffff_ffff) | (1 << 52);
    let (integer, fraction) = if exp < 52 {
        let shift = 52 - exp;
        (sig >> shift, (sig >> shift) << shift != sig)
    } else {
        (sig << (exp - 52), false)
    };
    let overflow = exp > 31 || integer > 0x7fff_ffff + negative as u64;
    if overflow {
        *fl |= IOC;
    } else if fraction {
        *fl |= IXC;
    }
    let low = integer as u32;
    (if negative { low.wrapping_neg() } else { low }, !overflow && !fraction)
}

/// The rounding modes of the pseudocode (FPRounding_*). `Odd` is round to
/// odd (von Neumann), only for FCVTXN through `convert`.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Rounding {
    TieEven,
    PosInf,
    NegInf,
    Zero,
    TieAway,
    Odd,
}
use Rounding::*;

/// FPRoundingMode(fpcr): FPCR.RMode (RN, RP, RM, RZ).
#[inline(always)]
pub fn fpcr_rounding(fpcr: u32) -> Rounding {
    match (fpcr >> FPCR_RMODE_SHIFT) & 3 {
        0 => TieEven,
        1 => PosInf,
        2 => NegInf,
        _ => Zero,
    }
}
#[inline(always)]
fn fpu_mode(r: Rounding) -> u32 {
    match r {
        TieEven => fpu::RNE,
        PosInf => fpu::RUP,
        NegInf => fpu::RDN,
        Zero => fpu::RTZ,
        TieAway => fpu::RMM,
        Odd => unreachable!(),
    }
}

/// FPDefaultNaN: positive, quiet, zero payload.
#[inline(always)]
pub fn default_nan<B: Bits>() -> B {
    B::of(B::QNAN)
}
#[inline(always)]
fn is_qnan<B: Bits>(x: B) -> bool {
    is_nan(x) && x.u() & B::QBIT != 0
}
/// The smallest normal's bits.
#[inline(always)]
fn min_normal<B: Bits>() -> u64 {
    1 << B::MB
}
#[inline(always)]
fn mag<B: Bits>(x: B) -> u64 {
    x.u() & !B::SIGN
}
/// FPAbs (FPCR.AH = 0: also for NaNs; no exceptions).
#[inline(always)]
pub fn abs<B: Bits>(a: B) -> B {
    B::of(mag(a))
}
/// FPNeg (FPCR.AH = 0: also for NaNs; no exceptions).
#[inline(always)]
pub fn neg<B: Bits>(a: B) -> B {
    B::of(a.u() ^ B::SIGN)
}
/// Whether results of format B are flushed to zero: FPCR.FZ16 for halves,
/// FPCR.FZ for single and double.
#[inline(always)]
fn fz_out<B: Bits>(fpcr: u32) -> bool {
    fpcr & if B::NBITS == 16 { FPCR_FZ16 } else { FPCR_FZ } != 0
}
/// The FZ part of FPUnpack: a denormal reads as a zero of its sign under FZ
/// with IDC, a half under FZ16 without. FP to FP conversions do not flush
/// halves and do not call this for them.
#[inline(always)]
fn flush_in<B: Bits>(x: B, fpcr: u32, fl: &mut u32) -> B {
    if fz_out::<B>(fpcr) { flush_denormal(x, fl) } else { x }
}

/// Out of line: inlined, LLVM tests every operand before FPCR.
#[inline(never)]
fn flush_denormal<B: Bits>(x: B, fl: &mut u32) -> B {
    if x.u() & B::INF == 0 && x.u() & B::MMASK != 0 {
        if B::NBITS != 16 {
            *fl |= IDC;
        }
        return B::of(x.u() & B::SIGN);
    }
    x
}

// ---- NaN handling --------------------------------------------------------------

/// FPProcessNaN: a NaN quieted, or the default NaN under FPCR.DN; IOC for a
/// signalling NaN.
pub fn process_nan<B: Bits>(a: B, fpcr: u32, fl: &mut u32) -> B {
    if a.u() & B::QBIT == 0 {
        *fl |= IOC;
    }
    if fpcr & FPCR_DN != 0 { default_nan() } else { B::of(a.u() | B::QBIT) }
}
/// FPProcessNaNs: the NaN result of a two-operand operation, or None when
/// neither operand is a NaN.
#[inline(always)]
fn nans2<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> Option<B> {
    if !is_nan(a) && !is_nan(b) {
        return None;
    }
    let first = is_snan(a) || (!is_snan(b) && is_nan(a));
    Some(process_nan(if first { a } else { b }, fpcr, fl))
}
/// FPProcessNaNs3 (callers pass at least one NaN).
#[cold]
fn nans3<B: Bits>(v: [B; 3], fpcr: u32, fl: &mut u32) -> B {
    let pick = v.iter().find(|x| is_snan(**x)).or_else(|| v.iter().find(|x| is_nan(**x)));
    process_nan(*pick.unwrap_or(&v[2]), fpcr, fl)
}

// ---- arithmetic through fpu ------------------------------------------------------

/// fpu's result for NaN-free (and already flushed) operands, with Arm's
/// underflow rules applied (FPRound): for every such input fpu's value and
/// its IOC/DZC/OFC/IXC agree with the pseudocode; only UFC (tininess before
/// rounding) and FZ's flush of tiny results differ.
#[inline(always)]
fn arith<B: Bits>(fpcr: u32, fl: &mut u32, run: impl Fn(u32, &mut u32) -> B) -> B {
    let mut f = 0;
    let mut r = run(fpu_mode(fpcr_rounding(fpcr)), &mut f);
    if mag(r) <= min_normal::<B>() {
        r = tiny(r, &mut f, fpcr, run);
    }
    *fl |= fpsr_bits(f);
    r
}

/// A result of at most the smallest normal magnitude: decide whether the
/// exact value was below 2^emin (tiny before rounding) and apply FZ or UFC.
#[cold]
fn tiny<B: Bits>(r: B, f: &mut u32, fpcr: u32, run: impl Fn(u32, &mut u32) -> B) -> B {
    let inexact = *f & fpu::NX != 0;
    let was_tiny = if mag(r) == min_normal::<B>() {
        // rounded to it: the exact value was below it iff truncation is
        inexact && mag(run(fpu::RTZ, &mut 0)) < min_normal::<B>()
    } else {
        mag(r) != 0 || inexact // the exact value is not zero
    };
    if !was_tiny {
        return r;
    }
    if fz_out::<B>(fpcr) {
        *f = fpu::UF; // flushed: UFC, never IXC
        return B::of(r.u() & B::SIGN);
    }
    if inexact {
        *f |= fpu::UF;
    }
    r
}

/// FPAdd.
pub fn add<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> B {
    let (x, y) = (flush_in(a, fpcr, fl), flush_in(b, fpcr, fl));
    if let Some(n) = nans2(x, y, fpcr, fl) {
        return n;
    }
    arith(fpcr, fl, |rm, f| fpu::add(x, y, rm, f))
}
/// FPSub (NaN operands propagate with their own sign).
pub fn sub<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> B {
    let (x, y) = (flush_in(a, fpcr, fl), flush_in(b, fpcr, fl));
    if let Some(n) = nans2(x, y, fpcr, fl) {
        return n;
    }
    arith(fpcr, fl, |rm, f| fpu::sub(x, y, rm, f))
}
/// FPMul. FNMUL is `neg(mul(a, b))`.
pub fn mul<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> B {
    let (x, y) = (flush_in(a, fpcr, fl), flush_in(b, fpcr, fl));
    if let Some(n) = nans2(x, y, fpcr, fl) {
        return n;
    }
    arith(fpcr, fl, |rm, f| fpu::mul(x, y, rm, f))
}
#[inline(always)]
fn inf_times_zero<B: Bits>(x: B, y: B) -> bool {
    (is_inf(x) && is_zero(y)) || (is_zero(x) && is_inf(y))
}
/// FPMulX (FMULX): like FPMul, but Inf * 0 is 2.0 with the product's sign
/// (no IOC).
pub fn mulx<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> B {
    let (x, y) = (flush_in(a, fpcr, fl), flush_in(b, fpcr, fl));
    if let Some(n) = nans2(x, y, fpcr, fl) {
        return n;
    }
    if inf_times_zero(x, y) {
        return B::of(((x.u() ^ y.u()) & B::SIGN) | ((B::BIAS + 1) as u64) << B::MB);
    }
    arith(fpcr, fl, |rm, f| fpu::mul(x, y, rm, f))
}
/// FPDiv.
pub fn div<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> B {
    let (x, y) = (flush_in(a, fpcr, fl), flush_in(b, fpcr, fl));
    if let Some(n) = nans2(x, y, fpcr, fl) {
        return n;
    }
    arith(fpcr, fl, |rm, f| fpu::div(x, y, rm, f))
}
/// FPMulAdd: addend + op1 * op2 with a single rounding.
pub fn mul_add<B: Bits>(addend: B, op1: B, op2: B, fpcr: u32, fl: &mut u32) -> B {
    let a = flush_in(addend, fpcr, fl);
    let x = flush_in(op1, fpcr, fl);
    let y = flush_in(op2, fpcr, fl);
    if is_nan(a) || is_nan(x) || is_nan(y) {
        if is_qnan(a) && inf_times_zero(x, y) {
            *fl |= IOC;
            return default_nan();
        }
        return nans3([a, x, y], fpcr, fl);
    }
    arith(fpcr, fl, |rm, f| fpu::fma(x, y, a, rm, f))
}
/// FPSqrt (the result is never tiny).
pub fn sqrt<B: Bits>(a: B, fpcr: u32, fl: &mut u32) -> B {
    let x = flush_in(a, fpcr, fl);
    if is_nan(x) {
        return process_nan(x, fpcr, fl);
    }
    let mut f = 0;
    let r = fpu::sqrt(x, fpu_mode(fpcr_rounding(fpcr)), &mut f);
    *fl |= fpsr_bits(f);
    r
}

// ---- min / max -------------------------------------------------------------------

/// FPMax: NaNs propagate; of two zeros +0 wins.
pub fn max<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> B {
    let (x, y) = (flush_in(a, fpcr, fl), flush_in(b, fpcr, fl));
    if let Some(n) = nans2(x, y, fpcr, fl) {
        return n;
    }
    if B::gt(x, y) {
        return x;
    }
    if B::gt(y, x) {
        return y;
    }
    B::of(x.u() & y.u()) // equal: identical, or zeros
}
/// FPMin: NaNs propagate; of two zeros -0 wins.
pub fn min<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> B {
    let (x, y) = (flush_in(a, fpcr, fl), flush_in(b, fpcr, fl));
    if let Some(n) = nans2(x, y, fpcr, fl) {
        return n;
    }
    if B::gt(y, x) {
        return x;
    }
    if B::gt(x, y) {
        return y;
    }
    B::of(x.u() | y.u()) // equal: identical, or zeros
}
/// The operands of maxNum and minNum: a single quiet NaN becomes `lose`.
#[inline(always)]
fn num_operands<B: Bits>(a: B, b: B, lose: u64) -> (B, B) {
    match (is_qnan(a), is_qnan(b)) {
        (true, false) => (B::of(lose), b),
        (false, true) => (a, B::of(lose)),
        _ => (a, b),
    }
}
/// FPMaxNum (IEEE maxNum): a single quiet NaN loses to a number; signalling
/// NaNs propagate.
pub fn max_num<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> B {
    let (x, y) = num_operands(a, b, B::SIGN | B::INF);
    max(x, y, fpcr, fl)
}
/// FPMinNum (IEEE minNum).
pub fn min_num<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> B {
    let (x, y) = num_operands(a, b, B::INF);
    min(x, y, fpcr, fl)
}

// ---- compares ----------------------------------------------------------------------

/// FPCompare: NZCV (bits 31..28) for a vs b: 0110 equal, 1000 less, 0010
/// greater, 0011 unordered. IOC for a signalling NaN, or for any NaN when
/// `signal` (FCMPE).
pub fn compare<B: Bits>(a: B, b: B, signal: bool, fpcr: u32, fl: &mut u32) -> u32 {
    let (x, y) = (flush_in(a, fpcr, fl), flush_in(b, fpcr, fl));
    if is_nan(x) || is_nan(y) {
        if signal || is_snan(x) || is_snan(y) {
            *fl |= IOC;
        }
        return C | V;
    }
    if B::gt(x, y) {
        return C;
    }
    if B::gt(y, x) {
        return N;
    }
    Z | C
}
/// FPCompareEQ: quiet (IOC only for a signalling NaN).
pub fn cmp_eq<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> bool {
    compare(a, b, false, fpcr, fl) == Z | C
}
/// FPCompareGE: signalling (IOC for any NaN).
pub fn cmp_ge<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> bool {
    let r = compare(a, b, true, fpcr, fl);
    r == Z | C || r == C
}
/// FPCompareGT: signalling (IOC for any NaN).
pub fn cmp_gt<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> bool {
    compare(a, b, true, fpcr, fl) == C
}

// ---- reciprocal steps and estimates --------------------------------------------------

#[inline(always)]
fn fp_one<B: Bits>() -> u64 {
    (B::BIAS as u64) << B::MB
}

/// FPRecipStepFused (FRECPS): 2 - a*b with a single rounding; Inf * 0 is
/// +2.0. An exact zero is -0 only when rounding towards minus infinity.
pub fn recip_step<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> B {
    let (x, y) = (flush_in(neg(a), fpcr, fl), flush_in(b, fpcr, fl));
    if let Some(n) = nans2(x, y, fpcr, fl) {
        return n;
    }
    let two = B::of(fp_one::<B>() + min_normal::<B>());
    if inf_times_zero(x, y) {
        return two;
    }
    if is_inf(x) || is_inf(y) {
        return B::of(((x.u() ^ y.u()) & B::SIGN) | B::INF);
    }
    arith(fpcr, fl, |rm, f| fpu::fma(x, y, two, rm, f))
}

/// FPRSqrtStepFused (FRSQRTS): (3 - a*b) / 2 with a single rounding; Inf * 0
/// is +1.5.
pub fn rsqrt_step<B: Bits>(a: B, b: B, fpcr: u32, fl: &mut u32) -> B {
    let (x, y) = (flush_in(neg(a), fpcr, fl), flush_in(b, fpcr, fl));
    if let Some(n) = nans2(x, y, fpcr, fl) {
        return n;
    }
    let one_half = B::of(fp_one::<B>() | B::QBIT); // 1.5
    if inf_times_zero(x, y) {
        return one_half;
    }
    if is_inf(x) || is_inf(y) {
        return B::of(((x.u() ^ y.u()) & B::SIGN) | B::INF);
    }
    // 1.5 + x * (y / 2): halving an operand with an exponent field of 2 or
    // more is exact, and 3 + x*y would overflow where the result does not.
    let unit = min_normal::<B>();
    if expf(y) >= 2 {
        let y = B::of(y.u() - unit);
        return arith(fpcr, fl, |rm, f| fpu::fma(x, y, one_half, rm, f));
    }
    if expf(x) >= 2 {
        let x = B::of(x.u() - unit);
        return arith(fpcr, fl, |rm, f| fpu::fma(x, y, one_half, rm, f));
    }
    // both tiny: the product is far below 1, 3 + x*y lies in [2, 4) and
    // halving the rounded value is exact
    let three = B::of(fp_one::<B>() + B::QBIT + unit);
    let r = arith(fpcr, fl, |rm, f| fpu::fma(x, y, three, rm, f));
    B::of(r.u() - unit)
}

/// RecipEstimate (ARMv8.0, no FEAT_RPRES): a in 256..511 (0.5 .. 1.0 in
/// steps of 1/512) to 256..511 (1.0 .. 2.0 in steps of 1/256).
pub fn recip_estimate_int(a: u32) -> u32 {
    let b = (1 << 19) / (a * 2 + 1);
    (b + 1) / 2
}
/// RecipSqrtEstimate (ARMv8.0): a in 128..511 (0.25 .. 1.0) to 256..511.
pub fn rsqrt_estimate_int(a: u32) -> u32 {
    let x = if a < 256 { a * 2 + 1 } else { (((a >> 1) << 1) + 1) * 2 } as u64;
    let mut b = 512u64;
    while x * (b + 1) * (b + 1) < (1 << 28) {
        b += 1;
    }
    ((b + 1) / 2) as u32
}

const FRAC: u64 = (1 << 52) - 1;

/// FPRecipEstimate (FRECPE), ARMv8.0: an 8-bit estimate of 1/a.
pub fn recip_estimate<B: Bits>(a: B, fpcr: u32, fl: &mut u32) -> B {
    let x = flush_in(a, fpcr, fl);
    let s = sign_of(x);
    let sb = sign_bit::<B>(s);
    if is_nan(x) {
        return process_nan(x, fpcr, fl);
    }
    if is_inf(x) {
        return B::of(sb);
    }
    if is_zero(x) {
        *fl |= DZC;
        return B::of(sb | B::INF);
    }
    let e = expf(x);
    let mut frac = (x.u() & B::MMASK) << (52 - B::MB); // 52-bit fraction
    if e == 0 && frac >> 50 == 0 {
        // |x| < 2^(emin - 2): overflows
        *fl |= OFC | IXC;
        let to_inf = match fpcr_rounding(fpcr) {
            TieEven => true,
            PosInf => !s,
            NegInf => s,
            _ => false,
        };
        return B::of(sb | if to_inf { B::INF } else { B::INF - 1 });
    }
    if fz_out::<B>(fpcr) && e >= 2 * B::BIAS - 1 {
        *fl |= UFC; // the result would be denormal
        return B::of(sb);
    }
    let mut ex = e;
    if ex == 0 {
        if frac >> 51 == 0 {
            ex = -1;
            frac = (frac << 2) & FRAC;
        } else {
            frac = (frac << 1) & FRAC;
        }
    }
    let est = recip_estimate_int((256 | (frac >> 44)) as u32);
    let rf = ((est & 0xff) as u64) << 44;
    let (rexp, rf) = match 2 * B::BIAS - 1 - ex {
        0 => (0, (1 << 51) | (rf >> 1)),
        -1 => (0, (1 << 50) | (rf >> 2)),
        r => (r, rf),
    };
    B::of(sb | ((rexp as u64) << B::MB) | (rf >> (52 - B::MB)))
}

/// FPRSqrtEstimate (FRSQRTE), ARMv8.0: an 8-bit estimate of 1/sqrt(a).
pub fn rsqrt_estimate<B: Bits>(a: B, fpcr: u32, fl: &mut u32) -> B {
    let x = flush_in(a, fpcr, fl);
    if is_nan(x) {
        return process_nan(x, fpcr, fl);
    }
    if is_zero(x) {
        *fl |= DZC;
        return B::of((x.u() & B::SIGN) | B::INF);
    }
    if sign_of(x) {
        *fl |= IOC;
        return default_nan();
    }
    if is_inf(x) {
        return B::of(0);
    }
    let mut ex = expf(x);
    let mut frac = (x.u() & B::MMASK) << (52 - B::MB);
    if ex == 0 {
        while frac >> 51 == 0 {
            frac <<= 1;
            ex -= 1;
        }
        frac = (frac << 1) & FRAC;
    }
    let scaled = if ex & 1 == 0 { 256 | (frac >> 44) } else { 128 | (frac >> 45) };
    let rexp = (3 * B::BIAS - 1 - ex).div_euclid(2);
    let est = rsqrt_estimate_int(scaled as u32);
    B::of(((rexp as u64) << B::MB) | (((est & 0xff) as u64) << (B::MB - 8)))
}

/// FPRecpX (FRECPX): the exponent field inverted (zero and denormals give
/// the largest finite exponent), fraction zero, sign kept.
pub fn recp_x<B: Bits>(a: B, fpcr: u32, fl: &mut u32) -> B {
    flush_in(a, fpcr, fl); // IDC for a flushed denormal
    if is_nan(a) {
        return process_nan(a, fpcr, fl);
    }
    let e = expf(a) as u64;
    let re = if e == 0 { B::EMAXF - 1 } else { !e & B::EMAXF };
    B::of((a.u() & B::SIGN) | (re << B::MB))
}

// ---- round to integral ----------------------------------------------------------------

/// FPRoundInt: `a` rounded to an integral value in its own format with
/// `rnd` (not Odd). `exact` (FRINTX) raises IXC when the value changes.
/// Zeros, infinities and results of zero keep their sign.
pub fn round_int<B: Bits>(a: B, rnd: Rounding, exact: bool, fpcr: u32, fl: &mut u32) -> B {
    let x = flush_in(a, fpcr, fl);
    if is_nan(x) {
        return process_nan(x, fpcr, fl);
    }
    let mut f = 0;
    let r = fpu::round_int(x, fpu_mode(rnd), exact, &mut f);
    *fl |= fpsr_bits(f);
    r
}

// ---- conversions ------------------------------------------------------------------------

#[inline(always)]
fn round_up(r: Rounding, s: bool, lsb: u64, rem: u64, half: u64) -> bool {
    match r {
        TieEven => rem + (lsb & 1) > half,
        PosInf => !s && rem != 0,
        NegInf => s && rem != 0,
        Zero | Odd => false,
        TieAway => rem >= half,
    }
}

/// FPRound of m / 2^62 * 2^e (not zero; m normalized, sticky bit folded into
/// bit 0) into format B: tininess before rounding, `flush` (FZ, not for
/// halves) gives a zero with UFC, `ahp` the alternative half format
/// (exponent 31 is normal; overflow gives the largest value, IOC).
fn round_arm<B: Bits>(u: Un, rnd: Rounding, flush: bool, ahp: bool, fl: &mut u32) -> B {
    let s = u.s;
    let sb = sign_bit::<B>(s);
    let mut biased = u.e + B::BIAS;
    if biased < 1 {
        if flush {
            *fl |= UFC;
            return B::of(sb);
        }
        let m = shr_jam(u.m, (1 - biased).min(64) as u32);
        let mut q = m >> B::EXTRA;
        let rem = m & B::RMASK;
        if rem != 0 {
            *fl |= UFC | IXC;
        }
        q += round_up(rnd, s, q, rem, B::HALF) as u64;
        if rnd == Odd && rem != 0 {
            q |= 1;
        }
        return B::of(sb | q); // q == 2^MB carries into the exponent
    }
    let mut q = u.m >> B::EXTRA;
    let rem = u.m & B::RMASK;
    q += round_up(rnd, s, q, rem, B::HALF) as u64;
    if q >> (B::MB + 1) != 0 {
        q >>= 1;
        biased += 1;
    }
    if rnd == Odd && rem != 0 {
        q |= 1;
    }
    if ahp {
        if biased > B::EMAXF as i32 {
            *fl |= IOC;
            return B::of(sb | (B::SIGN - 1));
        }
    } else if biased >= B::EMAXF as i32 {
        *fl |= OFC | IXC;
        let to_inf = match rnd {
            TieEven | TieAway => true,
            PosInf => !s,
            NegInf => s,
            Zero | Odd => false,
        };
        return B::of(sb | if to_inf { B::INF } else { B::INF - 1 });
    }
    if rem != 0 {
        *fl |= IXC;
    }
    B::of(sb | ((biased as u64) << B::MB) | (q & B::MMASK))
}

/// FPConvert (FCVT, FCVTXN with Odd): `a` from format F to T (different),
/// rounded with `rnd`. Half operands and results use the alternative format
/// under FPCR.AHP and are never flushed.
pub fn convert<F: Bits, T: Bits>(a: F, rnd: Rounding, fpcr: u32, fl: &mut u32) -> T {
    let ahp = fpcr & FPCR_AHP != 0;
    let from_ahp = F::NBITS == 16 && ahp;
    let to_ahp = T::NBITS == 16 && ahp;
    let x = if F::NBITS == 16 { a } else { flush_in(a, fpcr, fl) }; // FPUnpackCV ignores FZ16
    let sb = sign_bit::<T>(sign_of(x));
    if !from_ahp && is_nan(x) {
        if is_snan(x) || to_ahp {
            *fl |= IOC;
        }
        if to_ahp {
            return T::of(sb);
        }
        if fpcr & FPCR_DN != 0 {
            return default_nan();
        }
        // FPConvertNaN: sign kept, quieted, payload truncated or
        // zero-extended from the top.
        let frac = x.u() & (F::QBIT - 1);
        let f = if T::MB >= F::MB { frac << (T::MB - F::MB) } else { frac >> (F::MB - T::MB) };
        return T::of(sb | T::QNAN | f);
    }
    if !from_ahp && is_inf(x) {
        if to_ahp {
            *fl |= IOC;
            return T::of(sb | (T::SIGN - 1));
        }
        return T::of(sb | T::INF);
    }
    if is_zero(x) {
        return T::of(sb);
    }
    let flush = T::NBITS != 16 && fpcr & FPCR_FZ != 0;
    round_arm(unpack(x), rnd, flush, to_ahp, fl)
}

/// FPToFixed: `a` * 2^fbits (fbits 0..=64) rounded with `rnd` (not Odd) to an
/// `n`-bit (32 or 64) signed or unsigned integer, zero-extended to 64 bits.
/// NaN gives 0, out-of-range values saturate; both raise IOC (and then
/// never IXC).
pub fn to_fixed<B: Bits>(a: B, fbits: u32, unsigned: bool, n: u32, rnd: Rounding, fpcr: u32, fl: &mut u32) -> u64 {
    let nmask = ones(n);
    let smax = nmask >> 1; // 2^(n-1) - 1
    let x = flush_in(a, fpcr, fl);
    let s = sign_of(x);
    if is_nan(x) {
        *fl |= IOC;
        return 0;
    }
    let sat = match (unsigned, s) {
        (true, true) => 0,
        (true, false) => nmask,
        (false, true) => smax + 1,
        (false, false) => smax,
    };
    if is_inf(x) {
        *fl |= IOC;
        return sat;
    }
    if is_zero(x) {
        return 0;
    }
    let u = unpack(x);
    let e = u.e + fbits as i32; // value = m / 2^62 * 2^e
    if e > 63 {
        *fl |= IOC;
        return sat;
    }
    let (int, rem, half) = if e >= 62 {
        (u.m << (e - 62), 0, 2)
    } else if e >= -1 {
        let sh = 62 - e;
        (u.m >> sh, u.m & ((1 << sh) - 1), 1 << (sh - 1))
    } else {
        (0, 1, 2) // below one half, not zero
    };
    let mag = int + round_up(rnd, s, int, rem, half) as u64; // no wrap: e == 63 has rem == 0
    let over = if unsigned { (s && mag != 0) || mag > nmask } else { mag > smax + s as u64 };
    if over {
        *fl |= IOC;
        return sat;
    }
    if rem != 0 {
        *fl |= IXC;
    }
    // Negated without a branch, which the sign of the data would mispredict.
    (mag ^ (s as u64).wrapping_neg()).wrapping_add(s as u64) & nmask
}

/// FixedToFP: the `n`-bit (32 or 64) signed or unsigned integer `v` / 2^fbits
/// (fbits 0..=64) rounded to format B with `rnd`. Zero is +0.
pub fn from_fixed<B: Bits>(v: u64, n: u32, fbits: u32, unsigned: bool, rnd: Rounding, fpcr: u32, fl: &mut u32) -> B {
    let x = v & ones(n);
    let s = !unsigned && (x >> (n - 1)) & 1 != 0;
    let mag = if s { x.wrapping_neg() & ones(n) } else { x };
    if mag == 0 {
        return B::of(0);
    }
    let lz = mag.leading_zeros();
    let m = if lz == 0 { shr_jam(mag, 1) } else { mag << (lz - 1) };
    // FPRound: FZ16 for halves, AHP ignored (only FP to FP conversions use it)
    round_arm(Un { s, e: 63 - lz as i32 - fbits as i32, m }, rnd, fz_out::<B>(fpcr), false, fl)
}

/// VFPExpandImm: the FMOV immediate imm8 (sign, 3-bit exponent, 4-bit
/// fraction) in format B.
pub fn expand_imm<B: Bits>(imm8: u8) -> B {
    let i = imm8 as u64;
    let b6 = (i >> 6) & 1;
    let run = if b6 != 0 { (1 << (B::EB - 3)) - 1 } else { 0 }; // Replicate(imm8<6>, E - 3)
    let exp = ((b6 ^ 1) << (B::EB - 1)) | (run << 2) | ((i >> 4) & 3);
    B::of(((i >> 7) << (B::NBITS - 1)) | (exp << B::MB) | ((i & 15) << (B::MB - 4)))
}
