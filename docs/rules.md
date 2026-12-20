# Where the answers come from

Each rule was read from the viewer's source and then tried in the viewer itself,
on 20 December 2026. Where only one of the two was done, it says so. Viewers
change, so a rule here can go out of date. If one has, please open an issue.

## OpenSeadragon with GeoTIFFTileSource 2.3.2

Tried on a local page with OpenSeadragon 6, zooming to full resolution to make
sure tiles load at every level.

| File | Expected | What happened |
| --- | --- | --- |
| Aperio SVS, JPEG (CMU-1) | opens | tiles load at every level |
| Aperio SVS, JPEG 2000 (CMU-1-JP2K-33005) | needs a decoder | only the thumbnail loads, no slide tiles |
| Hamamatsu NDPI (CMU-1) | won't open | only the smallest level loads |
| Leica SCN (Leica-1) | opens | tiles load at every level |
| Ventana BIF (Ventana-1) | partly | opens with doubled seams where tiles overlap |
| `zstd.ome.tif` | won't open | no tiles. It uses geotiff.js 2, and Zstandard came in version 3 |
| `halves.ome.tif`, 3 channels of uint16 | partly | draws the first channel in grey |
| float32 and uint32 TIFF | won't open | tiles load, but the picture is black |
| `flat.ome.tif`, 12,000 px with no pyramid | partly | every tile loads to show the overview |

Read from the source, not tried on a real slide: pyramids in SubIFDs are ignored,
and levels whose proportions differ by more than 1.5% are treated as separate pictures.

## Avivator, with Viv 0.23

Tried on the hosted Avivator.

| File | Expected | What happened |
| --- | --- | --- |
| `halves.ome.tif` | opens | correct at every zoom |
| OME-TIFF, 4,096 px, levels shrinking by four | partly | zoomed out, the picture is drawn at a quarter of its size in the top left corner. The same image with halved levels fills the frame. Viv assumes each level is half the one above. A file small enough to fit its levels in one tile can look right |
| `zstd.ome.tif` | won't open | `Unknown compression method identifier: 50000` |
| `jpeg2000.ome.tif` | needs a decoder | `Unknown compression method identifier: 34712` |
| `pyramid.tif`, RGB | won't open | `Multiple samples per pixel in tiff not supported as part of a multi-tiff` |
| Aperio SVS by URL | won't open | treated as Zarr because of its name, then fails |
| OME-Zarr 0.4 (IDR 6001240) | opens | opens |

The reader is picked from the file name: `.ome.tif`, then `.tif`, and anything
else is taken for Zarr. So an OME-TIFF named `slide.tif` loses its pyramid.

## vizarr

Tried on the hosted page. OME-Zarr 0.4 and 0.5 both open. The outer folder that
bioformats2raw writes (`wrapper.zarr`) gives "Please open in ome-ngff-validator",
and opens with `/0` added. Avivator opens the outer folder as it is. Read from the
source only: plates are supported, and `jpeg2k` chunks have a decoder.

## No pyramid

With a single level, every pixel has to load before the overview shows. Up to
about 8,000 px wide that is fine. Above it the answer is "partly". Above a billion
pixels it is "no", because the decoded picture would need 4 GB in one browser tab.
Both limits are choices, not something the viewers state.

## Servers

| Answer | How it is found |
| --- | --- |
| No CORS | the request fails, but the same address answers a `no-cors` HEAD |
| CORS without Range | a plain GET works and a GET with Range doesn't. Current browsers send simple ranges without asking first, so this mostly shows up in older ones |
| Ranges ignored | a Range request comes back with status 200 |
| HEAD refused | reported, but it only matters for sharded Zarr, where zarrita asks for the size first |
| Cut-off file | the tile offsets point past the end of the file |

## Pixel size

The order is the vendor's own field, then the TIFF resolution tag. A tag of 1200
dpi or less is taken to be a print setting. If the two differ by more than 5%, the
page shows both.
