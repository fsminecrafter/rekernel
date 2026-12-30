// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (C) 2026 The rekernel authors
//! Wasm SIMD128 pixel conversions for camera-pixels.ts and va.ts (BT.601 and
//! BT.709): the port of js/core/camera-simd.zig, with its exports. Offsets
//! are into the host's memory, which the module imports; the host keeps them
//! and the sizes within it.
#![no_std]
#![allow(clippy::too_many_arguments, clippy::missing_safety_doc)]
use core::arch::wasm32::*;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unreachable()
}

#[inline(always)]
unsafe fn load(p: *const u8) -> v128 {
    unsafe { v128_load(p as *const v128) }
}
#[inline(always)]
unsafe fn store(p: *mut u8, v: v128) {
    unsafe { v128_store(p as *mut v128, v) }
}
#[inline(always)]
unsafe fn at(p: *const u8, i: u32) -> i32 {
    unsafe { *p.add(i as usize) as i32 }
}
#[inline(always)]
unsafe fn put(p: *mut u8, i: u32, v: i32) {
    unsafe { *p.add(i as usize) = v as u8 }
}
#[inline(always)]
unsafe fn src(p: *const u8, i: u32) -> *const u8 {
    unsafe { p.add(i as usize) }
}
#[inline(always)]
unsafe fn dst(p: *mut u8, i: u32) -> *mut u8 {
    unsafe { p.add(i as usize) }
}

#[inline(always)]
fn zip_lo(a: v128, b: v128) -> v128 {
    i8x16_shuffle::<0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23>(a, b)
}
#[inline(always)]
fn zip_hi(a: v128, b: v128) -> v128 {
    i8x16_shuffle::<8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31>(a, b)
}
/// The low bytes of the 16-bit lanes of a, then of b.
#[inline(always)]
fn low_bytes(a: v128, b: v128) -> v128 {
    i8x16_shuffle::<0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30>(a, b)
}
#[inline(always)]
fn high_bytes(a: v128, b: v128) -> v128 {
    i8x16_shuffle::<1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31>(a, b)
}
#[inline(always)]
fn even16(a: v128, b: v128) -> v128 {
    i16x8_shuffle::<0, 2, 4, 6, 8, 10, 12, 14>(a, b)
}
#[inline(always)]
fn odd16(a: v128, b: v128) -> v128 {
    i16x8_shuffle::<1, 3, 5, 7, 9, 11, 13, 15>(a, b)
}

/// Eight pixels' channels in 16-bit lanes.
#[derive(Clone, Copy)]
struct Rgb {
    r: v128,
    g: v128,
    b: v128,
}
#[inline(always)]
unsafe fn load_rgba8(p: *const u8) -> Rgb {
    let (a, b) = unsafe { (load(p), load(p.add(16))) };
    let mask = u16x8_splat(255);
    let rb_lo = v128_and(a, mask);
    let rb_hi = v128_and(b, mask);
    Rgb { r: even16(rb_lo, rb_hi), g: even16(u16x8_shr(a, 8), u16x8_shr(b, 8)), b: odd16(rb_lo, rb_hi) }
}
impl Rgb {
    #[inline(always)]
    fn map2(self, o: Rgb, f: impl Fn(v128, v128) -> v128) -> Rgb {
        Rgb { r: f(self.r, o.r), g: f(self.g, o.g), b: f(self.b, o.b) }
    }
}

/// Fixed-point coefficients (Q8) of Y, Cb and Cr.
#[derive(Clone, Copy)]
struct Coef {
    y: [i16; 3],
    u: [i16; 3],
    v: [i16; 3],
}
const BT601: Coef = Coef { y: [66, 129, 25], u: [-38, -74, 112], v: [112, -94, -18] };
const BT709: Coef = Coef { y: [47, 157, 16], u: [-26, -87, 112], v: [112, -102, -10] };

#[inline(always)]
fn dot(p: Rgb, c: [i16; 3]) -> v128 {
    let s = i16x8_add(i16x8_mul(p.r, i16x8_splat(c[0])), i16x8_mul(p.g, i16x8_splat(c[1])));
    i16x8_add(i16x8_add(s, i16x8_mul(p.b, i16x8_splat(c[2]))), i16x8_splat(128))
}
#[inline(always)]
fn luma(p: Rgb, c: &Coef) -> v128 {
    u16x8_add(u16x8_shr(dot(p, c.y), 8), u16x8_splat(16))
}
#[inline(always)]
fn chroma(p: Rgb, c: [i16; 3]) -> v128 {
    i16x8_add(i16x8_shr(dot(p, c), 8), i16x8_splat(128))
}
#[inline(always)]
fn luma1(r: i32, g: i32, b: i32, c: &Coef) -> i32 {
    ((c.y[0] as i32 * r + c.y[1] as i32 * g + c.y[2] as i32 * b + 128) >> 8) + 16
}
#[inline(always)]
fn chroma1(r: i32, g: i32, b: i32, c: [i16; 3]) -> i32 {
    ((c[0] as i32 * r + c[1] as i32 * g + c[2] as i32 * b + 128) >> 8) + 128
}
#[inline(always)]
unsafe fn pixel(p: *const u8, x: u32) -> [i32; 3] {
    unsafe { [at(p, x * 4), at(p, x * 4 + 1), at(p, x * 4 + 2)] }
}

