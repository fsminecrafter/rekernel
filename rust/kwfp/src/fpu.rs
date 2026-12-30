// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (C) 2026 The rekernel authors
//! IEEE 754 binary16/32/64 arithmetic with exact rounding modes and
//! exception flags: the port of src/cpu/fpu.zig, whose header describes the
//! two paths (integer, and host floats for round-to-nearest-even).
//!
//! Formats are the bit types u16, u32 and u64 (`Bits`). The code works on
//! the bits zero-extended to u64, so that one text serves all three.

pub const NV: u32 = 0x10;
pub const DZ: u32 = 0x08;
pub const OF: u32 = 0x04;
pub const UF: u32 = 0x02;
pub const NX: u32 = 0x01;

pub const RNE: u32 = 0;
pub const RTZ: u32 = 1;
pub const RDN: u32 = 2;
pub const RUP: u32 = 3;
pub const RMM: u32 = 4;

// ---- 128-bit helpers (hi:lo pairs) -------------------------------------------

#[derive(Clone, Copy)]
struct W {
    hi: u64,
    lo: u64,
}

/// Full 64x64 -> 128-bit unsigned product. On wasm from 32-bit halves: a
/// u128 product there is a compiler-builtins call.
#[inline(always)]
fn mul64(a: u64, b: u64) -> W {
    if cfg!(not(target_family = "wasm")) {
        let p = a as u128 * b as u128;
        return W { hi: (p >> 64) as u64, lo: p as u64 };
    }
    let (a0, a1) = (a & 0xffff_ffff, a >> 32);
    let (b0, b1) = (b & 0xffff_ffff, b >> 32);
    let p00 = a0 * b0;
    let p01 = a0 * b1;
    let p10 = a1 * b0;
    let p11 = a1 * b1;
    let mid = (p00 >> 32) + (p01 & 0xffff_ffff) + (p10 & 0xffff_ffff);
    W { hi: p11 + (p01 >> 32) + (p10 >> 32) + (mid >> 32), lo: (mid << 32) | (p00 & 0xffff_ffff) }
}

/// High 64 bits of signed x signed.
pub fn mulh(a: u64, b: u64) -> u64 {
    let mut hi = mul64(a, b).hi;
    if (a as i64) < 0 {
        hi = hi.wrapping_sub(b);
    }
    if (b as i64) < 0 {
        hi = hi.wrapping_sub(a);
    }
    hi
}

/// x >> n with the bits shifted out folded into bit 0.
pub(crate) fn shr_jam(x: u64, n: u32) -> u64 {
    if n == 0 {
        return x;
    }
    if n >= 64 {
        return (x != 0) as u64;
    }
    (x >> n) | ((x << (64 - n)) != 0) as u64
}

fn shr_jam128(x: W, n: u32) -> W {
    if n == 0 {
        return x;
    }
    if n < 64 {
        let t = 64 - n;
        return W { hi: x.hi >> n, lo: (x.lo >> n) | (x.hi << t) | ((x.lo << t) != 0) as u64 };
    }
    if n < 128 {
        let (lo, lost) = if n == 64 { (x.hi, false) } else { (x.hi >> (n - 64), (x.hi << (128 - n)) != 0) };
        return W { hi: 0, lo: lo | (x.lo != 0 || lost) as u64 };
    }
    W { hi: 0, lo: ((x.hi | x.lo) != 0) as u64 }
}

#[inline(always)]
fn add128(a: W, b: W) -> W {
    let lo = a.lo.wrapping_add(b.lo);
    W { hi: a.hi.wrapping_add(b.hi).wrapping_add((lo < a.lo) as u64), lo }
}
#[inline(always)]
fn sub128(a: W, b: W) -> W {
    W { hi: a.hi.wrapping_sub(b.hi).wrapping_sub((a.lo < b.lo) as u64), lo: a.lo.wrapping_sub(b.lo) }
}
#[inline(always)]
fn lt128(a: W, b: W) -> bool {
    a.hi < b.hi || (a.hi == b.hi && a.lo < b.lo)
}
fn shl128(x: W, n: u32) -> W {
    match n {
        0 => x,
        1..=63 => W { hi: (x.hi << n) | (x.lo >> (64 - n)), lo: x.lo << n },
        64..=127 => W { hi: x.lo << (n - 64), lo: 0 },
        _ => W { hi: 0, lo: 0 },
    }
}

