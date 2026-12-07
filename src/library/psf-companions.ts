import { AppError } from '../errors';

/** PSF tags follow the reserved and compressed sections. Import dependencies by their exact names. */
export function psfLibraryNames(data: ArrayBuffer): string[] {
  const view = new DataView(data);
  if (view.byteLength < 21 || (view.getUint32(0) !== 0x50534621 && view.getUint32(0) !== 0x50534622)) return [];
  const tags = 16 + view.getUint32(4, true) + view.getUint32(8, true);
  if (tags + 5 > view.byteLength || view.getUint32(tags) !== 0x5b544147 || view.getUint8(tags + 4) !== 0x5d) return [];
  const text = new TextDecoder().decode(new Uint8Array(data, tags + 5, Math.min(64 * 1024, data.byteLength - tags - 5)));
  return Array.from(text.matchAll(/^_lib(?:[2-9]|[1-9]\d+)?[ \t]*=[ \t]*(.+)$/gim), ([, name]) => name.trim());
}

export function localPsfCompanions(data: ArrayBuffer, files: ReadonlyMap<string, ArrayBuffer>): Record<string, ArrayBuffer> {
  const companions: Record<string, ArrayBuffer> = Object.create(null);
  const visit = (bytes: ArrayBuffer, folder: string, depth: number) => {
    for (const reference of psfLibraryNames(bytes)) {
      const path = folder + reference.replaceAll('\\', '/');
      const parts = path.split('/');
      if (depth > 8 || parts.some((part) => !part || part === '.' || part === '..' || /[:\0]/.test(part))) {
        throw new AppError('CORRUPT_FILE', 'This track has an invalid companion path', { details: { reference } });
      }
      if (Object.hasOwn(companions, path)) continue;
      const name = parts[parts.length - 1];
      const companion = files.get(name);
      if (!companion) {
        throw new AppError('CORRUPT_FILE', `Add the companion file ${name} to play this track`, { details: { reference } });
      }
      companions[path] = companion;
      visit(companion, path.slice(0, path.lastIndexOf('/') + 1), depth + 1);
    }
  };
  visit(data, '', 0);
  return companions;
}
