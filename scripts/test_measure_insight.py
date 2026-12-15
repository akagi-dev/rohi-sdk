#!/usr/bin/env python3
"""Focused tests for Insight image reporting."""

import csv
import importlib.util
import json
import unittest
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("measure_insight", Path(__file__).with_name("measure-insight.py"))
measure = importlib.util.module_from_spec(spec)
spec.loader.exec_module(measure)


class MeasureInsightTests(unittest.TestCase):
    def test_rohi_partitions_use_espflash_supported_subtype(self):
        rows = csv.reader(line for line in measure.PARTITIONS.read_text().splitlines()
                          if not line.lstrip().startswith("#"))
        partitions = {row[0].strip(): [field.strip() for field in row[1:]]
                      for row in rows if row}
        self.assertEqual(partitions["rohi-cfg"][:2], ["data", "undefined"])
        self.assertEqual(partitions["rohi-log"][:2], ["data", "undefined"])

    def test_partition(self):
        self.assertEqual(measure.factory_partition(measure.PARTITIONS.read_text()), (0x120000, 0x6E0000))
        self.assertEqual(measure.factory_partition("factory,app,factory,0x20000,2M,\n"), (0x20000, 2 * 1024 * 1024))
        with self.assertRaises(ValueError):
            measure.factory_partition("factory,app,factory,0,1M\nfactory,app,factory,0,1M")
        with self.assertRaises(ValueError):
            measure.factory_partition("other,data,0x40,0,1M")
        with self.assertRaises(ValueError):
            measure.factory_partition("factory,app,factory,0x20000,1M,encrypted")
        with self.assertRaises(ValueError):
            measure.factory_partition("factory,app,factory,0x20000,1M,\nconfig,data,0x40,0x30000,4K,")
        with self.assertRaises(ValueError):
            measure.factory_partition("factory,app,factory,0x20000,1M,\nconfig,data,0x40,0x7ff000,8K,")
        with self.assertRaises(ValueError):
            measure.factory_partition("factory,app,factory,,1M,")

    def test_image_must_fit_and_not_be_empty(self):
        measure.validate_image(10, 10)
        with self.assertRaises(ValueError):
            measure.validate_image(0, 10)
        with self.assertRaises(ValueError):
            measure.validate_image(11, 10)

    def test_sections_and_metrics(self):
        sections = measure.parse_sections(
            "firmware.elf  :\nsection size addr\n.text 100 1100\n.rodata 20 1200\n"
            ".data 3 2000\n.data.wifi 4 2003\n.bss 10 2010\n.noinit 2 2020\n"
            ".rwdata_dummy 99 0\nTotal 238\n"
        )
        self.assertEqual(measure.metrics(sections, 150), {
            "image_bytes": 150, "data_bytes": 7, "bss_bytes": 10,
            "noinit_bytes": 2, "ram_static_bytes": 19,
        })
        self.assertEqual(sections[".rodata"]["address"], 1200)
        with self.assertRaises(ValueError):
            measure.parse_sections(".text 1 0\n")
        with self.assertRaises(ValueError):
            measure.parse_sections(".text 1 0\n.text 2 0\n.bss 2 0\n")
        with self.assertRaises(ValueError):
            measure.parse_sections(".text 1 0\n.bss 2 0\n")

    def test_ram_region_only_when_unambiguous(self):
        text = ("Memory Configuration\nName Origin Length Attributes\n"
                "dram_seg 0x40800000 0x00050000 rw\n"
                "Linker script and memory map\n")
        self.assertEqual(measure.ram_region(text)["capacity_bytes"], 0x50000)
        self.assertIsNone(measure.ram_region("LLD map without memory configuration"))
        self.assertIsNone(measure.ram_region(text.replace("Linker script", "dram_seg 0x1 0x2 rw\nLinker script")))

    def test_comparison(self):
        build = {"chip": "esp32c6", "target": "target", "profile": "firmware",
                 "features": "esp32c6", "flags": "flags", "rustc": "rustc",
                 "espflash": "espflash", "size": "size"}
        flash = {"partition_sha256": "hash"}
        old = {"schema_version": 1, "build": build, "flash": flash,
               "metrics": {"image_bytes": 100, "bss_bytes": 0}}
        current = {"build": build, "flash": flash, "metrics": {"image_bytes": 110, "bss_bytes": 1}}
        comparison = measure.compare(current, old, 10, None)
        self.assertFalse(comparison["threshold_exceeded"])
        comparison = measure.compare(current, old, None, Decimal("10"))
        self.assertTrue(comparison["threshold_exceeded"])
        self.assertIsNone(comparison["metrics"]["bss_bytes"]["delta_percent"])
        self.assertFalse(comparison["metrics"]["image_bytes"]["threshold_exceeded"])
        with self.assertRaises(ValueError):
            measure.compare(current, {**old, "build": {**build, "features": "other"}}, None, None)
        with self.assertRaises(ValueError):
            measure.compare(current, {**old, "metrics": {}}, None, None)
        with self.assertRaises(ValueError):
            measure.compare(current, {**old, "flash": {"partition_sha256": "different"}}, None, None)
        with self.assertRaises(ValueError):
            measure.compare(current, {**old, "build": {**build, "rustc": "different"}}, None, None)

    def test_linked_allocations(self):
        symbols = "4083e8d8 A _stack_end\n4086e610 A _stack_start\n"
        map_text = ("40811b18 40811b18 1c000 1 "
                    "altruist_insight_firmware::__main::closure::HEAP\n")
        found = measure.linked_allocations(symbols, map_text)
        self.assertEqual(found["main_stack_span_bytes"], 0x4086e610 - 0x4083e8d8)
        self.assertEqual(found["wireless_heap_bytes"], 112 * 1024)
        self.assertIsNone(measure.linked_allocations("", map_text + map_text)["wireless_heap_bytes"])
        self.assertIsNone(measure.linked_allocations("", "")["main_stack_span_bytes"])

    def test_render_is_deterministic_and_runtime_honest(self):
        build = dict.fromkeys(("chip", "target", "profile", "features", "flags", "git_revision",
                               "rustc", "espflash", "size", "elf_sha256", "map_sha256"), "test")
        report = {"build": build, "metrics": {"image_bytes": 1},
                  "flash": {"capacity_bytes": 2, "remaining_bytes": 1},
                  "sections": {}, "ram_region": None, "comparison": None,
                  "linker_memory": {"main_stack_span_bytes": None, "wireless_heap_bytes": None}}
        self.assertEqual(measure.render(report), measure.render(json.loads(json.dumps(report))))
        self.assertIn("not measured on hardware", measure.render(report))

    def test_thresholds_require_baseline(self):
        with patch("sys.stderr"), self.assertRaises(SystemExit) as failure:
            measure.main(["--map", "missing", "--out", "missing", "--max-growth-bytes", "1"])
        self.assertEqual(failure.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