#[inline(always)]
fn round_inc(rm: u32, neg: bool, lsb: u64, rem: u64, half: u64) -> bool {
    match rm {
        RNE => rem > half || (rem == half && lsb & 1 != 0),
        RTZ => false,
        RDN => neg && rem != 0,
        RUP => !neg && rem != 0,
        _ => rem >= half, // RMM
    }
}

#[inline(always)]
fn bit_len(v: u64) -> u32 {
    64 - v.leading_zeros()
}

/// The two's complement neighbour of `r`, rounded to nearest with the error
/// `err`, that makes it round-to-odd: one ulp towards the exact value when
/// its significand is even.
#[inline(always)]
fn to_odd(r: f64, err: f64) -> f64 {
    let bits = r.to_bits();
    if bits & 1 != 0 {
        return r;
    }
    let away = (err > 0.0) == (r > 0.0);
    f64::from_bits(if away { bits.wrapping_add(1) } else { bits.wrapping_sub(1) })
}

/// The rounding error of r = x + y (Knuth's TwoSum).
#[inline(always)]
fn two_sum_err(x: f64, y: f64, r: f64) -> f64 {
    let bv = r - x;
    let av = r - bv;
    (x - av) + (y - bv)
}

/// value = m / 2^62 * 2^e with m in [2^62, 2^63); finite and not zero.
#[derive(Clone, Copy)]
pub(crate) struct Un {
    pub s: bool,
    pub e: i32,
    pub m: u64,
}

// ---- the formats ---------------------------------------------------------------

/// The bits of a floating-point format, zero-extended by `u`.
pub trait Bits: Copy {
    const NBITS: u32;
    const MB: u32;
    const EB: u32 = Self::NBITS - 1 - Self::MB;
    const BIAS: i32 = (1 << (Self::EB - 1)) - 1;
    const EMAXF: u64 = (1 << Self::EB) - 1;
    const SIGN: u64 = 1 << (Self::NBITS - 1);
    const MMASK: u64 = (1 << Self::MB) - 1;
    const INF: u64 = Self::EMAXF << Self::MB;
    const QBIT: u64 = 1 << (Self::MB - 1);
    const QNAN: u64 = Self::INF | Self::QBIT;
    /// Low bits dropped from a 63-bit significand.
    const EXTRA: u32 = 62 - Self::MB;
    const HALF: u64 = 1 << (Self::EXTRA - 1);
    const RMASK: u64 = (1 << Self::EXTRA) - 1;

    fn u(self) -> u64;
    fn of(v: u64) -> Self;
    /// The value as f64 (exact); a half never takes this path.
    fn host(self) -> f64;
    /// f64 rounded to nearest into this format.
    fn of_host(v: f64) -> Self;
    /// a > b, neither a NaN.
    fn gt(a: Self, b: Self) -> bool;
    /// The square root, correctly rounded to nearest.
    fn host_sqrt(self) -> Self;
}

impl Bits for u16 {
    const NBITS: u32 = 16;
    const MB: u32 = 10;
    #[inline(always)]
    fn u(self) -> u64 {
        self as u64
    }
    #[inline(always)]
    fn of(v: u64) -> u16 {
        v as u16
    }
    // Halves go through the integer paths only: f16 arithmetic on wasm is
    // compiler-builtins calls.
    fn host(self) -> f64 {
        unreachable!()
    }
    fn of_host(_: f64) -> u16 {
        unreachable!()
    }
    #[inline(always)]
    fn gt(a: u16, b: u16) -> bool {
        #[inline(always)]
        fn key(x: u16) -> i32 {
            let mag = (x & 0x7fff) as i32;
            if x >> 15 != 0 { -mag } else { mag }
        }
        key(a) > key(b)
    }
    fn host_sqrt(self) -> u16 {
        unreachable!()
    }
}
impl Bits for u32 {
    const NBITS: u32 = 32;
    const MB: u32 = 23;
    #[inline(always)]
    fn u(self) -> u64 {
        self as u64
    }
    #[inline(always)]
    fn of(v: u64) -> u32 {
        v as u32
    }
    #[inline(always)]
    fn host(self) -> f64 {
        f32::from_bits(self) as f64
    }
    #[inline(always)]
    fn of_host(v: f64) -> u32 {
        (v as f32).to_bits()
    }
    #[inline(always)]
    fn gt(a: u32, b: u32) -> bool {
        f32::from_bits(a) > f32::from_bits(b)
    }
    #[inline(always)]
    fn host_sqrt(self) -> u32 {
        core::f32::math::sqrt(f32::from_bits(self)).to_bits()
    }
}
impl Bits for u64 {
    const NBITS: u32 = 64;
    const MB: u32 = 52;
    #[inline(always)]
    fn u(self) -> u64 {
        self
    }
    #[inline(always)]
    fn of(v: u64) -> u64 {
        v
    }
    #[inline(always)]
    fn host(self) -> f64 {
        f64::from_bits(self)
    }
    #[inline(always)]
    fn of_host(v: f64) -> u64 {
        v.to_bits()
    }
    #[inline(always)]
    fn gt(a: u64, b: u64) -> bool {
        f64::from_bits(a) > f64::from_bits(b)
    }
    #[inline(always)]
    fn host_sqrt(self) -> u64 {
        core::f64::math::sqrt(f64::from_bits(self)).to_bits()
    }
}

