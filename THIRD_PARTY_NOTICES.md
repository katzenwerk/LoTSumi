# Third-party notices

LoTSumi's own code is MIT licensed (see `LICENSE`). It includes or builds on
the following.

## FFmpeg 7.1.5 (LGPL 2.1 or later)

`engine/decoder.wasm` statically links FFmpeg libraries (libavformat,
libavcodec, libavutil, libswresample), configured with `--disable-gpl
--disable-version3 --disable-nonfree` and only the MPEG-TS demuxer and the
MPEG-2 Video and AAC decoders (see `engine/BUILD.txt`). FFmpeg is licensed
under the GNU Lesser General Public License, version 2.1 or later; the text
is in `engine/COPYING.LGPLv2.1`. FFmpeg's source is
https://ffmpeg.org/releases/ffmpeg-7.1.5.tar.xz (SHA-256
`de668509caf9e35e3cd162473441fdb29538c6d96ed080292b3cf9e6fc5d558f`).
`engine/build.sh` rebuilds `decoder.wasm` from that source and
`engine/decoder.c`, so the library can be replaced and relinked.
FFmpeg is a trademark of Fabrice Bellard, originator of the FFmpeg project.

## Emscripten 4.0.23 (MIT / University of Illinois NCSA), musl, compiler-rt

The WASM was built with Emscripten; `engine/decoder-module.js` is its
generated glue code, and the binary contains the musl C library and
compiler-rt. Their notices are in `engine/NOTICE.emscripten.txt`.

For what exactly `decoder.wasm` contains, the FFmpeg source and build recipe,
and how to verify the build, see `docs/licenses.md`.

## aribb24.js 2.0.25 (MIT)

The demo bundles aribb24.js by monyone (https://github.com/monyone/aribb24.js)
for ARIB caption rendering: `demo/vendor/aribb24.js`, licence in
`demo/vendor/LICENSE.aribb24`.

## Ideas referenced (code not copied)

VLC の IVTC（algo_ivtc.c）と FFmpeg の fieldmatch は、考え方を参照したものです（コードは写していない）。
実装は `docs/ivtc-spec.md` の仕様から書き起こし、しきい値は自前の測定で決めています。

The inverse telecine design was informed by the ideas of VLC's IVTC filter
(algo_ivtc.c, LGPL 2.1 or later) and of FFmpeg's fieldmatch; code was not
copied. The implementation was written from the specification in
`docs/ivtc-spec.md`, with thresholds chosen from our own measurements.
