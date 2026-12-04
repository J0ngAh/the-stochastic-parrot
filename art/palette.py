# Suggest a flat palette for a reference cut-out: k-means in CIELAB with lightness weighted like build.py (0.35),
# so shading on one material stays one cluster. Prints hex and share, writes a label map for checking.
# Usage: uv run --with pillow --with numpy palette.py <rgba.png> <k> <labelmap.png>
import sys, numpy as np
from PIL import Image
im = np.asarray(Image.open(sys.argv[1]).convert('RGBA')).astype(float); k = int(sys.argv[2])
a = im[..., 3] > 128
def lab(c):
    c = c / 255; c = np.where(c > 0.04045, ((c + 0.055) / 1.055) ** 2.4, c / 12.92)
    xyz = c @ np.array([[0.4124, 0.3576, 0.1805], [0.2126, 0.7152, 0.0722], [0.0193, 0.1192, 0.9505]]).T / [0.9505, 1, 1.089]
    f = np.where(xyz > 0.008856, np.cbrt(xyz), 7.787 * xyz + 16 / 116)
    return np.stack([(116 * f[..., 1] - 16) * 0.35, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)
px = im[a][:, :3]; X = lab(px); rng = np.random.default_rng(0)
C = X[rng.choice(len(X), 1)]
for _ in range(k - 1):  # k-means++ seeding
    d = ((X[:, None] - C[None]) ** 2).sum(-1).min(1); C = np.vstack([C, X[rng.choice(len(X), p=d / d.sum())]])
for _ in range(30):
    lbl = ((X[:, None] - C[None]) ** 2).sum(-1).argmin(1)
    C = np.array([X[lbl == i].mean(0) if (lbl == i).any() else C[i] for i in range(k)])
rgb = np.array([np.median(px[lbl == i], 0) for i in range(k)])
for i in np.argsort(-np.bincount(lbl, minlength=k)):
    print('%02x%02x%02x' % tuple(int(v) for v in rgb[i]), f'{(lbl == i).mean():.3f}')
out = np.full(im.shape[:2] + (3,), 60, np.uint8); out[a] = rgb[lbl].astype(np.uint8)
Image.fromarray(out).save(sys.argv[3])