/// Convert `rows` (even) of RGBA (width x 4 bytes/row, width even) into I420 (planar != 0) or NV12 (planar == 0).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rgba_to_420(in_off: u32, y_off: u32, u_off: u32, v_off: u32, width: u32, rows: u32, planar: u32) {
    let c = &BT601;
    let w4 = width * 4;
    let cw = width >> 1;
    let planar = planar != 0;
    let mut row = 0;
    while row < rows {
        unsafe {
            let src0 = (in_off + row * w4) as *const u8;
            let src1 = (in_off + (row + 1) * w4) as *const u8;
            let y0 = (y_off + row * width) as *mut u8;
            let y1 = (y_off + (row + 1) * width) as *mut u8;
            let crow = row >> 1;
            let du = (u_off + crow * if planar { cw } else { width }) as *mut u8;
            let dv = (v_off + crow * cw) as *mut u8;
            let mut x = 0;
            while x + 16 <= width {
                let a0 = load_rgba8(src(src0, x * 4));
                let b0 = load_rgba8(src(src0, x * 4 + 32));
                let a1 = load_rgba8(src(src1, x * 4));
                let b1 = load_rgba8(src(src1, x * 4 + 32));
                store(dst(y0, x), low_bytes(luma(a0, c), luma(b0, c)));
                store(dst(y1, x), low_bytes(luma(a1, c), luma(b1, c)));
                let (a, b) = (a0.map2(a1, |p, q| i16x8_add(p, q)), b0.map2(b1, |p, q| i16x8_add(p, q)));
                let m = a.map2(b, |p, q| u16x8_shr(i16x8_add(i16x8_add(even16(p, q), odd16(p, q)), i16x8_splat(2)), 2));
                let uv = low_bytes(chroma(m, c.u), chroma(m, c.v));
                if planar {
                    v128_store64_lane::<0>(uv, dst(du, x >> 1) as *mut u64);
                    v128_store64_lane::<1>(uv, dst(dv, x >> 1) as *mut u64);
                } else {
                    store(dst(du, x), i8x16_shuffle::<0, 8, 1, 9, 2, 10, 3, 11, 4, 12, 5, 13, 6, 14, 7, 15>(uv, uv));
                }
                x += 16;
            }
            while x < width {
                let p = [pixel(src0, x), pixel(src0, x + 1), pixel(src1, x), pixel(src1, x + 1)];
                let y = |i: usize| luma1(p[i][0], p[i][1], p[i][2], c);
                put(y0, x, y(0));
                put(y0, x + 1, y(1));
                put(y1, x, y(2));
                put(y1, x + 1, y(3));
                let m = |k: usize| (p[0][k] + p[1][k] + p[2][k] + p[3][k] + 2) >> 2;
                let (u, v) = (chroma1(m(0), m(1), m(2), c.u), chroma1(m(0), m(1), m(2), c.v));
                if planar {
                    put(du, x >> 1, u);
                    put(dv, x >> 1, v);
                } else {
                    put(du, x, u);
                    put(du, x + 1, v);
                }
                x += 2;
            }
        }
        row += 2;
    }
}

