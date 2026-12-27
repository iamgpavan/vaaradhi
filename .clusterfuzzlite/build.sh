#!/bin/bash -eu
# Build every fuzz target in src-tauri/fuzz and hand them to ClusterFuzzLite.
cd "$SRC/vaaradhi/src-tauri"
cargo fuzz build -O --features libfuzzer
for t in sql_danger params_bind import_csv import_json; do
  cp "fuzz/target/x86_64-unknown-linux-gnu/release/$t" "$OUT/"
done
