"""Draws the icon of the app's "New note" shortcut (web/public/manifest.webmanifest)
from the Font Awesome Free zip: the `note` icon (regular/note-sticky), the app's
green on the app's dark background, as PNG in 96 and 192 pixels.

Usage:  python -I scripts/icons-shortcut.py D:/WEBSITES/fontawesome-free-7.3.1-web.zip
Reads the zip; extracts nothing. Needs Pillow.
"""
import re
import sys
import zipfile

from PIL import Image, ImageChops, ImageDraw

ICON = ('regular', 'note-sticky')
BG = (0x0B, 0x0D, 0x12)  # the manifest's background_color
FG = (0x22, 0xB2, 0x6A)  # the app's one green (--green)
SIZES = (96, 192)
# The glyph takes this part of the icon: inside the circle a launcher may cut out.
PART = 0.5
SS = 8  # drawn this many times larger, then scaled down (smooth edges)

TOKEN = re.compile(r'([MmLlHhVvCcZz])|(-?\d*\.?\d+)')


def subpaths(d: str) -> list[list[tuple[float, float]]]:
    """The path as closed outlines (curves as short lines). Only the commands Font Awesome uses here."""
    out: list[list[tuple[float, float]]] = []
    cur: list[tuple[float, float]] = []
    x = y = 0.0
    cmd = ''
    nums: list[float] = []

    def take(n: int) -> list[float]:
        got = nums[:n]
        del nums[:n]
        return got

    def run() -> None:
        nonlocal x, y, cur
        if cmd in 'Zz':
            if cur:
                out.append(cur)
            cur = []
            return
        need = {'M': 2, 'L': 2, 'H': 1, 'V': 1, 'C': 6}[cmd.upper()]
        first = True
        while len(nums) >= need:
            a = take(need)
            rel = cmd.islower()
            if cmd in 'Mm' and first:
                if cur:
                    out.append(cur)
                x, y = (x + a[0], y + a[1]) if rel else (a[0], a[1])
                cur = [(x, y)]
            elif cmd in 'MmLl':
                x, y = (x + a[0], y + a[1]) if rel else (a[0], a[1])
                cur.append((x, y))
            elif cmd in 'Hh':
                x = x + a[0] if rel else a[0]
                cur.append((x, y))
            elif cmd in 'Vv':
                y = y + a[0] if rel else a[0]
                cur.append((x, y))
            else:
                p = [(x + a[i], y + a[i + 1]) if rel else (a[i], a[i + 1]) for i in (0, 2, 4)]
                for k in range(1, 17):
                    t = k / 16
                    u = 1 - t
                    cur.append((
                        u ** 3 * x + 3 * u * u * t * p[0][0] + 3 * u * t * t * p[1][0] + t ** 3 * p[2][0],
                        u ** 3 * y + 3 * u * u * t * p[0][1] + 3 * u * t * t * p[1][1] + t ** 3 * p[2][1],
                    ))
                x, y = p[2]
            first = False

    for m in TOKEN.finditer(d):
        if m.group(1):
            if cmd:
                run()
            cmd = m.group(1)
            nums = []
            if cmd in 'Zz':
                run()
                cmd = ''
        else:
            nums.append(float(m.group(2)))
    if cmd:
        run()
    if cur:
        out.append(cur)
    return out


def main(zip_path: str) -> None:
    z = zipfile.ZipFile(zip_path)
    root = z.namelist()[0].split('/')[0]
    svg = z.read(f'{root}/svgs/{ICON[0]}/{ICON[1]}.svg').decode('utf-8')
    vb = re.search(r'viewBox="([0-9 .-]+)"', svg)
    paths = re.findall(r'<path[^>]*\sd="([^"]+)"', svg)
    if not vb or not paths:
        sys.exit('unexpected svg')
    if re.search(r'[^MmLlHhVvCcZz0-9., \-]', ' '.join(paths)):
        sys.exit('a path command this script does not draw')
    _, _, w, h = (float(v) for v in vb.group(1).split())
    for size in SIZES:
        big = size * SS
        scale = big * PART / max(w, h)
        ox = (big - w * scale) / 2
        oy = (big - h * scale) / 2
        # Outlines inside outlines are holes (the page inside the frame): each one flips what it covers.
        mask = Image.new('1', (big, big), 0)
        for d in paths:
            for pts in subpaths(d):
                one = Image.new('1', (big, big), 0)
                ImageDraw.Draw(one).polygon([(ox + px * scale, oy + py * scale) for px, py in pts], fill=1)
                mask = ImageChops.logical_xor(mask, one)
        img = Image.new('RGB', (big, big), BG)
        img.paste(Image.new('RGB', (big, big), FG), (0, 0), mask)
        name = f'web/public/shortcut-note-{size}.png'
        img.resize((size, size), Image.LANCZOS).save(name, optimize=True)
        print(name)


if __name__ == '__main__':
    main(sys.argv[1])