/// Convert `rows` of RGBA (width x 4 bytes/row, width even) into packed YUYV (width x 2 bytes/row).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rgba_to_yuyv(in_off: u32, out_off: u32, width: u32, rows: u32) {
    let c = &BT601;
    for row in 0..rows {
        unsafe {
            let s = (in_off + row * width * 4) as *const u8;
            let d = (out_off + row * width * 2) as *mut u8;
            let mut x = 0;
            while x + 16 <= width {
                let a = load_rgba8(src(s, x * 4));
                let b = load_rgba8(src(s, x * 4 + 32));
                let y = low_bytes(luma(a, c), luma(b, c));
                let m = a.map2(b, |p, q| {
                    let sums = i16x8_narrow_i32x4(u32x4_extadd_pairwise_u16x8(p), u32x4_extadd_pairwise_u16x8(q));
                    u16x8_shr(sums, 1)
                });
                let uv = low_bytes(chroma(m, c.u), chroma(m, c.v));
                let uv = i8x16_shuffle::<0, 8, 1, 9, 2, 10, 3, 11, 4, 12, 5, 13, 6, 14, 7, 15>(uv, uv);
                store(dst(d, x * 2), zip_lo(y, uv));
                store(dst(d, x * 2 + 16), zip_hi(y, uv));
                x += 16;
            }
            while x < width {
                let (p, q) = (pixel(s, x), pixel(s, x + 1));
                let m = |k: usize| (p[k] + q[k]) >> 1;
                let o = x * 2;
                put(d, o, luma1(p[0], p[1], p[2], c));
                put(d, o + 1, chroma1(m(0), m(1), m(2), c.u));
                put(d, o + 2, luma1(q[0], q[1], q[2], c));
                put(d, o + 3, chroma1(m(0), m(1), m(2), c.v));
                x += 2;
            }
        }
    }
}

/// Interleave `count` bytes of U and `count` bytes of V into `2 * count` bytes [U0, V0, ...].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn interleave_uv(u_off: u32, v_off: u32, out_off: u32, count: u32) {
    let (u, v, d) = (u_off as *const u8, v_off as *const u8, out_off as *mut u8);
    let mut i = 0;
    unsafe {
        while i + 16 <= count {
            let (a, b) = (load(src(u, i)), load(src(v, i)));
            store(dst(d, i * 2), zip_lo(a, b));
            store(dst(d, i * 2 + 16), zip_hi(a, b));
            i += 16;
        }
        while i < count {
            put(d, i * 2, at(u, i));
            put(d, i * 2 + 1, at(v, i));
            i += 1;
        }
    }
}

/// Deinterleave `2 * count` bytes [U0, V0, ...] into `count` bytes of U and `count` bytes of V.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn deinterleave_uv(in_off: u32, u_off: u32, v_off: u32, count: u32) {
    let (s, u, v) = (in_off as *const u8, u_off as *mut u8, v_off as *mut u8);
    let mut i = 0;
    unsafe {
        while i + 16 <= count {
            let (a, b) = (load(src(s, i * 2)), load(src(s, i * 2 + 16)));
            store(dst(u, i), low_bytes(a, b));
            store(dst(v, i), high_bytes(a, b));
            i += 16;
        }
        while i < count {
            put(u, i, at(s, i * 2));
            put(v, i, at(s, i * 2 + 1));
            i += 1;
        }
    }
}

/// Pack one row of Y (`width` bytes, even) and chroma (planar U/V if is_nv12 == 0, else interleaved UV at u_off) into YUYV (`2 * width` bytes).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yuv420_to_yuyv_row(y_off: u32, u_off: u32, v_off: u32, out_off: u32, width: u32, is_nv12: u32) {
    let (y, u, v, d) = (y_off as *const u8, u_off as *const u8, v_off as *const u8, out_off as *mut u8);
    let nv12 = is_nv12 != 0;
    let mut x = 0;
    unsafe {
        while x + 16 <= width {
            let ys = load(src(y, x));
            let uv = if nv12 {
                load(src(u, x))
            } else {
                zip_lo(v128_load64_zero(src(u, x >> 1) as *const u64), v128_load64_zero(src(v, x >> 1) as *const u64))
            };
            store(dst(d, x * 2), zip_lo(ys, uv));
            store(dst(d, x * 2 + 16), zip_hi(ys, uv));
            x += 16;
        }
        while x < width {
            let o = x * 2;
            let (cu, cv) = if nv12 { (at(u, x), at(u, x + 1)) } else { (at(u, x >> 1), at(v, x >> 1)) };
            put(d, o, at(y, x));
            put(d, o + 1, cu);
            put(d, o + 2, at(y, x + 1));
            put(d, o + 3, cv);
            x += 2;
        }
    }
}

