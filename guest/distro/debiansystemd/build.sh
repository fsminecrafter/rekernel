#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 The rekernel authors
# The Debian image with systemd as PID 1: vendor/build/distro/
# debiansystemd.erofs and .ext4. It is distro/debian's build with
# KW_DEBIAN_INIT=systemd: the same tarball, lists, packages and files, but
# systemd-sysv instead of sysv-rc and kw-init, the units in rootfs/ here,
# and its own boot-files and warm-files. The name has no hyphen because a
# distro's name is [a-z0-9]+ (js/core/distro.ts).
set -euo pipefail

export KW_DEBIAN_INIT=systemd
exec "$(dirname "$0")/../debian/build.sh"