#[inline(always)]
pub(crate) fn expf<B: Bits>(x: B) -> i32 {
    ((x.u() >> B::MB) & B::EMAXF) as i32
}
#[inline(always)]
pub fn is_nan<B: Bits>(x: B) -> bool {
    x.u() & !B::SIGN > B::INF
}
#[inline(always)]
pub fn is_snan<B: Bits>(x: B) -> bool {
    is_nan(x) && x.u() & B::QBIT == 0
}
#[inline(always)]
pub(crate) fn is_inf<B: Bits>(x: B) -> bool {
    x.u() & !B::SIGN == B::INF
}
#[inline(always)]
pub(crate) fn is_zero<B: Bits>(x: B) -> bool {
    x.u() & !B::SIGN == 0
}
#[inline(always)]
pub(crate) fn neg<B: Bits>(x: B) -> bool {
    x.u() & B::SIGN != 0
}
#[inline(always)]
pub(crate) fn sign_bit<B: Bits>(s: bool) -> u64 {
    if s { B::SIGN } else { 0 }
}
#[inline(always)]
fn rm_zero<B: Bits>(rm: u32) -> B {
    B::of(sign_bit::<B>(rm == RDN))
}
/// Whether a rounded result of this exponent field is certainly normal and
/// not overflowed: the fast paths' range.
#[inline(always)]
fn in_range<B: Bits>(r: B) -> bool {
    let ef = expf(r);
    ef >= 2 && ef < B::EMAXF as i32 - 1
}

#[inline(always)]
pub(crate) fn unpack<B: Bits>(x: B) -> Un {
    let ef = expf(x);
    let m = x.u() & B::MMASK;
    if ef == 0 {
        let k = m.leading_zeros() - 1;
        return Un { s: neg(x), e: 1 - B::BIAS - B::MB as i32 + 62 - k as i32, m: m << k };
    }
    Un { s: neg(x), e: ef - B::BIAS, m: (m | (1 << B::MB)) << B::EXTRA }
}

/// Odd part of the integer significand (finite, not zero).
#[inline(always)]
fn odd_sig<B: Bits>(x: B) -> u64 {
    let mut m = x.u() & B::MMASK;
    if expf(x) != 0 {
        m |= 1 << B::MB;
    }
    m >> (m.trailing_zeros() & 63)
}

fn overflow<B: Bits>(s: bool, rm: u32, fl: &mut u32) -> B {
    *fl |= OF | NX;
    let to_inf = match rm {
        RNE | RMM => true,
        RUP => !s,
        RDN => s,
        _ => false,
    };
    B::of(sign_bit::<B>(s) | if to_inf { B::INF } else { B::INF - 1 })
}

