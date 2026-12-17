#!/usr/bin/env python3
"""
Builds every image the pass needs from the source artwork in pass-art/.

  python3 scripts/build-pass-art.py

Outputs, per theme (pass-template/<theme>/):
  strip-N.png, strip-N@2x.png, strip-N@3x.png   N = 0..9 beans filled
and shared (pass-template/common/):
  logo.png / @2x / @3x   icon.png / @2x / @3x

The strip is 375 x 144 points: Apple documents 375 x 123 for store cards,
but Wallet renders this card's strip at the taller size PassKit uses, and
a 123-point image gets scaled up and cropped. The source strips are
1125 x 432, which is exactly 375 x 144 at 3x, so nothing is cropped.

Two strip sets per theme: strip-N (the default: a five-over-four stamp
grid on the photo, N beans filled, empty stamps as faint outlines) and
strip-plain (the photo alone, used when PASS_STAMP_STYLE is "text" and the
stamps are a text row under the photo).
"""
from PIL import Image, ImageDraw, ImageFilter
import os
import shutil, sys

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
# `--brand <key>` builds a second cafe's artwork from brands/<key>/pass-art into
# brands/<key>/pass-template and brands/<key>/public/join. Its source files are
# logo.png (transparent, in the colour that reads on the pass background),
# icon.png (square), stamp.png (what fills a stamp) and strip-default.png.
BRAND = sys.argv[sys.argv.index('--brand') + 1] if '--brand' in sys.argv else None
BASE = os.path.join(ROOT, 'brands', BRAND) if BRAND else ROOT
ART = os.path.join(BASE, 'pass-art')
OUT = os.path.join(BASE, 'pass-template')
WEB = os.path.join(BASE, 'public', 'join')
import json
BRAND_CFG = json.load(open(os.path.join(BASE, 'brand.json'), encoding='utf-8')) if BRAND else {}
STAMPS = int(BRAND_CFG.get('redeemCost') or 9)          # stamps for a free drink: one strip image per balance, 0..STAMPS
STAMP_LAYOUT = BRAND_CFG.get('passStampLayout') or ''   # 'sides': either side of a logo in the middle of the banner
STAMP_FILL = float(BRAND_CFG.get('passStampFill') or 0)  # a stamp that is a whole logo: its share of the disc's width, proportions kept (unset: the bean's 0.62, squared)
# A brand's themes are whatever strips it has: strip-default.png, strip-christmas.png,
# strip-eid.png ... each becomes pass-template/<theme>/. A logo-<theme>.png beside
# one is that season's logo.
THEMES = ({f[len('strip-'):-len('.png')]: f for f in sorted(os.listdir(ART)) if f.startswith('strip-') and f.endswith('.png')}
          if BRAND else {'default': 'strip-default.png', 'christmas': 'strip-christmas.png'})

# Apple point sizes
STRIP_PT = (375, 144)
LOGO_PT = 50          # square logo, height-limited (Apple allows up to 160 x 50)
LOGO_W_PT = 160
ICON_PT = 29

def load(name):
    return Image.open(os.path.join(ART, name)).convert('RGBA')

def fit_strip(src, scale):
    w, h = STRIP_PT[0] * scale, STRIP_PT[1] * scale
    s = w / src.width
    im = src.resize((w, max(h, round(src.height * s))), Image.LANCZOS)
    top = (im.height - h) // 2
    return im.crop((0, top, w, top + h))

def stamp_row(strip, filled, scale, bean):
    """A stamp-card grid over the photo: five circles on the top row, four
    centred beneath. Empty stamps are a barely-there outline; a filled stamp
    is a cream disc with the bean. No dark band: the photo stays as shot.
    At zero points nothing is drawn at all; with all nine filled the discs
    are ringed in gold, because a free drink is ready."""
    w, h = strip.size
    out = strip.copy()
    sides = STAMP_LAYOUT == 'sides'
    if filled <= 0 and not sides:
        return out  # no points yet: just the photo; the grid appears with the first point
    ring = max(1, round(1.6 * scale))
    if sides:
        # A logo fills the middle of the banner (a disc as tall as the strip),
        # so the stamps stand in the two bands beside it, half each, set out
        # like the five on a dice. The empty places always show: with nothing
        # across the middle there is no photo to keep clear.
        diameter = int(h * 0.25)
        band = (w - h * 0.91) / 2                       # each side band, clear of the logo's ring
        per = (STAMPS + 1) // 2
        def dice(x0):
            pts = [(x0 + band * 0.23, h * 0.21), (x0 + band * 0.77, h * 0.21), (x0 + band * 0.5, h * 0.5),
                   (x0 + band * 0.23, h * 0.79), (x0 + band * 0.77, h * 0.79)]
            return pts[:per]
        centres = (dice(0) + dice(w - band))[:STAMPS]
    else:
        diameter = int(h * 0.27)
        margin_x = int(w * 0.07)
        pitch = (w - 2 * margin_x - diameter) / 4          # five across
        rows = [
            [(margin_x + diameter / 2 + i * pitch, h * 0.30) for i in range(5)],
            [(margin_x + diameter / 2 + (i + 0.5) * pitch, h * 0.72) for i in range(4)],
        ]
        centres = rows[0] + rows[1]
    full = filled >= STAMPS
    gold = (212, 175, 55)
    layer = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    dd = ImageDraw.Draw(layer)
    for i, (cx, cy) in enumerate(centres):
        box = (int(cx - diameter / 2), int(cy - diameter / 2), int(cx + diameter / 2), int(cy + diameter / 2))
        if i < filled and full:
            glow = max(2, round(3.5 * scale))
            dd.ellipse((box[0] - glow, box[1] - glow, box[2] + glow, box[3] + glow), outline=gold + (70,), width=glow)
            dd.ellipse(box, fill=(245, 236, 222, 236), outline=gold + (255,), width=max(2, round(2.4 * scale)))
        elif i < filled:
            dd.ellipse(box, fill=(245, 236, 222, 232), outline=(245, 236, 222, 255), width=ring)
        else:
            dd.ellipse(box, fill=(255, 255, 255, 8), outline=((240, 226, 200, 120) if sides else (255, 255, 255, 46)), width=ring)
    out = Image.alpha_composite(out, layer)
    if STAMP_FILL:
        k = min(diameter * STAMP_FILL / bean.width, diameter * STAMP_FILL / bean.height)
        bean_img = bean.resize((max(1, round(bean.width * k)), max(1, round(bean.height * k))), Image.LANCZOS)
    else:
        bean_img = bean.resize((int(diameter * 0.62), int(diameter * 0.62)), Image.LANCZOS)
    for i, (cx, cy) in enumerate(centres[:filled]):
        out.alpha_composite(bean_img, (int(cx - bean_img.width / 2), int(cy - bean_img.height / 2)))
    return out

