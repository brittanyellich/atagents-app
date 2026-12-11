#!/bin/sh
# Builds a disposable vlPDS (current Spaces protocol) for local acceptance.
# Usage: build.sh [vlpds-git-checkout]   (default: fetch from GitHub)
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
rev=${VLPDS_REV:-f6c464e}
cache=${ATAGENTS_PDS_DIR:-"${XDG_CACHE_HOME:-$HOME/.cache}/atagents-app/pds"}
mkdir -p "$cache"
scratch=$(mktemp -d "$cache/source.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
if [ "$#" -eq 1 ]; then
  source=$1
else
  source="$scratch/checkout"
  git clone -q --filter=blob:none https://github.com/jazware/vlpds.git "$source"
fi
git -C "$source" archive "$rev" | tar -x -C "$scratch"
cp "$here/main.rs" "$scratch/tests/all/main.rs"
cd "$scratch"
CARGO_TARGET_DIR="$cache/target" CARGO_PROFILE_TEST_OPT_LEVEL=0 CARGO_PROFILE_TEST_DEBUG=0 \
  cargo test --locked --no-run --test all --message-format=json |
  node --input-type=module -e '
    import { createInterface } from "node:readline";
    import { copyFileSync } from "node:fs";
    let binary;
    for await (const line of createInterface({ input: process.stdin })) {
      const event = JSON.parse(line);
      if (event.message?.rendered) process.stderr.write(event.message.rendered);
      if (event.target?.name === "all" && event.executable) binary = event.executable;
      if (event.reason === "build-finished" && !event.success) process.exit(1);
    }
    if (!binary) process.exit(1);
    copyFileSync(binary, process.argv[1]);
    console.log(process.argv[1]);
  ' "$cache/vlpds"
