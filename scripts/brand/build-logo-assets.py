#!/usr/bin/env python3
"""يبني نسخ شعار OZK TOBACCO 2026 من الصورة المرجعية المعتمدة.

المصدر: docs/brand/ozk-logo-2026-source.png (1024×1024، ذهبي على خلفية سوداء متدرّجة).
الناتج في public/icons/ (أسماء جديدة عمداً: لا يخدم أي كاش نسخة قديمة بالاسم نفسه):

  ozk-logo-2026.png            الشعار الكامل شفافاً بألوانه الأصلية (الذهبي + الغليون الأسود + الدخان)
  ozk-logo-2026-lockup.png     نسخة أفقية للرؤوس: الرمز يساراً والكلمة يميناً (عناصر الشعار نفسها)
  ozk-logo-2026-dark.png       الشعار مقصوصاً على خلفيته الأصلية (مشاركة الروابط og:image)
  ozk-logo-2026-mono.png       نسخة أحادية رمادية للطباعة بالأبيض والأسود (أصل احتياطي، لا يُستعمل تلقائياً)
  ozk-watermark-2026.png       علامة مائية ذهبية شفافة جداً بلا أي أسود (الشفافية مدمجة في الملف)
  ozk-app-icon-2026-512.png / -192.png / ozk-apple-touch-icon-2026.png / ozk-favicon-2026.png

إزالة الخلفية: الخلفية تدرّج شعاعي، فنقدّره نصف قطرياً ثم نفصل الشعار عنه:
  · الذهبي بالتشبّع اللوني (R−B) فوق الخلفية، والدخان بالإضاءة داخل منطقتيه فقط.
  · جسم الغليون الأسود (أغمق من الخلفية) قناعٌ صريح: لبّه الأسود + مضلّع الساق العلوية.
  · الألوان تُستعاد بقسمة المزج (un-premultiply) فلا تبقى هالة سوداء حول الحواف.

التشغيل: python3 scripts/brand/build-logo-assets.py   (يحتاج Pillow وnumpy وscipy)
"""

import os
from PIL import Image, ImageDraw
import numpy as np
from scipy import ndimage as ndi

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SRC = os.path.join(ROOT, "docs", "brand", "ozk-logo-2026-source.png")
OUT = os.path.join(ROOT, "public", "icons")


