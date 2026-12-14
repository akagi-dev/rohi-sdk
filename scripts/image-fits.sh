#!/usr/bin/env bash
# Checks that a firmware image of one chip fits the `factory` partition of its partition table.
#
#   scripts/image-fits.sh <esp32c3|esp32c6> [altruist-urban|altruist-insight]
#
# The firmware defaults to altruist-urban; altruist-insight exists for esp32c6 only.
# Run it after `cargo build-<chip>` (`cargo build-insight` for Insight), from the repository root, with `espflash` on
# PATH. `espflash save-image` reads the partition table and fails when the image does not fit the app partition; its
# summary shows the size and the share.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
chip="${1:?chip}"
firmware="${2:-altruist-urban}"
# Keep in sync with the build-<chip> and build-insight aliases in .cargo/config.toml and the tables next to the firmware.
case $firmware-$chip in
    altruist-urban-esp32c3) triple=riscv32imc-unknown-none-elf; profile=firmware; flash=4mb
        table="$root/firmwares/altruist-urban/partitions-esp32c3.csv" ;;
    altruist-urban-esp32c6) triple=riscv32imac-unknown-none-elf; profile=firmware; flash=8mb
        table="$root/firmwares/altruist-urban/partitions-esp32c6.csv" ;;
    altruist-insight-esp32c6) triple=riscv32imac-unknown-none-elf; profile=firmware; flash=8mb
        table="$root/firmwares/altruist-insight/partitions.csv" ;;
    *) echo "unknown firmware or chip: $firmware $chip" >&2; exit 2 ;;
esac
elf="$root/target/$triple/$profile/$firmware-firmware"
build="build-$chip"
[[ $firmware == altruist-insight ]] && build=build-insight
[[ -f $elf ]] || { echo "$elf not found: run cargo $build first" >&2; exit 2; }
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
espflash save-image --chip "$chip" --flash-size "$flash" --partition-table "$table" "$elf" "$out/app.bin"
