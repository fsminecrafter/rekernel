// SPDX-License-Identifier: MIT
// Copyright (C) 2026 mizchi
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (C) 2026 The rekernel authors
//! The SDK's Wasm SIMD helpers (js/core/simd.ts): the port of
//! js/core/simd.zig. The host copies its input into scratch, calls one
//! function, and reads any output back from scratch.
#![no_std]
use core::arch::wasm32::*;

const SIZE: usize = 65536;
#[repr(align(16))]
struct Scratch(core::cell::UnsafeCell<[u8; SIZE]>);
// One thread: the module has no shared memory.
unsafe impl Sync for Scratch {}
static SCRATCH: Scratch = Scratch(core::cell::UnsafeCell::new([0; SIZE]));

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unreachable()
}

#[unsafe(no_mangle)]
pub extern "C" fn scratchOffset() -> usize {
    SCRATCH.0.get() as usize
}

/// 1 when the first `length` bytes are all zero; `length` is whole 64-byte groups.
#[unsafe(no_mangle)]
pub extern "C" fn isZero(length: usize) -> u32 {
    if length > SIZE || length % 64 != 0 {
        return 0;
    }
    let p = SCRATCH.0.get() as *const v128;
    for i in 0..length / 64 {
        let any = unsafe {
            let g = p.add(i * 4);
            v128_or(v128_or(*g, *g.add(1)), v128_or(*g.add(2), *g.add(3)))
        };
        if v128_any_true(any) {
            return 0;
        }
    }
    1
}

/// Swap red and blue in place. alpha_mask is 0xff000000 for XRGB and 0 for ARGB.
#[unsafe(no_mangle)]
pub extern "C" fn rgba(length: usize, alpha_mask: u32) {
    if length > SIZE || length % 16 != 0 {
        return;
    }
    let alpha = u32x4_splat(alpha_mask);
    let p = SCRATCH.0.get() as *mut v128;
    for i in 0..length / 16 {
        unsafe {
            let v = *p.add(i);
            *p.add(i) = v128_or(i8x16_shuffle::<2, 1, 0, 3, 6, 5, 4, 7, 10, 9, 8, 11, 14, 13, 12, 15>(v, v), alpha);
        }
    }
}

/// The sum of the big-endian 16-bit words of an Internet checksum, unfolded;
/// an odd last byte is padded with zero.
#[unsafe(no_mangle)]
pub extern "C" fn sum16(length: usize) -> u32 {
    // One IPv4 packet's length fits in a 16-bit field, and its sum in u32.
    if length > 65535 {
        return 0;
    }
    let p = SCRATCH.0.get() as *const u8;
    let mut accum = u32x4_splat(0);
    let whole = length / 16;
    for i in 0..whole {
        let v = unsafe { *(p as *const v128).add(i) };
        let network = v128_or(u16x8_shl(v, 8), u16x8_shr(v, 8));
        accum = u32x4_add(accum, u32x4_extadd_pairwise_u16x8(network));
    }
    let mut sum = u32x4_extract_lane::<0>(accum)
        .wrapping_add(u32x4_extract_lane::<1>(accum))
        .wrapping_add(u32x4_extract_lane::<2>(accum))
        .wrapping_add(u32x4_extract_lane::<3>(accum));
    let mut i = whole * 16;
    let at = |i: usize| unsafe { *p.add(i) } as u32;
    while i + 1 < length {
        sum += (at(i) << 8) | at(i + 1);
        i += 2;
    }
    if i < length {
        sum += at(i) << 8;
    }
    sum
}
