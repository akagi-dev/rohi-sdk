#!/usr/bin/env python3
"""Report the linked Altruist Insight image; called by measure.sh insight."""

import argparse
import csv
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TARGET = "riscv32imac-unknown-none-elf"
PROFILE = "firmware"
ELF = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target")) / TARGET / PROFILE / "altruist-insight-firmware"
PARTITIONS = ROOT / "firmwares/altruist-insight/partitions.csv"


def number(text):
    text = text.strip().lower()
    multiplier = 1
    if text.endswith("k"):
        multiplier, text = 1024, text[:-1]
    elif text.endswith("m"):
        multiplier, text = 1024 * 1024, text[:-1]
    return int(text, 0) * multiplier


def factory_partition(text):
    rows = csv.reader(line for line in text.splitlines() if not line.lstrip().startswith("#"))
    rows = [row for row in rows if row and any(field.strip() for field in row)]
    if any(len(row) < 5 for row in rows):
        raise ValueError("partition table has an incomplete row")
    matches = [row for row in rows if row[1].strip().lower() in ("app", "0", "0x00")
               and row[2].strip().lower() in ("factory", "0", "0x00")]
    if len(matches) != 1:
        raise ValueError("partition table must contain exactly one factory app partition")
    if len(matches[0]) > 5 and matches[0][5].strip():
        raise ValueError("factory app partition flags are unsupported")
    capacity = number(matches[0][4])
    offset = number(matches[0][3])
    if capacity <= 0:
        raise ValueError("factory app capacity must be positive")
    if offset < 0:
        raise ValueError("factory app offset must be nonnegative")
    for row in rows:
        start, length = number(row[3]), number(row[4])
        if start < 0 or length <= 0 or start + length > 8 * 1024 * 1024:
            raise ValueError(f"partition {row[0].strip()} is outside 8 MiB flash or has invalid size")
        if row is not matches[0] and start < offset + capacity and offset < start + length:
            raise ValueError(f"partition {row[0].strip()} overlaps factory")
    return offset, capacity


def parse_sections(text):
    sections = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 3 and parts[0].startswith("."):
            try:
                size, address = int(parts[1], 0), int(parts[2], 0)
            except ValueError:
                continue
            if parts[0] in sections:
                raise ValueError(f"duplicate section: {parts[0]}")
            sections[parts[0]] = {"bytes": size, "address": address}
    if not {".text", ".data", ".bss"} <= sections.keys():
        raise ValueError("size output lacks .text, .data or .bss; cannot analyze ELF")
    return dict(sorted(sections.items()))


def metrics(sections, image_bytes):
    def total(predicate):
        return sum(s["bytes"] for name, s in sections.items() if predicate(name))

    data = total(lambda n: n == ".data" or n.startswith(".data."))
    bss = total(lambda n: n == ".bss" or n.startswith(".bss."))
    noinit = total(lambda n: n == ".noinit" or n.startswith(".noinit."))
    return {"image_bytes": image_bytes, "data_bytes": data, "bss_bytes": bss,
            "noinit_bytes": noinit, "ram_static_bytes": data + bss + noinit}


def validate_image(image_bytes, capacity):
    if image_bytes <= 0:
        raise ValueError("espflash produced an empty app image")
    if image_bytes > capacity:
        raise ValueError("app image exceeds factory partition capacity")


def ram_region(map_text):
    """Only accept an unambiguous GNU ld Memory Configuration dram_seg row."""
    match = re.search(r"(?m)^Memory Configuration\s*$", map_text)
    if not match:
        return None
    rest = map_text[match.end():].split("Linker script and memory map", 1)[0]
    rows = re.findall(r"(?m)^\s*dram_seg\s+(0x[0-9a-fA-F]+)\s+(0x[0-9a-fA-F]+)(?:\s|$)", rest)
    if len(rows) != 1 or int(rows[0][1], 16) == 0:
        return None
    return {"name": "dram_seg", "origin": int(rows[0][0], 16),
            "capacity_bytes": int(rows[0][1], 16), "source": "linker map Memory Configuration"}


def linked_allocations(symbol_text, map_text):
    symbols = {}
    for line in symbol_text.splitlines():
        parts = line.split()
        if len(parts) == 3 and parts[2] in ("_stack_start", "_stack_end"):
            symbols.setdefault(parts[2], []).append(int(parts[0], 16))
    start, end = symbols.get("_stack_start", []), symbols.get("_stack_end", [])
    stack = start[0] - end[0] if len(start) == len(end) == 1 and start[0] > end[0] else None
    heaps = re.findall(
        r"(?m)^\s*([0-9a-fA-F]+)\s+[0-9a-fA-F]+\s+([0-9a-fA-F]+)\s+\d+\s+"
        r"altruist_insight_firmware::[^\n ]*::HEAP\s*$", map_text)
    heap = int(heaps[0][1], 16) if len(heaps) == 1 and int(heaps[0][1], 16) > 0 else None
    return {"main_stack_span_bytes": stack, "wireless_heap_bytes": heap}