/// Round and pack m/2^62 * 2^e (m normalized, sticky folded into bit 0).
pub fn round_pack<B: Bits>(s: bool, e: i32, m: u64, rm: u32, fl: &mut u32) -> B {
    let sb = sign_bit::<B>(s);
    let mut biased = e + B::BIAS;
    if biased >= 1 {
        let mut q = m >> B::EXTRA;
        let rem = m & B::RMASK;
        q += round_inc(rm, s, q, rem, B::HALF) as u64;
        if q >> (B::MB + 1) != 0 {
            q >>= 1;
            biased += 1;
        }
        if biased >= B::EMAXF as i32 {
            return overflow(s, rm, fl);
        }
        if rem != 0 {
            *fl |= NX;
        }
        return B::of(sb | ((biased as u64) << B::MB) | (q & B::MMASK));
    }
    // Subnormal range. Tininess is detected after rounding: the value is
    // not tiny only if rounding to full precision reaches 2^emin.
    let mut tiny = true;
    if biased == 0 {
        let q = m >> B::EXTRA;
        let inc = round_inc(rm, s, q, m & B::RMASK, B::HALF) as u64;
        tiny = (q + inc) >> (B::MB + 1) == 0;
    }
    let m2 = shr_jam(m, (1 - biased) as u32);
    let mut q = m2 >> B::EXTRA;
    let rem = m2 & B::RMASK;
    q += round_inc(rm, s, q, rem, B::HALF) as u64;
    if rem != 0 {
        *fl |= NX;
        if tiny {
            *fl |= UF;
        }
    }
    B::of(sb | q) // q == 2^MB carries into the exponent
}

#[inline(always)]
fn nan2<B: Bits>(a: B, b: B, fl: &mut u32) -> Option<B> {
    if !is_nan(a) && !is_nan(b) {
        return None;
    }
    if is_snan(a) || is_snan(b) {
        *fl |= NV;
    }
    Some(B::of(B::QNAN))
}
#[inline(always)]
fn invalid<B: Bits>(fl: &mut u32) -> B {
    *fl |= NV;
    B::of(B::QNAN)
}

// ---- add / sub -------------------------------------------------------------------

#[inline(always)]
pub fn add<B: Bits>(a: B, b: B, rm: u32, fl: &mut u32) -> B {
    if rm == RNE && B::NBITS != 16 {
        let (x, y) = (a.host(), b.host());
        let r = x + y;
        let rb = B::of_host(r);
        if in_range(rb) {
            if two_sum_err(x, y, r) != 0.0 || (B::NBITS == 32 && rb.host() != r) {
                *fl |= NX;
            }
            return rb;
        }
    }
    add_slow(a, b, rm, fl)
}

fn add_slow<B: Bits>(a: B, b: B, rm: u32, fl: &mut u32) -> B {
    if let Some(n) = nan2(a, b, fl) {
        return n;
    }
    if is_inf(a) {
        return if is_inf(b) && neg(a) != neg(b) { invalid(fl) } else { a };
    }
    if is_inf(b) {
        return b;
    }
    if is_zero(a) {
        if is_zero(b) {
            return if neg(a) == neg(b) { a } else { rm_zero(rm) };
        }
        return b;
    }
    if is_zero(b) {
        return a;
    }
    let (mut x, mut y) = (unpack(a), unpack(b));
    if y.e > x.e || (y.e == x.e && y.m > x.m) {
        core::mem::swap(&mut x, &mut y);
    }
    let ym = shr_jam(y.m, (x.e - y.e) as u32);
    if x.s == y.s {
        let mut m = x.m + ym;
        let mut e = x.e;
        if m >> 63 != 0 {
            m = (m >> 1) | (m & 1);
            e += 1;
        }
        return round_pack(x.s, e, m, rm, fl);
    }
    let m = x.m - ym;
    if m == 0 {
        return rm_zero(rm);
    }
    let lz = m.leading_zeros() - 1;
    round_pack(x.s, x.e - lz as i32, m << lz, rm, fl)
}

#[inline(always)]
pub fn sub<B: Bits>(a: B, b: B, rm: u32, fl: &mut u32) -> B {
    add(a, B::of(b.u() ^ B::SIGN), rm, fl)
}

// ---- mul -------------------------------------------------------------------------

#[inline(always)]
pub fn mul<B: Bits>(a: B, b: B, rm: u32, fl: &mut u32) -> B {
    if rm == RNE && B::NBITS != 16 {
        let r = a.host() * b.host(); // exact for u32
        let rb = B::of_host(r);
        if in_range(rb) {
            let exact = if B::NBITS == 32 {
                rb.host() == r
            } else {
                // Exact iff the product of the odd significands fits in 53 bits.
                let (oa, ob) = (odd_sig(a), odd_sig(b));
                let n = bit_len(oa) + bit_len(ob);
                n <= B::MB + 1 || (n == B::MB + 2 && oa.wrapping_mul(ob) < (1 << (B::MB + 1)))
            };
            if !exact {
                *fl |= NX;
            }
            return rb;
        }
    }
    mul_slow(a, b, rm, fl)
}

