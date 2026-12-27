/**
 * KMZ packaging: a ZIP archive holding one deflate-compressed `doc.kml`, as Google Earth,
 * ATAK/WinTAK and Avenza expect. Heat-pixel KML compresses about tenfold, which matters on
 * a phone with one bar of signal. Uses the platform CompressionStream (Workers and Node).
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; ++index) {
    let value = index;
    for (let bit = 0; bit < 8; ++bit) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** MS-DOS date and time fields used by ZIP headers. */
function dosDateTime(date: Date): { time: number; day: number } {
  const year = Math.max(1980, date.getUTCFullYear());
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2),
    day: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate()
  };
}

interface Entry {
  name: Uint8Array;
  crc: number;
  size: number;
  compressed: Uint8Array;
  stamp: { time: number; day: number };
}

function localHeader(entry: Entry): Uint8Array {
  const header = new Uint8Array(30 + entry.name.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0x0800, true); // UTF-8 names
  view.setUint16(8, 8, true); // deflate
  view.setUint16(10, entry.stamp.time, true);
  view.setUint16(12, entry.stamp.day, true);
  view.setUint32(14, entry.crc, true);
  view.setUint32(18, entry.compressed.length, true);
  view.setUint32(22, entry.size, true);
  view.setUint16(26, entry.name.length, true);
  header.set(entry.name, 30);
  return header;
}

function centralHeader(entry: Entry, offset: number): Uint8Array {
  const header = new Uint8Array(46 + entry.name.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0x0800, true);
  view.setUint16(10, 8, true);
  view.setUint16(12, entry.stamp.time, true);
  view.setUint16(14, entry.stamp.day, true);
  view.setUint32(16, entry.crc, true);
  view.setUint32(20, entry.compressed.length, true);
  view.setUint32(24, entry.size, true);
  view.setUint16(28, entry.name.length, true);
  view.setUint32(42, offset, true);
  header.set(entry.name, 46);
  return header;
}

function endRecord(centralSize: number, centralOffset: number): Uint8Array {
  const record = new Uint8Array(22);
  const view = new DataView(record.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, 1, true);
  view.setUint16(10, 1, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  return record;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export async function kmzOf(kml: string, modified: Date): Promise<Uint8Array> {
  const data = new TextEncoder().encode(kml);
  const entry: Entry = {
    name: new TextEncoder().encode('doc.kml'),
    crc: crc32(data),
    size: data.length,
    compressed: await deflateRaw(data),
    stamp: dosDateTime(modified)
  };
  const local = localHeader(entry);
  const central = centralHeader(entry, 0);
  const centralOffset = local.length + entry.compressed.length;
  return concat([local, entry.compressed, central, endRecord(central.length, centralOffset)]);
}
