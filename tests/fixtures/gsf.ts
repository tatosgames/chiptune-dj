/**
 * Game Boy Advance test song (original, CC0, no game data): a small ARM program that plays all six channels at
 * once. The two pulse channels, the wave channel and the noise channel sound from the start; eight software voices
 * are mixed into the two sample channels (Direct Sound A and B). ROM is the program in tests/fixtures/gsf-rom, built with
 *   clang --target=armv4t-none-eabi -mcpu=arm7tdmi -marm -O2 -ffreestanding -fno-builtin -c mix.c
 *   clang --target=armv4t-none-eabi -mcpu=arm7tdmi -c start.s
 *   ld.lld -T link.ld start.o mix.o -o rom.elf && llvm-objcopy -O binary rom.elf rom.bin
 */
import { crc32, deflateSync } from 'node:zlib';

const ROM = 'AAAAewEAAABAAAAAAQAAACAAn+UDFKDjHCCf5QIAUeEEMJA0BDCBNPv//zoM0J/lDACf5RD/L+FIAAAITAYAAwB/AAMAAAADZNBN4hgGn+V/YKDj/i2g4/8woOMAEKDjAHCg4wFshuMDKYLj/zyD44AAV+MCUEbiAmCgMQIgguKBAHXjA0AG4KRnhuAfQAHiBxCB4qZghOAQYEbiB2DA5wFwh+IFYKDh8P//GsZAoON3IKDjgBCg47QFn+W45Z/lOWCg47TFn+UBQ4Tj/yyC4wNqhuOyFEThtiRE4Q4goOO7LILjtCRE4YAln+VAMILitDZE4YY8oOOyNkThviVE4YcsoOO6JUThQCCg47YlROHxIKDjNyyC47YjROFuLqDjAiqC47QjROHTIKDjFSyC47IjROHCIKDjASuC47AjROG1IKDjcyyC474iROGpL6DjBiqC47wiROGXIKDjUSyC47oiROGGIKDjASmC47giROECKqDjthVE4bQlROGFLKDjsiVE4Q8qoOO+JEThISCg4wIpguO6JEThey+g4z8rguO6I8ThACCg47wTxOGwIMThvCDE4QAQkOW4BJ/lkWAj4CMUDuCTYCXgAhmB4mBQjeUAEIzllWAh4CE0DuACOYPiBDCM5ZFgI+CTYCHgXDCN5SE0DuCRYCrgAjmD4ppgIeAIMIzlITQO4JFgKeACOYPimWAh4AwwjOUhNA7gkWAo4AI5g+KYYCHgEDCM5SE0DuCRYCXgAjmD4hQwjOWVYCPgIxQO4AIZgeIYEIzlk2Ah4JFgJ+CXYCPgFASf5Sd0DuAA4KDjAnmH4hxwjOUUdJ/lAMCg4wAwgOUEBJ/lCgAE5SYAROIEAI3lBgAE5fgDn+WwcMThAgCE5SIAROIAAI3lBgCE5bxwxOEPcKDjYACd5SEUB+AgZAfgEACG4ywAjeVcAJ3lIGQH4BAAhuMqZAfgAKCg4ygAjeUQAIbjKWQH4ACQoOMkAI3lEACG4yhkB+AAgKDjIACN5RAAhuMlZAfgHACN5RAAhuMQYIHjIxQH4AAwoOMAcKDjEBCB4wwwjeUYAI3lFGCN5RAQjeUAEKDjYBCN5bBcVOGgAFXj/P//GgIQoOEBIKDjAQBT4w4AABosA5/lACCg49k9oOOwIMThvCDE4QI5g+MKAATlBACd5QYABOUQA5/lsDDE4QIAhOUAAJ3lBgCE5bwwxOH4Ap/lgjKC4AggjeUBQKDhBxCg4QhwoOFggJ3lAGCg4wMCgOBUAI3lyAKf5QMCgOBQAI3luAKf5QAgkOVMII3lBCCQ5UggjeUIIJDlRCCN5QwgkOVAII3lECCQ5TwgjeUUIJDlOCCN5RggkOUcAJDlNCCN5TAAjeVMAJ3lXCKf5VhwjeX/cKDjAICI4CwAneUoWAfgBVCC4NBQ1eGQBQPgRACd5VwwjeUAoIrgJACd5SpYB+ABcKDhBBCg4VxAneUFUILg0FDV4ZBFI+D/AKDjAUCg4QcQoOFYcJ3lYDCN5TwwneVgUJ3lA8CM4Cw4AOAcAJ3lAzCC4NAw0+GQUyLgNACd5RRQneVcII3lzCGf5QAQgeD/AKDjIQgA4AAAguBcIJ3l0ADQ4ZUgI+CsIZ/lKFCd5UMDoOF/AFDjfwCg40MDoLF/MODjgABw4wMAoNFQMJ3lBgDD50gAneUA4I7g/wCg4y4IAOAAAILg0ADQ4ZUAA+BAAJ3lYDCN5SAwneVgUJ3lAJCJ4P8AoOMpCADgAACC4NAA0OGTUCLgOACd5RgwneVcII3lMCGf5VxQneUAcIfg/wCg4ycIAOAAAILg0ADQ4ZNQIuAwAJ3lYCCN5Qghn+VgMJ3lAECE4P8AoOMkCADgAACC4BAgneXQANDhkjAl4FQwneV/IODjRQOg4X8AUON/AKDjRQOgsYAAcOMCAKDRBgDD5wFghuIhDlbjlP//GgwAneUEIKDhxkCg42CAjeUHgKDhAXCg4QFDhOMBAIDiDwAQ4wwAjeUdAAAakACf5ZBgn+U5EKDjAxqB4wAAkOWQFiPgHACg4yMDAOCTFiXgdDCf5VwAjeVwAJ/lXGCd5SU0A+ACOYPiBjCA51Rgn+WVFiDgAVCg4f8QoOMHHIHjIDQB4AI5g+OyNkThkFYj4CwAn+UAMIDlIwQB4AIJgOO6BUThsAxU4aAAUOP8//8KCDCd5WAQneUw///qTAYAA0Dw//9IBgADbU7GQf//AwBMBwADAAAAAkC2//8gBAACOTAAAA==';

function words(values: number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => buffer.writeUInt32LE(value >>> 0, i * 4));
  return buffer;
}

/** A GSF file (PSF version 0x22) holding one ROM section at the cartridge base. */
export function writeTestGsf(tags = 'title=Six channels\nlength=0:20\nfade=2\n'): Uint8Array {
  const rom = Buffer.from(ROM, 'base64');
  const packed = deflateSync(Buffer.concat([words([0x08000000, 0, rom.length]), rom]));
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x50, 0x53, 0x46, 0x22]), words([0, packed.length, crc32(packed)]), packed, Buffer.from('[TAG]\n' + tags),
  ]));
}
