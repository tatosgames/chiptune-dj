# USF decoder source and licence

`public/console/usf.wasm` is a standalone WASI reactor for USF and MiniUSF audio. It contains LazyUSF2 and its Mupen64Plus components under GPL-2.0 and compatible terms, PSFLib under MIT, and zlib under the zlib licence.

The public [licence notices](../public/console/usf.LICENSE.txt) and [corresponding source archive](../public/console/usf-source.tar.gz) accompany the WASM. The archive contains the decoder sources and build script.

- LazyUSF2 and PSFLib sources come from [Chip Player JS revision 5e25afd](https://github.com/mmontag/chip-player-js/tree/5e25afd6d50ecd5de1a52e01d36ac1e74feccb53).
- zlib comes from [revision 51b7f2a](https://github.com/madler/zlib/tree/51b7f2abdade71cd9bb0e7a373ef2610ec6f9daf) (1.3.1).
- The compiler is [wasi-sdk 25](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-25).

Run the following command at the root of the extracted source archive:

```bash
WASI_SDK=/path/to/wasi-sdk-25 CHIP_PLAYER_JS="$PWD/chip-player-js" ZLIB="$PWD/zlib" bash native/usf-build.sh
```

The result is `public/console/usf.wasm`.
