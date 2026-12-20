"""Compare what the page reports with tifffile and OpenSlide.

usage: python compare.py SLIDE [SLIDE...]

Prints one line per slide and field that differs, then a Markdown table.
Needs tifffile and openslide-python, and Node for the page's own readers.
"""

import json
import pathlib
import subprocess
import sys

import openslide
import tifffile

HERE = pathlib.Path(__file__).parent


def page_report(path):
    out = subprocess.run(
        ["node", str(HERE / "report.js"), str(path)], capture_output=True, text=True, check=True
    )
    return json.loads(out.stdout)


def compare(path):
    """Yields (reader, field, page value, reader value)."""
    ours = page_report(path)
    levels = [(l["width"], l["height"]) for l in ours["levels"]]
    with tifffile.TiffFile(path) as tif:
        pages = {(p.imagewidth, p.imagelength): p for p in tif.pages}
        for ifd in tif.pages:
            for sub in ifd.pages or []:
                pages.setdefault((sub.imagewidth, sub.imagelength), sub)
        for level in ours["levels"]:
            page = pages.get((level["width"], level["height"]))
            if page is None:
                yield "tifffile", "level", (level["width"], level["height"]), None
                continue
            tile = (page.tilewidth, page.tilelength) if page.is_tiled else None
            yield "tifffile", "tile size", (level["tileWidth"], level["tileHeight"]) if level["tiled"] else None, tile
            yield "tifffile", "compression", level["compression"], int(page.compression)
            yield "tifffile", "pixel type", ours["pixelType"], str(page.dtype)
        series = tif.series[0]
        yield "tifffile", "levels", levels, [
            (l.shape[l.axes.index("X")], l.shape[l.axes.index("Y")]) for l in series.levels
        ]
    try:
        slide = openslide.OpenSlide(str(path))
    except openslide.OpenSlideError:
        return
    with slide:
        yield "OpenSlide", "levels", levels, list(slide.level_dimensions)
        size = ours.get("pixelSize")
        mpp = slide.properties.get("openslide.mpp-x")
        yield "OpenSlide", "pixel size", size and round(size["x"], 6), mpp and round(float(mpp), 6)
        power = slide.properties.get("openslide.objective-power")
        yield "OpenSlide", "magnification", ours.get("magnification"), power and float(power)


def main():
    rows = []
    for path in sys.argv[1:]:
        checks = list(compare(path))
        bad = [c for c in checks if c[2] != c[3]]
        name = pathlib.Path(path).name
        for reader, field, mine, theirs in bad:
            print(f"{name}: {field}: page {mine}, {reader} {theirs}")
        rows.append(f"| {name} | {len(checks) - len(bad)} of {len(checks)} |")
    print("\n| Slide | Values that match |\n| --- | --- |")
    print("\n".join(rows))


if __name__ == "__main__":
    main()
