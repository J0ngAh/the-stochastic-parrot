# Draw a labelled 0.05 m grid over grid.py's renders. Usage: uv run --with pillow gridlines.py <png> <scale> <mid_z>
import sys
from PIL import Image, ImageDraw
path, scale, mid = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
im = Image.open(path).convert('RGB'); d = ImageDraw.Draw(im); n = im.width
ppm = n / scale  # pixels per metre
for i in range(-40, 41):
    m = i * 0.05; x = n / 2 + m * ppm; y = n / 2 - (m) * ppm
    strong = i % 2 == 0
    if 0 <= x < n: d.line([(x, 0), (x, n)], fill=(90, 160, 255) if strong else (50, 80, 120), width=1)
    if 0 <= y < n: d.line([(0, y), (n, y)], fill=(255, 140, 90) if strong else (120, 70, 50), width=1)
    if strong and 0 <= x < n: d.text((x + 2, 2), f'{m:+.1f}', fill=(150, 200, 255))
    z = mid + m
    if strong and 0 <= y < n: d.text((2, y + 1), f'{z:.1f}', fill=(255, 190, 150))
im.save(path)