def compare(current, baseline, max_bytes, max_percent):
    if not isinstance(baseline, dict) or baseline.get("schema_version") != 1:
        raise ValueError("unsupported baseline schema")
    for key in ("chip", "target", "profile", "features", "flags", "rustc", "espflash", "size"):
        if baseline.get("build", {}).get(key) != current["build"][key]:
            raise ValueError(f"baseline build {key} does not match")
    if baseline.get("flash", {}).get("partition_sha256") != current["flash"]["partition_sha256"]:
        raise ValueError("baseline partition table does not match")
    old = baseline.get("metrics", {})
    comparisons = {}
    failed = False
    for key, value in current["metrics"].items():
        previous = old.get(key)
        if type(previous) is not int or previous < 0:
            raise ValueError(f"baseline lacks valid {key}")
        delta = value - previous
        percent = None if previous == 0 else Decimal(delta) * 100 / Decimal(previous)
        byte_failure = max_bytes is not None and delta > max_bytes
        percent_failure = max_percent is not None and delta > 0 and (
            previous == 0 or percent > max_percent)
        failed |= byte_failure or percent_failure
        comparisons[key] = {"baseline_bytes": previous, "delta_bytes": delta,
                            "delta_percent": None if percent is None else float(round(percent, 4)),
                            "threshold_exceeded": byte_failure or percent_failure}
    return {"metrics": comparisons, "max_growth_bytes": max_bytes,
            "max_growth_percent": None if max_percent is None else str(max_percent),
            "threshold_exceeded": failed}


def render(report):
    build = report["build"]
    lines = ["# Altruist Insight memory report", "", "## Build", "",
             f"- Chip: `{build['chip']}`; target: `{build['target']}`; profile: `{build['profile']}`",
             f"- Features: `{build['features']}`; flags: `{build['flags']}`",
             f"- Git revision: `{build['git_revision']}`",
             f"- Rust compiler: `{build['rustc']}`",
             f"- espflash: `{build['espflash']}`; size: `{build['size']}`",
             f"- ELF SHA-256: `{build['elf_sha256']}`; map SHA-256: `{build['map_sha256']}`",
             "", "## Image and static memory", "", "| Metric | Bytes |", "|---|---:|"]
    for name, value in report["metrics"].items():
        lines.append(f"| {name} | {value} |")
    flash = report["flash"]
    lines += [f"| factory app capacity | {flash['capacity_bytes']} |",
              f"| factory app remaining | {flash['remaining_bytes']} |",
              "", "Image size is the espflash-generated app binary, including image overhead; "
              "capacity is the factory app partition from Insight's CSV. espflash receives a factory-only "
              "table with the same offset and capacity. The original CSV is retained; the synthetic table "
              "does not validate the complete partition layout.",
              "The app image is not the total flash footprint: the bootloader, partition table, "
              "configuration partition and other reserved areas are separate.",
              "Static RAM is `.data*` + `.bss*` + `.noinit*`; static heap or stack allocations in those "
              "sections are included, but other stacks and RAM code may not be. "
              "Sections can overlap or include linker padding; do not sum all section sizes as flash usage.",
              "", "## ELF sections", "", "| Section | Address | Bytes |", "|---|---:|---:|"]
    for name, section in report["sections"].items():
        lines.append(f"| `{name}` | `0x{section['address']:x}` | {section['bytes']} |")
    region = report["ram_region"]
    lines += ["", "## RAM capacity and runtime", ""]
    if region:
        lines.append(f"- Linker `{region['name']}` region: {region['capacity_bytes']} bytes "
                     f"at `0x{region['origin']:x}` (map Memory Configuration); not necessarily total chip RAM.")
    else:
        lines.append("- Linker RAM region capacity: unavailable (no unambiguous `dram_seg` "
                     "in map Memory Configuration).")
    allocations = report["linker_memory"]
    stack = allocations["main_stack_span_bytes"]
    heap = allocations["wireless_heap_bytes"]
    lines += [f"- Main stack linker-bounded span (ELF symbols, not a measured peak or necessarily a fixed "
              f"reservation): {stack if stack is not None else 'unavailable'} bytes.",
              f"- Wireless heap allocation (map symbol, included in static RAM): {heap if heap is not None else 'unavailable'} bytes.",
              "- Remaining RAM region capacity: unavailable; linker reservations and aliases are not accounted for."]
    lines += ["- Stack high-water, heap usage and runtime free RAM: unavailable; not measured on hardware.",
              "- The caller must ensure the map and ELF come from the same build.", ""]
    if report["comparison"] is not None:
        lines += ["## Baseline comparison", "", "| Metric | Baseline | Delta bytes | Delta % | Exceeded |",
                  "|---|---:|---:|---:|---|"]
        for key, value in report["comparison"]["metrics"].items():
            percent = value["delta_percent"]
            lines.append(f"| {key} | {value['baseline_bytes']} | {value['delta_bytes']:+d} | "
                         f"{'n/a' if percent is None else str(percent)} | "
                         f"{'yes' if value['threshold_exceeded'] else 'no'} |")
        lines.append("")
    return "\n".join(lines)