fn mul_slow<B: Bits>(a: B, b: B, rm: u32, fl: &mut u32) -> B {
    if let Some(n) = nan2(a, b, fl) {
        return n;
    }
    let s = neg(a) != neg(b);
    let sb = sign_bit::<B>(s);
    if is_inf(a) || is_inf(b) {
        return if is_zero(a) || is_zero(b) { invalid(fl) } else { B::of(sb | B::INF) };
    }
    if is_zero(a) || is_zero(b) {
        return B::of(sb);
    }
    mul_core(s, unpack(a), unpack(b), rm, fl)
}

fn mul_core<B: Bits>(s: bool, a: Un, b: Un, rm: u32, fl: &mut u32) -> B {
    let p = mul64(a.m, b.m); // [2^124, 2^126)
    let e = a.e + b.e;
    if p.hi >> 61 != 0 {
        round_pack(s, e + 1, (p.hi << 1) | (p.lo >> 63) | ((p.lo << 1) != 0) as u64, rm, fl)
    } else {
        round_pack(s, e, (p.hi << 2) | (p.lo >> 62) | ((p.lo << 2) != 0) as u64, rm, fl)
    }
}

// ---- div -------------------------------------------------------------------------

pub fn div<B: Bits>(a: B, b: B, rm: u32, fl: &mut u32) -> B {
    if rm == RNE && B::NBITS != 16 {
        let (x, y) = (a.host(), b.host());
        let rb = B::of_host(x / y);
        if in_range(rb) {
            let exact = if B::NBITS == 32 {
                rb.host() * y == x // the product is exact in f64
            } else {
                // a/b = (oa/ob) * 2^k is exact iff ob divides oa (ob odd, never 0).
                odd_sig(a).checked_rem(odd_sig(b)) == Some(0)
            };
            if !exact {
                *fl |= NX;
            }
            return rb;
        }
    }
    div_slow(a, b, rm, fl)
}

fn div_slow<B: Bits>(a: B, b: B, rm: u32, fl: &mut u32) -> B {
    if let Some(n) = nan2(a, b, fl) {
        return n;
    }
    let s = neg(a) != neg(b);
    let sb = sign_bit::<B>(s);
    if is_inf(a) {
        return if is_inf(b) { invalid(fl) } else { B::of(sb | B::INF) };
    }
    if is_inf(b) {
        return B::of(sb);
    }
    if is_zero(b) {
        if is_zero(a) {
            return invalid(fl);
        }
        *fl |= DZ;
        return B::of(sb | B::INF);
    }
    if is_zero(a) {
        return B::of(sb);
    }
    let (ua, ub) = (unpack(a), unpack(b));
    let mut e = ua.e - ub.e;
    let mut x = ua.m;
    let d = ub.m;
    if x < d {
        x <<= 1;
        e -= 1;
    }
    let mut q = 1u64;
    let mut r = x - d;
    for _ in 0..62 {
        r <<= 1;
        q <<= 1;
        if r >= d {
            r -= d;
            q |= 1;
        }
    }
    round_pack(s, e, q | (r != 0) as u64, rm, fl)
}

// ---- sqrt ------------------------------------------------------------------------

