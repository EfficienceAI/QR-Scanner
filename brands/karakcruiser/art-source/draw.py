#!/usr/bin/env python3
"""
Karak Cruiser loyalty card: the four source pictures the card is built from,
made from the cafe's own logo and colours (see source/README.txt).

    python3 brands/karakcruiser/art-source/draw.py brands/karakcruiser/pass-art
    python3 scripts/build-pass-art.py --brand karakcruiser

  logo.png           their logo, untouched, trimmed (top left of the card, sign-up page)
  stamp.png          the same logo: what fills a stamp
  icon.png           the logo on their cream, square (notifications; Google shows it in a circle)
  strip-default.png  the banner: their cup's teal with the truck from the logo as a faint watermark

The same recipe as Orto's card: the cafe's cream as the card, its strong colour
as the banner, the logo's own picture as watermark and stamp.
"""
import os, sys
from PIL import Image, ImageChops, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, 'source', 'kc-logo-full.png')
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, 'out')
os.makedirs(OUT, exist_ok=True)

# their own palette (styles.css on karakcruiser.com)
SKY = (7, 131, 159)
CREAM = (232, 223, 205)

def trim(im):
    box = im.getchannel('A').getbbox()
    return im.crop(box) if box else im

logo = trim(Image.open(SRC).convert('RGBA'))

# 1 + 2: the logo as it is
logo.save(os.path.join(OUT, 'logo.png'), optimize=True)
logo.save(os.path.join(OUT, 'stamp.png'), optimize=True)

# 3: the square icon, the logo at about three quarters of the width so a circle never clips it
S = 660
icon = Image.new('RGBA', (S, S), CREAM + (255,))
k = (S * 0.76) / max(logo.size)
small = logo.resize((round(logo.width * k), round(logo.height * k)), Image.LANCZOS)
icon.alpha_composite(small, ((S - small.width) // 2, (S - small.height) // 2))
icon.convert('RGB').save(os.path.join(OUT, 'icon.png'), optimize=True)

# 4: the banner, 1125 x 432 (375 x 144 points at 3x)
W, H = 1125, 432
def mix(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))
LEFT = mix(SKY, (0, 0, 0), 0.30)      # the cup's teal, a little deeper on the left as on Orto's banner
RIGHT = mix(SKY, (0, 0, 0), 0.06)
strip = Image.new('RGB', (W, H))
px = strip.load()
for x in range(W):
    c = mix(LEFT, RIGHT, x / (W - 1))
    for y in range(H):
        px[x, y] = c
strip = strip.convert('RGBA')

# the truck: the top of the logo, big, on the right, running off the bottom edge
# so the lettering under it never shows; drawn tone on tone from its own light and shade
scale = float(os.environ.get('KC_GHOST_SCALE', '0.86'))
g = logo.resize((round(logo.width * scale), round(logo.height * scale)), Image.LANCZOS)
lum = g.convert('L')
alpha = g.getchannel('A')
x0 = W - g.width + round(W * 0.03)
y0 = round(-H * 0.035)
strength = float(os.environ.get('KC_GHOST_STRENGTH', '0.24'))
layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
ghost = Image.new('RGBA', g.size, (0, 0, 0, 0))
gp = ghost.load(); lp = lum.load(); ap = alpha.load()
light = mix(SKY, (255, 255, 255), 0.55)
dark = mix(SKY, (0, 0, 0), 0.62)
for yy in range(g.height):
    fy = y0 + yy
    if fy < 0 or fy >= H:
        continue
    fade = 1.0 if fy < H * 0.80 else max(0.0, (H - fy) / (H * 0.20))   # ease out towards the bottom edge
    for xx in range(g.width):
        a = ap[xx, yy]
        if a < 8:
            continue
        l = lp[xx, yy] / 255.0
        # lighter than the banner where the logo is light, darker where it is dark, both gently
        if l >= 0.5:
            col, amt = light, (l - 0.5) * 2
        else:
            col, amt = dark, (0.5 - l) * 2
        gp[xx, yy] = col + (round(a * strength * (0.30 + 0.70 * amt) * fade),)
layer.alpha_composite(ghost, (max(0, x0), max(0, y0)), (max(0, -x0), max(0, -y0)))
strip = Image.alpha_composite(strip, layer)
strip.convert('RGB').save(os.path.join(OUT, 'strip-default.png'), optimize=True)
print('wrote logo.png stamp.png icon.png strip-default.png to', OUT)