def extract():
    im = np.asarray(Image.open(SRC).convert("RGB")).astype(float)
    H, W, _ = im.shape
    L = im.mean(axis=2)
    yy, xx = np.mgrid[0:H, 0:W]
    cy, cx = 495, 515
    r = np.hypot(yy - cy, xx - cx)
    rb = np.round(r / 4).astype(int)
    cand = (L < 60) & (im[..., 0] - im[..., 2] < 22)
    pipebox = (yy > 270) & (yy < 540) & (xx > 440) & (xx < 700)
    cand &= ~pipebox
    nb = rb.max() + 1
    prof = np.zeros((nb, 3))
    for c in range(3):
        ch = im[..., c]
        for b in range(nb):
            sel = cand & (rb == b)
            prof[b, c] = np.median(ch[sel]) if sel.sum() > 20 else np.nan
    # fill nan & smooth
    for c in range(3):
        p = prof[:, c]
        idx = np.arange(nb)
        ok = ~np.isnan(p)
        p = np.interp(idx, idx[ok], p[ok])
        prof[:, c] = ndi.uniform_filter1d(p, 7)
    bg = prof[rb]  # H,W,3
    Lbg = bg.mean(axis=2)
    diff = L - Lbg
    sat = (im[..., 0] - im[..., 2]) - (bg[..., 0] - bg[..., 2])
    smoke = ((yy > 60) & (yy < 330) & (xx > 600) & (xx < 800)) | (
        (yy > 560) & (yy < 720) & (xx > 290) & (xx < 420)
    )
    a_lum = np.clip((diff - 7) / 85, 0, 1)
    a_lum_hi = np.clip((diff - 35) / 60, 0, 1)
    a_sat = np.clip((sat - 7) / 28, 0, 1)
    a = np.maximum(np.where(smoke, a_lum, a_lum_hi), a_sat)
    # pipe body: genuinely black or warm-dark pixels inside the pipe zone, closed and hole-filled
    pz = (yy > 265) & (yy < 540) & (xx > 440) & (xx < 705)
    poly = Image.new("L", (W, H), 0)
    ImageDraw.Draw(poly).polygon(
        [
            (576, 388),
            (598, 347),
            (624, 315),
            (654, 291),
            (677, 278),
            (690, 282),
            (686, 293),
            (657, 316),
            (631, 344),
            (613, 376),
            (607, 394),
        ],
        fill=255,
    )
    stem = np.asarray(poly) > 0
    core = pz & (L < 17)
    core = ndi.binary_closing(core, iterations=2)
    lab, n = ndi.label(core)
    sizes = ndi.sum(core, lab, range(1, n + 1))
    core = np.isin(lab, [i + 1 for i, s in enumerate(sizes) if s > 400])
    pipe = core | (stem & (L < 120))
    pipe = ndi.binary_closing(pipe, iterations=2)
    pipe = ndi.binary_fill_holes(pipe)
    pipe = ndi.binary_opening(pipe, iterations=1)
    soft = ndi.gaussian_filter(pipe.astype(float), 0.7)
    a_pipe = np.where(pipe, 1.0, np.clip(soft * 1.2, 0, 1))
    a = np.maximum(a, a_pipe)
    a = np.where(a < 0.03, 0, a)
    aa = a[..., None]
    fg = np.where(aa > 0, (im - (1 - aa) * bg) / np.maximum(aa, 1e-3), 0)
    fgsat = fg[..., 0] - fg[..., 2]
    tint = (~smoke) & (~pipe) & (fgsat < 45) & (a > 0)
    gold = np.array([198, 156, 86.0])
    w = np.clip((45 - fgsat) / 45, 0, 1)[..., None]
    fg = np.where(tint[..., None], fg * (1 - w) + gold * w, fg)
    fg = np.where(pipe[..., None], im, fg)
    fg = np.clip(fg, 0, 255)
    rgba = np.dstack([fg, a * 255]).round().astype(np.uint8)
    ys, xs = np.where(a > 0.04)
    m = 12
    y0, y1, x0, x1 = max(ys.min() - m, 0), min(ys.max() + m, H), max(xs.min() - m, 0), min(xs.max() + m, W)
    logo = Image.fromarray(rgba[y0:y1, x0:x1], "RGBA")
    dark = Image.fromarray(im[y0:y1, x0:x1].astype(np.uint8))
    return logo, dark


def save(img, name):
    path = os.path.join(OUT, name)
    img.save(path, optimize=True)
    print(f"{name:34s} {img.size[0]}x{img.size[1]}  {os.path.getsize(path)//1024} KB")


def split(logo):
    """الرمز (O + الغليون + الدخان) والكلمة (OZK TOBACCO) يفصلهما صف شفاف تماماً."""
    a = np.asarray(logo)[..., 3].astype(float)
    rows = a.sum(1)
    empty = [y for y in range(len(rows)) if rows[y] < 1]
    gap = [y for y in empty if len(rows) * 0.45 < y < len(rows) * 0.8]
    top, bottom = gap[0], gap[-1]
    emblem = logo.crop((0, 0, logo.width, top))
    emblem = emblem.crop(emblem.getbbox())
    word = logo.crop((0, bottom, logo.width, logo.height))
    word = word.crop(word.getbbox())
    return emblem, word