pub fn sqrt<B: Bits>(a: B, rm: u32, fl: &mut u32) -> B {
    if is_nan(a) {
        return if is_snan(a) { invalid(fl) } else { B::of(B::QNAN) };
    }
    if is_zero(a) {
        return a;
    }
    if neg(a) {
        return invalid(fl);
    }
    if is_inf(a) {
        return a;
    }
    if B::NBITS == 16 {
        // Through f64: its root rounded to nearest never lands on, or
        // crosses, a half or the midpoint of two halves unless it is exact
        // (fpu.zig sqrt16), so rounding it with `rm` is correct.
        let mut exact = 0;
        let x: u64 = from_other(a, RNE, &mut exact);
        return from_other(x.host_sqrt(), rm, fl);
    }
    let rb = a.host_sqrt(); // correctly rounded (RNE), always normal
    let o = odd_sig(rb);
    if bit_len(o) <= (B::MB + 2) / 2 && o.wrapping_mul(o) == odd_sig(a) {
        return rb;
    }
    *fl |= NX;
    if rm == RNE || rm == RMM {
        return rb; // sqrt never lands on a tie
    }
    // Directed rounding: find which side of sqrt(a) the RNE result is on by
    // comparing rb^2 with a exactly.
    let (ur, ua) = (unpack(rb), unpack(a));
    let p = mul64(ur.m, ur.m); // rb^2 = p / 2^124 * 2^(2 e_r)
    let k = ua.e - 2 * ur.e; // a = (m_a << 62) / 2^124 * 2^(2 e_r + k)
    let above = lt128(shl128(W { hi: 0, lo: ua.m }, (62 + k) as u32), p);
    // RUP, else RTZ or RDN (the result is positive); no branch on `above`,
    // which is random.
    B::of(if rm == RUP { rb.u() + !above as u64 } else { rb.u() - above as u64 })
}

// ---- fused multiply-add: a*b + c ---------------------------------------------------

pub fn fma<B: Bits>(a: B, b: B, c: B, rm: u32, fl: &mut u32) -> B {
    let inf_zero = (is_inf(a) && is_zero(b)) || (is_zero(a) && is_inf(b));
    if is_nan(a) || is_nan(b) || is_nan(c) {
        if is_snan(a) || is_snan(b) || is_snan(c) || inf_zero {
            *fl |= NV;
        }
        return B::of(B::QNAN);
    }
    if inf_zero {
        return invalid(fl);
    }
    let ps = neg(a) != neg(b);
    if is_inf(a) || is_inf(b) {
        return if is_inf(c) && neg(c) != ps { invalid(fl) } else { B::of(sign_bit::<B>(ps) | B::INF) };
    }
    if is_inf(c) {
        return c;
    }
    if is_zero(a) || is_zero(b) {
        if is_zero(c) {
            return if neg(c) == ps { c } else { rm_zero(rm) };
        }
        return c;
    }
    if rm == RNE {
        let fast = match B::NBITS {
            32 => fma32_fast(a, b, c, fl),
            64 => fma64_fast(a, b, c, fl),
            _ => None,
        };
        if let Some(r) = fast {
            return r;
        }
    }
    fma_slow(a, b, c, rm, fl)
}

/// The integer path for finite a and b that are not zero (c finite).
fn fma_slow<B: Bits>(a: B, b: B, c: B, rm: u32, fl: &mut u32) -> B {
    let ps = neg(a) != neg(b);
    let (ua, ub) = (unpack(a), unpack(b));
    if is_zero(c) {
        return mul_core(ps, ua, ub, rm, fl);
    }
    let uc = unpack(c);
    let mut p = mul64(ua.m, ub.m); // p / 2^124 * 2^(ea+eb)
    let mut cc = W { hi: uc.m >> 2, lo: uc.m << 62 }; // cc / 2^124 * 2^ec
    let ep = ua.e + ub.e;
    let e = if ep >= uc.e {
        cc = shr_jam128(cc, (ep - uc.e) as u32);
        ep
    } else {
        p = shr_jam128(p, (uc.e - ep) as u32);
        uc.e
    };
    let (s, sum) = if ps == uc.s {
        (ps, add128(p, cc))
    } else if lt128(p, cc) {
        (uc.s, sub128(cc, p))
    } else {
        let d = sub128(p, cc);
        if d.hi == 0 && d.lo == 0 {
            return rm_zero(rm);
        }
        (ps, d)
    };
    let lead = if sum.hi != 0 { 127 - sum.hi.leading_zeros() as i32 } else { 63 - sum.lo.leading_zeros() as i32 };
    let m = if lead >= 62 { shr_jam128(sum, (lead - 62) as u32).lo } else { sum.lo << (62 - lead) };
    round_pack(s, e + lead - 124, m, rm, fl)
}

