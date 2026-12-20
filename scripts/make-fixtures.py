"""Write the synthetic slides in test/fixtures. Needs numpy, tifffile and imagecodecs."""

import pathlib

import numpy as np
import tifffile

OUT = pathlib.Path(__file__).parent.parent / "test" / "fixtures"


def picture(size, phase=0.0):
    """Smooth enough to compress, uneven enough to show a misplaced level."""
    y, x = np.mgrid[0:size, 0:size] / size
    wave = np.sin((x * 3 + phase) * 6.283) * np.cos((y * 2 + phase) * 6.283)
    corner = ((x < 0.25) & (y < 0.25)) * 0.8
    return np.clip(wave * 0.3 + 0.4 + corner, 0, 1)


def channels(size):
    planes = np.stack([picture(size, p) for p in (0, 0.2, 0.4)])
    return (np.round(planes * 60) * 1000).astype("uint16")


def rgb(size):
    return (np.round(np.moveaxis(1 - channels(size) / 120000, 0, -1) * 15) * 17).astype("uint8")


def ome(name, size=1024, steps=(1, 2, 4), **kwargs):
    data = channels(size)
    options = {"tile": (256, 256), "photometric": "minisblack", "compression": "zlib", **kwargs}
    meta = {
        "axes": "CYX",
        "PhysicalSizeX": 0.325,
        "PhysicalSizeXUnit": "µm",
        "PhysicalSizeY": 0.325,
        "PhysicalSizeYUnit": "µm",
        "Channel": {"Name": ["DAPI", "CD3", "CD8"]},
    }
    with tifffile.TiffWriter(OUT / name, ome=True) as tif:
        tif.write(data, subifds=len(steps) - 1, metadata=meta, **options)
        for step in steps[1:]:
            tif.write(data[:, ::step, ::step], subfiletype=1, metadata=None, **options)


def brightfield(name, size=1024, steps=(1, 2, 4), resolution=None, **kwargs):
    data = rgb(size)
    options = {"tile": (256, 256), "photometric": "rgb", "compression": "zlib", "metadata": None, **kwargs}
    with tifffile.TiffWriter(OUT / name, ome=False, byteorder=kwargs.pop("byteorder", None)) as tif:
        for step in steps:
            options.pop("byteorder", None)
            scaled = None if resolution is None else (resolution / step, resolution / step)
            tif.write(
                data[::step, ::step],
                subfiletype=int(step > 1),
                resolution=scaled,
                resolutionunit="CENTIMETER" if scaled else None,
                **options,
            )


def main():
    OUT.mkdir(exist_ok=True)
    ome("halves.ome.tif")
    ome("quarters.ome.tif", steps=(1, 4, 16))
    ome("zstd.ome.tif", compression="zstd")
    ome("jpeg2000.ome.tif", size=512, steps=(1, 2), compression="jpeg2000")
    brightfield("pyramid.tif", resolution=20000)  # 0.5 µm
    brightfield("print-dpi.tif", steps=(1,), resolution=300 / 2.54)
    brightfield("big-endian.tif", resolution=20000, byteorder=">")
    with tifffile.TiffWriter(OUT / "conflict.ome.tif", ome=True) as tif:
        tif.write(
            rgb(512),
            tile=(256, 256),
            photometric="rgb",
            compression="zlib",
            resolution=(40000, 40000),  # 0.25 µm, against 0.5 below
            resolutionunit="CENTIMETER",
            metadata={"axes": "YXS", "PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5},
        )
    # Two tiled levels, then an untiled thumbnail of the same shape.
    data = rgb(1024)
    with tifffile.TiffWriter(OUT / "thumbnail.tif", ome=False) as tif:
        options = {"photometric": "rgb", "compression": "zlib", "metadata": None}
        tif.write(data, tile=(256, 256), **options)
        tif.write(data[::2, ::2], tile=(256, 256), subfiletype=1, **options)
        tif.write(data[:1000:5, :1000:5], **options)
    tifffile.imwrite(
        OUT / "imagej.tif",
        channels(256),
        imagej=True,
        resolution=(1 / 0.65, 1 / 0.65),
        metadata={"unit": "um", "axes": "CYX"},
    )
    # 12,000 pixels wide with no pyramid. Blank tiles, so the file stays small.
    tifffile.imwrite(
        OUT / "flat.ome.tif",
        np.zeros((12000, 12000), "uint8"),
        tile=(1024, 1024),
        compression="zlib",
        metadata={"axes": "YX"},
    )
    whole = (OUT / "pyramid.tif").read_bytes()
    (OUT / "cut-off.tif").write_bytes(whole[: len(whole) * 2 // 3])
    for path in sorted(OUT.glob("*.tif")):
        print(f"{path.stat().st_size / 1000:8.1f} KB  {path.name}")


if __name__ == "__main__":
    main()
