// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Copyright (C) 2026 The rekernel authors
//! kwemu's floating point in Rust: `fpu` (src/cpu/fpu.zig) and, with the
//! Arm rules on top, `fparith` (src/a64/fparith.zig). The Zig files stay the
//! ones the kernel uses; rust/fuzz.sh compares the two bit for bit.
#![no_std]
#![feature(core_float_math)]

pub mod fparith;
pub mod fpu;