/// f64 in RNE with host operations (Boldo and Melquiond's emulated FMA; the
/// proof and the ranges are at fpu.zig's fma64Fast). None: the integer path.
fn fma64_fast<B: Bits>(a: B, b: B, c: B, fl: &mut u32) -> Option<B> {
    let (xa, xb, xc) = (expf(a), expf(b), expf(c));
    if xa == 0 || xb == 0 || xc == 0 {
        return None;
    }
    if xa > 1023 + 990 || xb > 1023 + 990 || xc > 1023 + 1000 || xa < 1023 - 990 || xb < 1023 - 990 {
        return None;
    }
    let pe = (xa - 1023) + (xb - 1023);
    if !(-900..=1000).contains(&pe) {
        return None;
    }
    let (x, y, z) = (a.host(), b.host(), c.host());
    // Dekker TwoProduct (Veltkamp split with 2^27 + 1)
    let p = x * y;
    let tx = 134217729.0 * x;
    let xh = tx - (tx - x);
    let xl = x - xh;
    let ty = 134217729.0 * y;
    let yh = ty - (ty - y);
    let yl = y - yh;
    let pl = ((xh * yh - p) + xh * yl + xl * yh) + xl * yl;
    let sh = z + p;
    let sl = two_sum_err(z, p, sh);
    // v = RO(sl + pl)
    let mut u = sl + pl;
    let ue = two_sum_err(sl, pl, u);
    if ue != 0.0 {
        let ef = expf(u.to_bits());
        if ef == 0 || ef == <u64 as Bits>::EMAXF as i32 {
            return None;
        }
        u = to_odd(u, ue);
    }
    let r = sh + u;
    let rb = B::of_host(r);
    if !in_range(rb) {
        return None;
    }
    if ue != 0.0 || two_sum_err(sh, u, r) != 0.0 {
        *fl |= NX;
    }
    Some(rb)
}

/// f32 in RNE through f64: the product is exact; the sum is made round to
/// odd, so the final rounding to f32 is correct.
fn fma32_fast<B: Bits>(a: B, b: B, c: B, fl: &mut u32) -> Option<B> {
    let p = a.host() * b.host();
    let y = c.host();
    let mut r = p + y;
    let err = two_sum_err(p, y, r);
    if err != 0.0 {
        r = to_odd(r, err); // r is not zero: err != 0
    }
    let rb = B::of_host(r);
    if !in_range(rb) {
        return None;
    }
    if err != 0.0 || rb.host() != r {
        *fl |= NX;
    }
    Some(rb)
}

// ---- compare / min / max / classify --------------------------------------------------

pub fn eq<B: Bits>(a: B, b: B, fl: &mut u32) -> bool {
    nan2(a, b, fl).is_none() && !B::gt(a, b) && !B::gt(b, a)
}
pub fn lt<B: Bits>(a: B, b: B, fl: &mut u32) -> bool {
    if is_nan(a) || is_nan(b) {
        *fl |= NV;
        return false;
    }
    B::gt(b, a)
}
pub fn le<B: Bits>(a: B, b: B, fl: &mut u32) -> bool {
    if is_nan(a) || is_nan(b) {
        *fl |= NV;
        return false;
    }
    !B::gt(a, b)
}
/// The number of a NaN and a number (or the canonical NaN), else None.
#[inline(always)]
fn num2<B: Bits>(a: B, b: B, fl: &mut u32) -> Option<B> {
    if is_snan(a) || is_snan(b) {
        *fl |= NV;
    }
    match (is_nan(a), is_nan(b)) {
        (true, true) => Some(B::of(B::QNAN)),
        (true, false) => Some(b),
        (false, true) => Some(a),
        _ => None,
    }
}
pub fn min<B: Bits>(a: B, b: B, fl: &mut u32) -> B {
    if let Some(n) = num2(a, b, fl) {
        return n;
    }
    if B::gt(b, a) {
        return a;
    }
    if B::gt(a, b) {
        return b;
    }
    B::of(a.u() | b.u()) // equal: -0 wins
}
pub fn max<B: Bits>(a: B, b: B, fl: &mut u32) -> B {
    if let Some(n) = num2(a, b, fl) {
        return n;
    }
    if B::gt(a, b) {
        return a;
    }
    if B::gt(b, a) {
        return b;
    }
    B::of(a.u() & b.u()) // equal: +0 wins
}

