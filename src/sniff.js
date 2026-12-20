// Names for files that aren't TIFFs, from their first bytes.

const ascii = (bytes, from, to) => String.fromCharCode(...bytes.subarray(from, to));

export function sniff(bytes, name = '') {
  const head = ascii(bytes, 0, 16);
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
  if (bytes.length === 0) return { id: 'empty', name: 'An empty file' };
  if (/^\s*(<!doctype html|<html|<head)/i.test(ascii(bytes, 0, 64))) return { id: 'html', name: 'A web page' };
  if (/^<\?xml[\s\S]*<Error>/.test(ascii(bytes, 0, 256))) return { id: 'storage-error', name: 'An error message from the storage service' };
  if (head.startsWith('version https://')) return { id: 'lfs', name: 'A Git LFS pointer' };
  if (head.startsWith('ZISRAWFILE')) return { id: 'czi', name: 'Zeiss CZI' };
  if (ascii(bytes, 128, 132) === 'DICM') return { id: 'dicom', name: 'DICOM' };
  if (bytes[0] === 0xda && bytes[1] === 0xce && bytes[2] === 0xbe && bytes[3] === 0x0a) return { id: 'nd2', name: 'Nikon ND2' };
  if (bytes[0] === 0x70 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 0 && extension === 'lif') return { id: 'lif', name: 'Leica LIF' };
  if (head.slice(1, 4) === 'HDF') return { id: 'hdf5', name: extension === 'ims' ? 'Imaris IMS' : 'HDF5' };
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    return extension === 'mrxs' ? { id: 'mrxs', name: '3DHISTECH MIRAX' } : { id: 'picture', name: 'JPEG' };
  }
  if (head.startsWith('\x89PNG')) return { id: 'picture', name: 'PNG' };
  if (head.startsWith('PK')) return { id: 'zip', name: 'ZIP archive' };
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return { id: 'gzip', name: 'Gzip archive' };
  return { id: 'unknown', name: 'An unknown format' };
}
