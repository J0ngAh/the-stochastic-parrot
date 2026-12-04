# Contact sheet: one row per asset, one labelled cell per image. Rows are given as "label=img1,img2,..." arguments.
# Usage: uv run --with pillow art/contact.py out.png [--cell 220] "tiny=a.png,b.png" "polly=c.png,d.png" ...
import sys
from PIL import Image, ImageDraw
args = sys.argv[1:]
out = args.pop(0)
cell = 220
if args and args[0] == '--cell':
    cell = int(args[1]); args = args[2:]
rows = [(a.split('=', 1)[0], a.split('=', 1)[1].split(',')) for a in args]
cols = max(len(r[1]) for r in rows)
pad, label_h = 6, 18
sheet = Image.new('RGB', (cols * (cell + pad) + pad, len(rows) * (cell + label_h + pad) + pad), (24, 20, 18))
d = ImageDraw.Draw(sheet)
for ri, (label, imgs) in enumerate(rows):
    y = pad + ri * (cell + label_h + pad)
    for ci, path in enumerate(imgs):
        x = pad + ci * (cell + pad)
        im = Image.open(path).convert('RGBA')
        im.thumbnail((cell, cell), Image.LANCZOS if max(im.size) > cell else Image.NEAREST)
        if max(im.size) < cell:  # small renders (the 120 px gallery view) are scaled up, pixels kept
            k = cell // max(im.size); im = im.resize((im.width * k, im.height * k), Image.NEAREST)
        bg = Image.new('RGBA', (cell, cell), (60, 52, 46, 255))
        bg.alpha_composite(im, ((cell - im.width) // 2, (cell - im.height) // 2))
        sheet.paste(bg.convert('RGB'), (x, y + label_h))
        d.text((x + 2, y + 3), f'{label} {path.rsplit("/", 1)[-1].rsplit(".", 1)[0][-22:]}', fill=(230, 220, 200))
sheet.save(out)
print(out, sheet.size)
