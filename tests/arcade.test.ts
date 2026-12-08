import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';
import { consoleDecoder } from '../src/audio/console-format';
import { AppError } from '../src/errors';

const module = new WebAssembly.Module(readFileSync(new URL('../public/console/arcade.wasm', import.meta.url)));

describe('arcade VGM', () => {
  it('refuses a tiny file that declares 64 MiB of sample ROMs', () => {
    // 336 bytes: two MultiPCM and two OKIM6295 chips, each given an empty 16 MiB ROM.
    const vgm = new Uint8Array(readFileSync(new URL('./fixtures/arcade-huge-rom.vgm', import.meta.url)));
    expect(consoleDecoder('VGM', vgm)).toBe('arcade');
    const e = new ConsoleEngine(module, 'VGM', '');
    expect(() => e.load(vgm, 48000)).toThrow(AppError);
    expect(e.memoryBytes).toBeLessThan(16 * 1024 * 1024);
    e.dispose();
  });
});
