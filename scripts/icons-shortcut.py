"""Draws the icon of the app's "New note" shortcut (web/public/manifest.webmanifest):
cha7's own `note` icon (web/src/lib/icons.ts), the app's green on the app's dark
background, as PNG in 96 and 192 pixels.

Usage:  python scripts/icons-shortcut.py   (from the repo root; needs Pillow)
"""
import re
from pathlib import Path

from PIL import Image, ImageDraw

ICON = 'note'
BG = (0x0B, 0x0D, 0x12)  # the manifest's background_color
FG = (0x22, 0xB2, 0x6A)  # the app's one green (--green)
SIZES = (96, 192)
GRID = 24  # the icons' canvas
LINE = 1.75  # the width of a line on it
# The canvas takes this part of the picture: the icon stays inside the circle a launcher may cut out.
PART = 0.75
SS = 8  # drawn this many times larger, then scaled down (smooth edges)


def outlines(d: str) -> list[list[tuple[float, float]]]:
    """The path as lines from point to point. Only straight commands: M, l, h, v, z."""
    if re.search(r'[^Mlhvz0-9., -]', d):
        raise SystemExit('a path command this script does not draw')
    out: list[list[tuple[float, float]]] = []
    for cmd, rest in re.findall(r'([Mlhvz])([^Mlhvz]*)', d):
        n = [float(v) for v in re.findall(r'-?\d*\.?\d+', rest)]
        if cmd == 'M':
            out.append([(n[0], n[1])])
        elif cmd == 'z':
            out[-1].append(out[-1][0])
        else:
            x, y = out[-1][-1]
            dx, dy = {'l': lambda: (n[0], n[1]), 'h': lambda: (n[0], 0), 'v': lambda: (0, n[0])}[cmd]()
            out[-1].append((x + dx, y + dy))
    return out


def main() -> None:
    src = Path('web/src/lib/icons.ts').read_text(encoding='utf-8')
    found = re.search(rf"^  {ICON}: '([^']+)'", src, re.M)
    if not found:
        raise SystemExit(f'no icon "{ICON}" in icons.ts')
    lines = outlines(found.group(1))
    for size in SIZES:
        big = size * SS
        scale = big * PART / GRID
        off = (big - GRID * scale) / 2
        r = LINE * scale / 2
        img = Image.new('RGB', (big, big), BG)
        draw = ImageDraw.Draw(img)
        for pts in lines:
            at = [(off + x * scale, off + y * scale) for x, y in pts]
            draw.line(at, fill=FG, width=round(2 * r))
            # Round ends and corners, as in the app.
            for x, y in at:
                draw.ellipse((x - r, y - r, x + r, y + r), fill=FG)
        name = f'web/public/shortcut-note-{size}.png'
        img.resize((size, size), Image.LANCZOS).save(name, optimize=True)
        print(name)


if __name__ == '__main__':
    main()