/// Convert `rows` of tightly packed RGBA (width * 4 bytes/row) into tightly packed
/// Y (width bytes/row) and point-sampled NV12 UV (even rows, even columns; ((width + 1) >> 1) * 2 bytes/row),
/// bit-for-bit identical to va.ts frameToNv12() for BT.601 (bt709 == 0) and BT.709 (bt709 != 0).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rgba_to_nv12_va(in_off: u32, y_off: u32, uv_off: u32, width: u32, rows: u32, bt709: u32) {
    let c = if bt709 != 0 { BT709 } else { BT601 };
    let uv_stride = ((width + 1) >> 1) * 2;
    for row in 0..rows {
        let even = row & 1 == 0;
        unsafe {
            let s = (in_off + row * width * 4) as *const u8;
            let dy = (y_off + row * width) as *mut u8;
            let duv = (uv_off + (row >> 1) * uv_stride) as *mut u8;
            let mut x = 0;
            while x + 16 <= width {
                let a = load_rgba8(src(s, x * 4));
                let b = load_rgba8(src(s, x * 4 + 32));
                store(dst(dy, x), low_bytes(luma(a, &c), luma(b, &c)));
                if even {
                    let e = a.map2(b, |p, q| even16(p, q));
                    let uv = low_bytes(chroma(e, c.u), chroma(e, c.v));
                    store(dst(duv, x), i8x16_shuffle::<0, 8, 1, 9, 2, 10, 3, 11, 4, 12, 5, 13, 6, 14, 7, 15>(uv, uv));
                }
                x += 16;
            }
            while x < width {
                let [r, g, b] = pixel(s, x);
                put(dy, x, luma1(r, g, b, &c));
                if even && x & 1 == 0 {
                    put(duv, x, chroma1(r, g, b, c.u));
                    put(duv, x + 1, chroma1(r, g, b, c.v));
                }
                x += 1;
            }
        }
    }
}

/// Convert `rows` of tightly packed NV12 (`count` pixels/row; Y at y_off,
/// interleaved CbCr at uv_off with stride `((count + 1) & ~1)`) to tightly
/// packed BGRX (B, G, R, 255) at out_off using Q20 fixed-point coefficients.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn nv12_to_bgrx(
    y_off: u32,
    uv_off: u32,
    out_off: u32,
    count: u32,
    rows: u32,
    cy: i32,
    y_bias: i32,
    cbu: i32,
    cgu: i32,
    cgv: i32,
    crv: i32,
) {
    let uv_stride = (count + 1) & !1;
    let zero = i32x4_splat(0);
    let clamp = |v: v128| i32x4_max(i32x4_min(i32x4_shr(v, 20), i32x4_splat(255)), i32x4_splat(0));
    let sat = |v: i32| (v >> 20).clamp(0, 255);
    for row in 0..rows {
        unsafe {
            let yp = (y_off + row * count) as *const u8;
            let uvp = (uv_off + (row >> 1) * uv_stride) as *const u8;
            let d = (out_off + row * count * 4) as *mut u8;
            let mut x = 0;
            while x + 16 <= count {
                let ys = load(src(yp, x));
                let cs = load(src(uvp, x));
                macro_rules! four {
                    ($($o:literal)*) => {$({
                        const O: usize = $o;
                        let y = i8x16_shuffle::<O, 16, 16, 16, { O + 1 }, 16, 16, 16, { O + 2 }, 16, 16, 16, { O + 3 }, 16, 16, 16>(ys, zero);
                        let cb = i8x16_shuffle::<O, 16, 16, 16, O, 16, 16, 16, { O + 2 }, 16, 16, 16, { O + 2 }, 16, 16, 16>(cs, zero);
                        let cr = i8x16_shuffle::<{ O + 1 }, 16, 16, 16, { O + 1 }, 16, 16, 16, { O + 3 }, 16, 16, 16, { O + 3 }, 16, 16, 16>(cs, zero);
                        let cb = i32x4_sub(cb, i32x4_splat(128));
                        let cr = i32x4_sub(cr, i32x4_splat(128));
                        let yy = i32x4_add(i32x4_mul(y, i32x4_splat(cy)), i32x4_splat(y_bias));
                        let b = clamp(i32x4_add(yy, i32x4_mul(cb, i32x4_splat(cbu))));
                        let g = clamp(i32x4_sub(i32x4_sub(yy, i32x4_mul(cb, i32x4_splat(cgu))), i32x4_mul(cr, i32x4_splat(cgv))));
                        let r = clamp(i32x4_add(yy, i32x4_mul(cr, i32x4_splat(crv))));
                        let bg = v128_or(b, i32x4_shl(g, 8));
                        let ra = v128_or(i32x4_shl(r, 16), i32x4_splat(0xff00_0000u32 as i32));
                        store(dst(d, (x + O as u32) * 4), v128_or(bg, ra));
                    })*};
                }
                four!(0 4 8 12);
                x += 16;
            }
            while x < count {
                let ci = x & !1;
                let yy = at(yp, x).wrapping_mul(cy).wrapping_add(y_bias);
                let (u, v) = (at(uvp, ci) - 128, at(uvp, ci + 1) - 128);
                let o = x * 4;
                put(d, o, sat(yy + u * cbu));
                put(d, o + 1, sat(yy - u * cgu - v * cgv));
                put(d, o + 2, sat(yy + v * crv));
                put(d, o + 3, 255);
                x += 1;
            }
        }
    }
}
