#!/bin/sh
# Check the shipped decoder files against the SHA-256 values in engine/BUILD.txt.
set -eu
cd "$(dirname "$0")/../engine"
grep -E '  (decoder\.wasm|decoder-module\.js)$' BUILD.txt | sha256sum -c -