/// Round to an integral value in this format with `rm`. A NaN gives the
/// canonical NaN (NV if signalling), infinities and zeros stay as they are,
/// a result of zero keeps the sign. NX only with `nx`, when the value changes.
pub fn round_int<B: Bits>(a: B, rm: u32, nx: bool, fl: &mut u32) -> B {
    if is_nan(a) {
        return if is_snan(a) { invalid(fl) } else { B::of(B::QNAN) };
    }
    let ef = expf(a);
    let mb = B::MB as i32;
    if ef >= B::BIAS + mb || is_zero(a) {
        return a; // integral (or infinite) already
    }
    let s = neg(a);
    let sig = (a.u() & B::MMASK) | if ef == 0 { 0 } else { 1 << B::MB };
    // a = sig * 2^-sh, sh >= 1
    let sh = mb - if ef == 0 { 1 - B::BIAS } else { ef - B::BIAS };
    // sh >= 64: a tiny value that is not zero, below one half
    let (int, rem, half) = if sh < 64 { (sig >> sh, sig & ((1 << sh) - 1), 1 << (sh - 1)) } else { (0, 1, 2) };
    let mag = int + round_inc(rm, s, int, rem, half) as u64;
    if nx && rem != 0 {
        *fl |= NX;
    }
    if mag == 0 {
        return B::of(sign_bit::<B>(s));
    }
    let mut exact = 0;
    from_int(s, mag, RNE, &mut exact) // mag <= 2^MB: exact
}

pub fn classify<B: Bits>(a: B) -> u64 {
    let s = neg(a);
    let bit = if is_nan(a) {
        if is_snan(a) { 8 } else { 9 }
    } else if is_inf(a) {
        if s { 0 } else { 7 }
    } else if is_zero(a) {
        if s { 3 } else { 4 }
    } else if expf(a) == 0 {
        if s { 2 } else { 5 }
    } else if s {
        1
    } else {
        6
    };
    1 << bit
}

// ---- conversions ---------------------------------------------------------------------

/// To an N-bit (32 or 64) integer, sign-extended to 64 bits; out of range
/// saturates with NV.
pub fn to_int<B: Bits, const SIGNED: bool, const N: u32>(a: B, rm: u32, fl: &mut u32) -> u64 {
    let maxv: u64 = if SIGNED { (1 << (N - 1)) - 1 } else { u64::MAX >> (64 - N) };
    let minv: u64 = if SIGNED { (1u64 << (N - 1)).wrapping_neg() } else { 0 };
    let ext = |v: u64| if N == 32 { v as u32 as i32 as i64 as u64 } else { v };
    let s = neg(a);
    if is_nan(a) {
        *fl |= NV;
        return ext(maxv);
    }
    if is_zero(a) {
        return 0;
    }
    let sat = ext(if s { minv } else { maxv });
    let u = if is_inf(a) { Un { s, e: 64, m: 0 } } else { unpack(a) };
    if u.e > 63 {
        *fl |= NV;
        return sat;
    }
    let (int, rem, half) = if u.e >= 62 {
        (u.m << (u.e - 62), 0, 1)
    } else if u.e >= -1 {
        let sh = 62 - u.e;
        (u.m >> sh, u.m & ((1 << sh) - 1), 1 << (sh - 1))
    } else {
        (0, 1, 2)
    };
    let mag = int + round_inc(rm, s, int, rem, half) as u64;
    let limit = if SIGNED { maxv + s as u64 } else if s { 0 } else { maxv };
    if mag > limit {
        *fl |= NV;
        return sat;
    }
    if rem != 0 {
        *fl |= NX;
    }
    ext(if s { mag.wrapping_neg() } else { mag })
}

/// From a sign and a magnitude.
pub fn from_int<B: Bits>(s: bool, mag: u64, rm: u32, fl: &mut u32) -> B {
    if mag == 0 {
        return B::of(0);
    }
    let lz = mag.leading_zeros();
    if lz == 0 {
        return round_pack(s, 63, shr_jam(mag, 1), rm, fl);
    }
    round_pack(s, 63 - lz as i32, mag << (lz - 1), rm, fl)
}

/// From another format.
pub fn from_other<A: Bits, B: Bits>(a: A, rm: u32, fl: &mut u32) -> B {
    if is_nan(a) {
        return if is_snan(a) { invalid(fl) } else { B::of(B::QNAN) };
    }
    let sb = sign_bit::<B>(neg(a));
    if is_inf(a) {
        return B::of(sb | B::INF);
    }
    if is_zero(a) {
        return B::of(sb);
    }
    let u = unpack(a);
    round_pack(u.s, u.e, u.m, rm, fl)
}
