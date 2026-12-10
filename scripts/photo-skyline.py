"""Turns skylines/frauenkirche.jpg into skylines/frauenkirche.txt: the photo,
mirrored, cut to the header's grid in two layers. The Frauenkirche, drawn
narrower and taller than in the photo, stands at full height. The rest of
the city is a lower strip of rooftops with its towers (the Rathaus, Alter
Peter) rising from it. Only the chart ramp's characters are used, shaded by
how bright a wall is in the photo.

Source: Munich from above, the owner's own photo, used with permission.
Run: python3 scripts/photo-skyline.py (needs Pillow)
"""
from PIL import Image, ImageOps

COLS, ROWS = 209, 15  # header grid: 880 px / 4.2 px cells, rows above the zero line
CHURCH = (0.19, 0, 0.45, 0.85)  # the towers and part of the roof, as fractions of the mirrored photo
CHURCH_COLS = 22  # about 0.7 of its true width on the grid
BAND_TOP, BAND_BOTTOM, BAND_ROWS = 0.3, 0.57, 7  # ends just under the horizon, on the zero line
CHURCH_RAMP = "=+#"  # shadow to light, the chart's data characters
BAND_RAMP = "="  # one light step, so the city stays behind the church and the line


def is_sky(p):
    # Sky is bright and not warmer than blue: haze and clouds stay sky;
    # brick, copper domes and dark roofs do not.
    return sum(p) / 3 > 135 and p[2] - p[0] > -5


def cells(image, cols, rows, ramp, share, level_horizon=False):
    """The image's buildings on a grid of `ramp` characters, lit walls dense,
    shadowed ones light. Below a column's top building cell everything counts
    as building, so haze leaves no holes; `level_horizon` raises every column
    to the most common height, so the city is a level rooftop strip with its
    towers rising from it."""
    pixels = list(image.getdata())
    mask = Image.new("L", image.size)
    mask.putdata([0 if is_sky(p) else 255 for p in pixels])
    lit = Image.new("L", image.size)
    lit.putdata([0 if is_sky(p) else round(sum(p) / 3) for p in pixels])
    grid = mask.resize((cols, rows), Image.BOX)
    light = lit.resize((cols, rows), Image.BOX)
    # A cell counts as building above `share`, low enough that thin spires survive.
    top = [next((r for r in range(rows) if grid.getpixel((c, r)) > share * 255), rows) for c in range(cols)]
    if level_horizon:
        horizon = max(set(top), key=top.count)
        top = [min(t, horizon) for t in top]
    # The building's own brightness in a cell, ignoring its sky.
    level = {(c, r): light.getpixel((c, r)) / max(1, grid.getpixel((c, r))) for c in range(cols) for r in range(top[c], rows)}
    lo, hi = min(level.values()), max(level.values())
    char = lambda v: ramp[min(len(ramp) - 1, int((v - lo) / (hi - lo + 1e-9) * len(ramp)))]
    return ["".join(char(level[c, r]) if (c, r) in level else " " for c in range(cols)) for r in range(rows)]


photo = ImageOps.mirror(Image.open("skylines/frauenkirche.jpg").convert("RGB"))
w, h = photo.size
px = lambda x0, y0, x1, y1: (round(x0 * w), round(y0 * h), round(x1 * w), round(y1 * h))

# The band is the photo without the church, the two sides joined at the seam.
left = photo.crop(px(0, BAND_TOP, CHURCH[0], BAND_BOTTOM))
right = photo.crop(px(CHURCH[2], BAND_TOP, 1, BAND_BOTTOM))
band_image = Image.new("RGB", (left.width + right.width, left.height))
band_image.paste(left, (0, 0))
band_image.paste(right, (left.width, 0))
band = cells(band_image, COLS - CHURCH_COLS, BAND_ROWS, BAND_RAMP, 0.15, level_horizon=True)
seam = round(left.width / band_image.width * (COLS - CHURCH_COLS))
church = cells(photo.crop(px(*CHURCH)), CHURCH_COLS, ROWS, CHURCH_RAMP, 0.3)

lines = []
for r in range(ROWS):
    b = band[r - (ROWS - BAND_ROWS)] if r >= ROWS - BAND_ROWS else " " * (COLS - CHURCH_COLS)
    line = (b[:seam] + church[r] + b[seam:]).ljust(COLS)
    lines.append(line.rstrip())
assert len(lines) == ROWS and all(len(line) <= COLS and set(line) <= set(" =+#") for line in lines)
open("skylines/frauenkirche.txt", "w").write("\n".join(lines) + "\n")
print("\n".join(lines))
