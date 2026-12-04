# Flood-fill the flat background from the image border into transparency, with a soft 1px edge.
import sys
from collections import deque
from PIL import Image, ImageFilter
args = [a for a in sys.argv[1:] if a != '--islands']
src, dst, tol = args[0], args[1], int(args[2]) if len(args) > 2 else 18
islands = '--islands' in sys.argv  # props only: characters have light patches that match the background
im = Image.open(src).convert('RGB'); w, h = im.size; px = im.load()
border = [px[x, 0] for x in range(w)] + [px[x, h - 1] for x in range(w)]
bg = tuple(sorted(c[i] for c in border)[len(border) // 2] for i in range(3))
near = lambda c: max(abs(c[i] - bg[i]) for i in range(3)) <= tol
mask = Image.new('L', (w, h), 255); m = mask.load()
q = deque((x, y) for x in range(w) for y in (0, h - 1)); q.extend((x, y) for y in range(h) for x in (0, w - 1))
seen = set()
while q:
    x, y = q.popleft()
    if (x, y) in seen or not (0 <= x < w and 0 <= y < h): continue
    seen.add((x, y))
    if not near(px[x, y]): continue
    m[x, y] = 0
    q.extend(((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)))
# Enclosed gaps (inside handles, under tables) never touch the border: clear islands that match the background
# tightly and are big enough not to be a highlight on the figure.
itol, imin = max(6, tol // 2), 150
for y0 in range(h if islands else 0):
    for x0 in range(w):
        if not islands or m[x0, y0] == 0 or (x0, y0) in seen or max(abs(px[x0, y0][i] - bg[i]) for i in range(3)) > itol: continue
        island, st = [], [(x0, y0)]; seen.add((x0, y0))
        while st:
            x, y = st.pop(); island.append((x, y))
            for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
                if 0 <= nx < w and 0 <= ny < h and (nx, ny) not in seen and max(abs(px[nx, ny][i] - bg[i]) for i in range(3)) <= itol:
                    seen.add((nx, ny)); st.append((nx, ny))
        if len(island) >= imin:
            for x, y in island: m[x, y] = 0
mask = mask.filter(ImageFilter.MinFilter(3)).filter(ImageFilter.GaussianBlur(0.8))
out = im.convert('RGBA'); out.putalpha(mask)
bbox = mask.getbbox(); out = out.crop(bbox)
side = int(max(out.size) * 1.1); canvas = Image.new('RGBA', (side, side), (0, 0, 0, 0))
canvas.paste(out, ((side - out.size[0]) // 2, (side - out.size[1]) // 2)); canvas.save(dst)
print('bg', bg, 'kept', sum(1 for v in mask.get_flattened_data() if v > 128), 'px of', w * h, '->', dst, canvas.size)
