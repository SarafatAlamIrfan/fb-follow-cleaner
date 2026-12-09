// Minimal streaming ZIP reader (stored + deflate, ZIP64 aware).
// Reads only the entries we ask for, so multi-GB Facebook archives are fine.

export async function listZip(file) {
  const size = file.size;
  const tailLen = Math.min(size, 65557 + 20);
  const tail = new DataView(await file.slice(size - tailLen).arrayBuffer());
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error(`${file.name} is not a valid zip file`);

  let count = tail.getUint16(eocd + 10, true);
  let cdSize = tail.getUint32(eocd + 12, true);
  let cdOffset = tail.getUint32(eocd + 16, true);

  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc >= 0 && tail.getUint32(loc, true) === 0x07064b50) {
      const z64Off = Number(tail.getBigUint64(loc + 8, true));
      const z = new DataView(await file.slice(z64Off, z64Off + 56).arrayBuffer());
      if (z.getUint32(0, true) === 0x06064b50) {
        count = Number(z.getBigUint64(32, true));
        cdSize = Number(z.getBigUint64(40, true));
        cdOffset = Number(z.getBigUint64(48, true));
      }
    }
  }

  const cd = new DataView(await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
  const utf8 = new TextDecoder('utf-8');
  const entries = [];
  let p = 0;
  for (let i = 0; i < count && p + 46 <= cd.byteLength; i++) {
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const flags = cd.getUint16(p + 8, true);
    const method = cd.getUint16(p + 10, true);
    let compSize = cd.getUint32(p + 20, true);
    let uncompSize = cd.getUint32(p + 24, true);
    const nameLen = cd.getUint16(p + 28, true);
    const extraLen = cd.getUint16(p + 30, true);
    const commentLen = cd.getUint16(p + 32, true);
    let localOff = cd.getUint32(p + 42, true);
    const name = utf8.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));

    let e = p + 46 + nameLen;
    const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const id = cd.getUint16(e, true);
      const len = cd.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (uncompSize === 0xffffffff) { uncompSize = Number(cd.getBigUint64(q, true)); q += 8; }
        if (compSize === 0xffffffff) { compSize = Number(cd.getBigUint64(q, true)); q += 8; }
        if (localOff === 0xffffffff) { localOff = Number(cd.getBigUint64(q, true)); q += 8; }
      }
      e += 4 + len;
    }
    if (!name.endsWith('/')) entries.push({ name, method, compSize, uncompSize, localOff, flags });
    p = eEnd + commentLen;
  }
  return entries;
}

export async function readZipEntryText(file, entry) {
  if (entry.flags & 1) throw new Error('Encrypted zip files are not supported');
  const h = new DataView(await file.slice(entry.localOff, entry.localOff + 30).arrayBuffer());
  if (h.getUint32(0, true) !== 0x04034b50) throw new Error(`Corrupt zip entry: ${entry.name}`);
  const start = entry.localOff + 30 + h.getUint16(26, true) + h.getUint16(28, true);
  const blob = file.slice(start, start + entry.compSize);
  if (entry.method === 0) return blob.text();
  if (entry.method === 8) {
    const stream = blob.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Response(stream).text();
  }
  throw new Error(`Unsupported compression (method ${entry.method}) in ${entry.name}`);
}
