# Arcade VGM decoder

The standalone WASI decoder uses the following BSD-3-Clause components. The [binary redistribution notice](../public/console/arcade.LICENSE.txt) ships beside `arcade.wasm`.

- [libvgm revision b27cbcd](https://github.com/ValleyBell/libvgm/tree/b27cbcd54955513c4a4d88b5f5ebd9e853acca0d) provides the individually licensed MAME MultiPCM, OKIM6295 and OKI ADPCM cores compiled by this build.
- [ymfm revision 3057ed7](https://github.com/aaronsgiles/ymfm/tree/3057ed73426ab3de76e76e145834002c1a265ca1) provides the YM2151 core.

Rebuild with wasi-sdk 25 and checkouts of those revisions.

```bash
WASI_SDK=/path/to/wasi-sdk-25 LIBVGM=/path/to/libvgm YMFM=/path/to/ymfm bash native/arcade-build.sh
```

For beat matching, the decoder can pace the logged register writes faster or slower (`dj_tempo`); the chips keep their clocks, so pitch is not affected.

The decoder reads uncompressed VGM. The app inflates VGZ before handing it to the decoder.
