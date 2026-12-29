#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 The rekernel authors
"""Draws the rekernel logo and everything made from it (needs Pillow).

    python3 assets/logo.py

The mark is a 32x32 pixel map (mark(), below): a kernel with a prompt on it
inside a "re" arrow. Writes assets/logo.svg, assets/logo-wordmark.svg and the
page's icons in web/public/ (icon-192, icon-512, icon-maskable-512,
apple-touch-icon), each scaled from the same pixels by a whole number.
web/public/og.png is a rendering of assets/og.html (its header says how).
"""
import math
import os

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(HERE, "..", "web", "public")

BORDER, BG = "#1f6f78", "#0b1218"
TEAL, TEAL_HI, TEAL_LO = "#2fd6c3", "#a5fff0", "#17978f"
CORAL, CORAL_HI, CORAL_LO, EDGE = "#f2643f", "#ffab7a", "#c8432f", "#5e1f22"
INK, TIP = "#fffaf0", "#ffe3b8"

# The kernel: as of corn: O outline, B body, H highlight, S shade, T the
# pale tip, P the prompt.
KERNEL = """
...OOOOOOOO...
..OHHHBBBBBO..
.OHHBBBBBBBBO.
.OHBBBBBBBBBO.
.OBPBBBBBBBSO.
.OBBPBBBBBBSO.
.OBBBPBBBBBSO.
.OBBPBBBBBBSO.
.OBPBBPPPPSSO.
..OBBBBBBSSO..
..OSBBBBBSSO..
...OSSSSSSO...
....OTTTTO....
.....OTTO.....
......OO......
""".split()

GLYPHS = {
    "R": ("11110", "10001", "10001", "11110", "10100", "10010", "10001"),
    "E": ("11111", "10000", "10000", "11110", "10000", "10000", "11111"),
    "K": ("10001", "10010", "10100", "11000", "10100", "10010", "10001"),
    "N": ("10001", "11001", "11001", "10101", "10011", "10011", "10001"),
    "L": ("10000", "10000", "10000", "10000", "10000", "10000", "11111"),
}


def mark(border=True):
    """The mark as 32 rows of 32 colours (None: transparent)."""
    px = [[BG] * 32 for _ in range(32)]
    # The arrow: a ring, open at the upper right.
    for y in range(32):
        for x in range(32):
            dx, dy = x - 15.5, y - 15.5
            r, a = math.hypot(dx, dy), math.degrees(math.atan2(-dy, dx)) % 360
            if 9.9 <= r < 12.7 and not 12 < a < 62:
                px[y][x] = TEAL_HI if r > 11.8 and 95 < a < 170 else TEAL_LO if 200 < a < 345 and r > 11.8 else TEAL
    # Its head, at the ring's upper end, pointing clockwise.
    for i, h in enumerate((4, 4, 3, 2, 1)):
        for y in range(6 - h + 1, 6 + h):
            px[y][20 + i] = TEAL
    colours = {"O": EDGE, "B": CORAL, "H": CORAL_HI, "S": CORAL_LO, "P": INK, "T": TIP}
    for y, row in enumerate(KERNEL):
        for x, c in enumerate(row):
            if c != ".":
                px[y + 10][x + 9] = colours[c]
    if border:
        for y in range(32):
            for x in range(32):
                ex, ey = min(x, 31 - x), min(y, 31 - y)
                if ex + ey < 3:
                    px[y][x] = None
                elif ex == 0 or ey == 0 or ex + ey == 3:
                    px[y][x] = BORDER
    return px


def rects(px, attr=lambda c: f'fill="{c}"', x0=0, y0=0):
    """One <rect> per run of equal pixels in a row."""
    out = []
    for y, row in enumerate(px):
        x = 0
        while x < len(row):
            n = 1
            while x + n < len(row) and row[x + n] == row[x]:
                n += 1
            if row[x]:
                out.append(f'<rect x="{x0 + x}" y="{y0 + y}" width="{n}" height="1" {attr(row[x])}/>')
            x += n
    return out


def svg(path, width, scale, body):
    with open(os.path.join(HERE, path), "w") as f:
        f.write(f"""<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (C) 2026 The rekernel authors -->
<!-- Made by assets/logo.py. -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} 32" width="{width * scale}" height="{32 * scale}" shape-rendering="crispEdges" role="img" aria-label="rekernel"><title>rekernel</title>
""" + "\n".join(body) + "\n</svg>\n")


def word():
    """REKERNEL as 14 rows of class names, each glyph pixel 2x2."""
    rows = [[] for _ in range(14)]
    for i, ch in enumerate("REKERNEL"):
        for y in range(14):
            rows[y] += [("r" if i < 2 else "k") if b == "1" else None for b in GLYPHS[ch][y // 2] for _ in (0, 1)] + [None] * 2
    return rows


def png(name, px, size, scale, bg=None):
    im = Image.new("RGBA", (len(px[0]), len(px)))
    im.putdata([tuple(bytes.fromhex(c[1:])) + (255,) if c else (0, 0, 0, 0) for row in px for c in row])
    im = im.resize((im.width * scale, im.height * scale), Image.NEAREST)
    out = Image.new("RGBA", (size, size), bg or (0, 0, 0, 0))
    out.paste(im, ((size - im.width) // 2, (size - im.height) // 2))
    if bg:
        out = out.convert("RGB")
    out.save(os.path.join(PUBLIC, name), optimize=True)


def main():
    full, bleed = mark(), mark(border=False)
    svg("logo.svg", 32, 8, rects(full))
    style = ("<style>.r{fill:#12857d}.k{fill:#c9432f}@media (prefers-color-scheme:dark)"
             "{.r{fill:#2fd6c3}.k{fill:#ff7a59}}</style>")
    svg("logo-wordmark.svg", 136, 8, [style] + rects(full) + rects(word(), lambda c: f'class="{c}"', 40, 9))
    png("icon-192.png", full, 192, 6)
    png("icon-512.png", full, 512, 16)
    # Opaque and without the border: the system cuts the corners. The
    # maskable one keeps the mark inside the safe circle (80%).
    png("icon-maskable-512.png", bleed, 512, 14, BG)
    png("apple-touch-icon.png", [r[1:31] for r in bleed[1:31]], 180, 6, BG)


if __name__ == "__main__":
    main()