def output(command):
    return subprocess.check_output(command, text=True, stderr=subprocess.STDOUT).strip()


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def copy(source, destination):
    if source.resolve() != destination.resolve():
        shutil.copyfile(source, destination)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--map", required=True, type=Path, help="linker map from the same build as the ELF")
    parser.add_argument("--out", required=True, type=Path, help="artifact output directory")
    parser.add_argument("--elf", type=Path, default=ELF, help="linked Insight ELF")
    parser.add_argument("--baseline", type=Path, help="previous memory-report.json")
    parser.add_argument("--max-growth-bytes", type=int, help="maximum growth of each metric in bytes")
    parser.add_argument("--max-growth-percent", type=Decimal, help="maximum growth of each metric in percent")
    parser.add_argument("--features", default="esp32c6", help="features used to build the ELF")
    parser.add_argument("--flags", default="-C force-frame-pointers", help="Rust flags used to build the ELF")
    args = parser.parse_args(argv)
    if (args.max_growth_bytes is not None or args.max_growth_percent is not None) and not args.baseline:
        parser.error("growth thresholds require --baseline")
    if args.max_growth_bytes is not None and args.max_growth_bytes < 0:
        parser.error("--max-growth-bytes must be nonnegative")
    if args.max_growth_percent is not None and (not args.max_growth_percent.is_finite() or args.max_growth_percent < 0):
        parser.error("--max-growth-percent must be finite and nonnegative")
    if not args.elf.is_file() or not args.map.is_file() or args.map.stat().st_size == 0:
        parser.error("ELF and nonempty linker map must exist; build Insight and generate a map first")
    for path in (args.out / "app.bin", args.out / "factory-partition.csv"):
        if path.resolve() in (args.elf.resolve(), args.map.resolve()):
            parser.error(f"output {path} would overwrite an input")

    offset, capacity = factory_partition(PARTITIONS.read_text())
    sections_text = output(["size", "-A", str(args.elf)])
    sections = parse_sections(sections_text)
    symbol_text = output(["nm", "-n", str(args.elf)])
    map_text = args.map.read_text(errors="replace")
    args.out.mkdir(parents=True, exist_ok=True)
    copy(args.elf, args.out / "firmware.elf")
    copy(args.map, args.out / "firmware.map")
    copy(PARTITIONS, args.out / "partitions.csv")
    (args.out / "sections.txt").write_text(sections_text + "\n")
    image = args.out / "app.bin"
    # espflash's partition parser may reject Insight's custom data subtype.
    # Only the app partition affects the application image and its size check.
    factory_table = args.out / "factory-partition.csv"
    factory_table.write_text(f"factory,app,factory,0x{offset:x},0x{capacity:x},\n")
    # Avoid reading a stale image if espflash fails.
    image.unlink(missing_ok=True)
    subprocess.run(["espflash", "save-image", "--chip", "esp32c6", "--flash-size", "8mb",
                    "--partition-table", str(factory_table), str(args.elf), str(image)], check=True)
    image_bytes = image.stat().st_size
    validate_image(image_bytes, capacity)
    build = {"chip": "esp32c6", "target": TARGET, "profile": PROFILE,
             "features": args.features, "flags": args.flags,
             "git_revision": output(["git", "-C", str(ROOT), "rev-parse", "HEAD"]),
             "rustc": output(["rustc", "--version"]), "espflash": output(["espflash", "--version"]),
             "size": output(["size", "--version"]).splitlines()[0],
             "elf_sha256": digest(args.elf), "map_sha256": digest(args.map)}
    report = {"schema_version": 1, "build": build, "metrics": metrics(sections, image_bytes),
              "flash": {"partition": "factory", "offset_bytes": offset, "capacity_bytes": capacity,
                        "remaining_bytes": capacity - image_bytes, "partition_sha256": digest(PARTITIONS)},
              "ram_region": ram_region(map_text), "linker_memory": linked_allocations(symbol_text, map_text),
              "runtime": {"stack_high_water_bytes": None, "heap_usage_bytes": None, "free_ram_bytes": None},
              "sections": sections, "comparison": None}
    if args.baseline:
        report["comparison"] = compare(report, json.loads(args.baseline.read_text()),
                                       args.max_growth_bytes, args.max_growth_percent)
    (args.out / "memory-report.json").write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
    (args.out / "memory-report.md").write_text(render(report))
    print(f"Insight: image {image_bytes}/{capacity} B; static RAM {report['metrics']['ram_static_bytes']} B; "
          f"reports: {args.out / 'memory-report.md'}, {args.out / 'memory-report.json'}")
    return int(report["comparison"] is not None and report["comparison"]["threshold_exceeded"])


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, InvalidOperation, subprocess.CalledProcessError) as error:
        print(f"measure insight: {error}", file=sys.stderr)
        sys.exit(2)