def trim(im):
    bbox = im.getchannel('A').getbbox()
    return im.crop(bbox) if bbox else im

def build_logo(src, folder='common'):
    im = trim(src)
    wide = im.width > im.height * 1.15   # a wordmark: Apple allows up to 160 x 50 points
    for scale, suffix in ((1, ''), (2, '@2x'), (3, '@3x')):
        box = LOGO_PT * scale
        s = min((LOGO_W_PT * scale if wide else box) / im.width, box / im.height)
        r = im.resize((max(1, round(im.width * s)), max(1, round(im.height * s))), Image.LANCZOS)
        if wide:
            canvas = r
        else:
            canvas = Image.new('RGBA', (box, box), (0, 0, 0, 0))
            canvas.alpha_composite(r, ((box - r.width) // 2, (box - r.height) // 2))
        canvas.save(os.path.join(OUT, folder, f'logo{suffix}.png'), optimize=True)

def build_square_icon(src):
    # a brand's icon.png is already the square it wants shown
    for scale, suffix in ((1, ''), (2, '@2x'), (3, '@3x')):
        px = ICON_PT * scale
        src.resize((px, px), Image.LANCZOS).convert('RGB').save(os.path.join(OUT, 'common', f'icon{suffix}.png'), optimize=True)

def build_icon(src):
    # the crest only: the wordmark is unreadable at 29 points
    w, h = src.size
    crest = src.crop((int(w * 0.30), int(h * 0.17), int(w * 0.70), int(h * 0.57)))
    side = max(crest.size)
    sq = Image.new('RGBA', (side, side), (0, 0, 0, 255))
    sq.alpha_composite(crest, ((side - crest.width) // 2, (side - crest.height) // 2))
    pad = int(side * 0.12)
    padded = Image.new('RGBA', (side + 2 * pad, side + 2 * pad), (0, 0, 0, 255))
    padded.alpha_composite(sq, (pad, pad))
    for scale, suffix in ((1, ''), (2, '@2x'), (3, '@3x')):
        px = ICON_PT * scale
        padded.resize((px, px), Image.LANCZOS).convert('RGB').save(os.path.join(OUT, 'common', f'icon{suffix}.png'), optimize=True)

def main():
    os.makedirs(os.path.join(OUT, 'common'), exist_ok=True)
    bean = trim(load('stamp.png' if BRAND else 'bean.png'))
    build_logo(load('logo.png' if BRAND else 'logo-white.png'))
    if BRAND:
        build_square_icon(load('icon.png'))
    else:
        build_icon(load('logo-on-black.png'))
    for theme, src_name in THEMES.items():
        src = load(src_name)
        tdir = os.path.join(OUT, theme)
        os.makedirs(tdir, exist_ok=True)
        if BRAND and os.path.exists(os.path.join(ART, f'logo-{theme}.png')):
            build_logo(load(f'logo-{theme}.png'), theme)
        for scale, suffix in ((1, ''), (2, '@2x'), (3, '@3x')):
            base = fit_strip(src, scale)
            base.convert('RGB').save(os.path.join(tdir, f'strip-plain{suffix}.png'), optimize=True)
            for n in range(STAMPS + 1):
                stamp_row(base, n, scale, bean).convert('RGB').save(os.path.join(tdir, f'strip-{n}{suffix}.png'), optimize=True)
        print(f'{theme}: {3 * (STAMPS + 2)} strip images')
        # Google Wallet shows the same stamp photo as an image module, fetched
        # from a public URL: the @2x strips, served from the join page's folder.
        web = os.path.join(WEB, 'stamps', theme)
        os.makedirs(web, exist_ok=True)
        for n in range(STAMPS + 1):
            shutil.copyfile(os.path.join(tdir, f'strip-{n}@2x.png'), os.path.join(web, f'strip-{n}.png'))
    print('common: logo + icon at 3 sizes')
    # Google's programme logo: shown in a circle on the card, so the crest on black.
    load('icon.png' if BRAND else 'logo-on-black.png').convert('RGB').resize((660, 660), Image.LANCZOS).save(os.path.join(WEB, 'wallet-logo.png'), optimize=True)
    print('web: stamp strips for Google Wallet + wallet-logo.png')

if __name__ == '__main__':
    main()