def lockup(emblem, word):
    # الكلمة بارتفاع نصف الرمز، ومتمركزة عمودياً على حلقة الـO (الدخان يعلو الرمز).
    h = emblem.height
    wh = round(h * 0.50)
    ww = round(word.width * wh / word.height)
    word = word.resize((ww, wh), Image.LANCZOS)
    # الدخان يعلو الرمز يميناً، فتبدأ الكلمة بعد حافة حلقة الـO في نصفه السفلي لا بعد الدخان.
    ring_center = round(h * 0.68)
    top = max(0, min(h - wh, ring_center - wh // 2))
    a = np.asarray(emblem)[..., 3]
    band = a[top:top + wh]
    right = int(np.where(band.max(0) > 40)[0].max())
    gap = round(h * 0.05)
    x = right + gap
    canvas = Image.new("RGBA", (max(emblem.width, x + ww), h), (0, 0, 0, 0))
    canvas.alpha_composite(emblem, (0, 0))
    canvas.alpha_composite(word, (x, top))
    out = canvas.crop(canvas.getbbox())
    return out.resize((600, round(out.height * 600 / out.width)), Image.LANCZOS)


def mono(logo):
    arr = np.asarray(logo).astype(float)
    lum = arr[..., 0] * 0.299 + arr[..., 1] * 0.587 + arr[..., 2] * 0.114
    # الذهبي يطبع رمادياً متوسطاً واضحاً، والأسود يبقى أسود.
    g = np.clip(lum * 0.62, 0, 255)
    out = np.dstack([g, g, g, arr[..., 3]]).round().astype(np.uint8)
    return Image.fromarray(out, "RGBA")


def watermark(logo, alpha=0.085):
    arr = np.asarray(logo).astype(float)
    lum = arr[..., 0] * 0.299 + arr[..., 1] * 0.587 + arr[..., 2] * 0.114
    t = np.clip(lum / 200, 0, 1)[..., None]
    light = np.array([214, 176, 104.0])
    deep = np.array([176, 134, 62.0])
    rgb = deep * (1 - t) + light * t
    a = arr[..., 3] * alpha
    out = np.dstack([rgb, a]).round().astype(np.uint8)
    return Image.fromarray(out, "RGBA")


def icon(emblem, size, pad=0.07):
    """الرمز على خلفية داكنة متدرّجة كالأصل. هامش 7% لا يكفي لمنطقة maskable الآمنة،
    فتُعلَن في manifest بغرض "any" فقط."""
    yy, xx = np.mgrid[0:size, 0:size]
    r = np.hypot(yy - size * 0.47, xx - size * 0.5) / (size * 0.72)
    c0 = np.array([46, 41, 37.0])
    c1 = np.array([8, 7, 5.0])
    t = np.clip(r, 0, 1)[..., None]
    bg = (c0 * (1 - t) + c1 * t).round().astype(np.uint8)
    canvas = Image.fromarray(bg, "RGB").convert("RGBA")
    inner = size * (1 - 2 * pad)
    scale = inner / max(emblem.width, emblem.height)
    e = emblem.resize((round(emblem.width * scale), round(emblem.height * scale)), Image.LANCZOS)
    canvas.alpha_composite(e, ((size - e.width) // 2, (size - e.height) // 2))
    return canvas.convert("RGB")


def main():
    logo, dark = extract()
    emblem, word = split(logo)
    save(logo, "ozk-logo-2026.png")
    save(lockup(emblem, word), "ozk-logo-2026-lockup.png")
    save(dark, "ozk-logo-2026-dark.png")
    save(mono(logo), "ozk-logo-2026-mono.png")
    wm = watermark(logo).quantize(colors=64, method=Image.Quantize.FASTOCTREE)
    save(wm, "ozk-watermark-2026.png")
    big = icon(emblem, 1024)
    for name, size in [
        ("ozk-app-icon-2026-512.png", 512),
        ("ozk-app-icon-2026-192.png", 192),
        ("ozk-apple-touch-icon-2026.png", 180),
        ("ozk-favicon-2026.png", 48),
    ]:
        save(big.resize((size, size), Image.LANCZOS), name)


if __name__ == "__main__":
    main()
