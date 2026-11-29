#!/usr/bin/env bash
# Packs the release CLI built for one Rust target triple into target/archives/jw-clangd-index-<label>-<triple>.tar.gz,
# with the license and the third-party notices of the Rust crates the binary includes. Everything sits in one
# top-level directory of the same name, so unpacking never scatters files. Prints the archive's path.
# Build the binary first (cargo build --release --target <triple>, which npm run package also runs).
# Usage: vscode/scripts/package-cli-archive.sh <triple> <label>   (label: the release version X.Y.Z or a dev label)
set -euo pipefail

readonly binary_name=jw-clangd-index
readonly safe_name='^[A-Za-z0-9][A-Za-z0-9._-]*$'

fail() {
  echo "package-cli-archive: $*" >&2
  exit 1
}

(($# == 2)) || fail "usage: vscode/scripts/package-cli-archive.sh <triple> <label>"
triple=$1
label=$2
[[ $triple =~ $safe_name ]] || fail "triple '$triple' is not a plain name"
[[ $label =~ $safe_name ]] || fail "label '$label' is not a plain name"

cd "$(dirname "$0")/../.."
binary=target/$triple/release/$binary_name
[[ -x $binary ]] || fail "$binary is missing; run: cargo build --release --target $triple"

name=$binary_name-$label-$triple
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
mkdir "$staging/$name"
cp "$binary" LICENSE vscode/THIRD-PARTY-NOTICES.txt "$staging/$name/"

mkdir -p target/archives
archive=target/archives/$name.tar.gz
# COPYFILE_DISABLE keeps macOS tar from adding AppleDouble ._ files for extended attributes.
COPYFILE_DISABLE=1 tar -czf "$archive" -C "$staging" "$name"
echo "$archive"
