import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.config import WCCADefaults
from src.joint import prepare
from src.models import Extraction
from src.wcca_engine import run
from src.report import render


def model():
    return {
        "schema_version": 2, "source_image": "joint",
        "sources": [
            {"id": "S1", "file": "sources\\a.png", "width": 120, "height": 100},
            {"id": "S2", "file": "sources\\b.png", "width": 200, "height": 150},
        ],
        "external_inputs": [{"block_id": "B1", "nominal": 12, "tolerance": 0.1}],
        "connections": [{
            "id": "C1", "kind": "connector", "status": "confirmed",
            "evidence": "J1 pin 1 mates with J2 pin 3",
            "from": {"block_id": "B1", "source_id": "S1", "net": "+5V",
                     "ref": "J1", "pin": "1", "bbox": [70, 10, 10, 10]},
            "to": {"block_id": "B2", "source_id": "S2", "net": "IN",
                   "ref": "J2", "pin": "3", "bbox": [70, 10, 10, 10]},
        }],
        # Intentionally reversed: the compiler must order the power tree.
        "blocks": [
            {"id": "B2", "name": "inverter", "source_id": "S2",
             "topology": "charge_pump_inverter", "input_net": "IN", "output_net": "-5V",
             "load_current_a": 0.02,
             "components": [{"ref": "U2", "part": "ADM660", "role": "regulator", "bbox": [10, 10, 20, 20]}],
             "test_points": [{"id": "TP1", "net": "-5V", "bbox": [40, 40, 10, 10]}]},
            {"id": "B1", "name": "LDO", "source_id": "S1", "topology": "ldo_fixed",
             "input_net": "VIN", "output_net": "+5V",
             "components": [{"ref": "U1", "part": "MIC5209-5.0", "role": "regulator",
                             "bbox": [10, 10, 20, 20],
                             "locations": [{"source_id": "S2", "bbox": [100, 10, 20, 20]}]}],
             "test_points": []},
        ],
    }


def load(data):
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "extraction.json"
        p.write_text(json.dumps(data), encoding="utf8")
        return Extraction.load(p)


class JointTests(unittest.TestCase):
    def test_strict_analysis_rejects_unverified_library_estimates(self):
        results = run(load(model()), WCCADefaults(strict=True))
        self.assertEqual(results["B1"], [])
        self.assertEqual(results.issues[0].code, "unverified_parameters")
        self.assertEqual(results.issues[1].code, "upstream_unavailable")

    def test_verified_device_overrides_change_actual_calculation(self):
        data = model()
        data["external_inputs"][0]["reference"] = "validated project supply range"
        for block in data["blocks"]:
            if block.get("load_current_a") is not None:
                block["parameter_sources"] = {"load_current_a": {"kind": "project", "reference": "validated load specification"}}
            component = block["components"][0]
            component["parameters"] = ({"vout_nom": 5, "acc_total": 0.01, "dropout_max_v": 0.3}
                                       if block["id"] == "B1" else {"rout_min_ohm": 0, "rout_max_ohm": 20})
            component["parameter_sources"] = {key: {"kind": "manual", "verified": True,
                "reference": "validated device specification, full operating range"}
                for key in component["parameters"]}
        first = run(load(data), WCCADefaults(strict=True))
        self.assertEqual(first.issues, [])
        self.assertIn("来源:manual", " ".join(first["B2"][0].contributors))
        data["blocks"][1]["components"][0]["parameters"]["vout_nom"] = 5.2
        second = run(load(data), WCCADefaults(strict=True))
        self.assertNotEqual(first["B2"][0].nominal, second["B2"][0].nominal)
        data["blocks"][1]["components"][0]["parameter_sources"]["acc_total"]["verified"] = False
        rejected = run(load(data), WCCADefaults(strict=True))
        self.assertEqual(rejected.issues[0].code, "unverified_parameters")
        data["blocks"][1]["components"][0]["parameter_sources"]["acc_total"].update(verified=True, confidence="typical")
        typical = run(load(data), WCCADefaults(strict=True))
        self.assertEqual(typical.issues[0].code, "unverified_parameters")

    def test_strict_load_cannot_inherit_an_unverified_extraction_value(self):
        from src.topologies import AnalysisContext
        from src.wcca_engine import analyze_block
        data = model()
        extraction = load(data)
        context = AnalysisContext(cfg=WCCADefaults(strict=True), kb={})
        with self.assertRaisesRegex(ValueError, "负载电流"):
            analyze_block(extraction.blocks[0], context)

    def test_pdf_page_provenance_survives_roundtrip_and_report(self):
        data = model()
        for source, page_no in zip(data["sources"], [2, 5]):
            source["name"] = f"power.pdf · 第 {page_no} 页"
            source["pdf"] = {"doc_fp": "abcdef123456", "name": "power.pdf", "page_no": page_no}
        extraction = load(data)
        with tempfile.TemporaryDirectory() as root:
            p = Path(root) / "extraction.json"
            extraction.save(p)
            restored = Extraction.load(p)
        self.assertEqual(restored.sources, data["sources"])
        results = run(restored, WCCADefaults())
        report = render(restored, results, WCCADefaults())
        self.assertIn("power.pdf · 第 2 页", report)
        self.assertIn("power.pdf · 第 5 页", report)
        self.assertEqual(results["B2"][0].source_id, "S2")

    def test_strict_series_drop_does_not_invent_zero_ohm_resistance(self):
        from src.models import Component, TestPoint
        from src.topologies import AnalysisContext, series_zero_ohm
        context = AnalysisContext(cfg=WCCADefaults(strict=True), kb={})
        component = Component(ref="R5", value=0, role="series_element")
        upstream = run(load(model()), WCCADefaults())["B2"][0]
        with self.assertRaisesRegex(ValueError, "实际直流电阻"):
            series_zero_ohm([component], [TestPoint(id="TP5", net="OUT")], context, 0.02, upstream)
        component.parameters["dcr_ohm"] = 0
        component.parameter_sources["dcr_ohm"] = {"kind": "manual", "verified": True, "reference": "validated model condition"}
        result = series_zero_ohm([component], [TestPoint(id="TP5", net="OUT")], context, 0.02, upstream)
        self.assertEqual(result[0].nominal, upstream.nominal)

    def test_invalid_load_and_temperature_do_not_generate_numbers(self):
        data = model()
        data["blocks"][0]["load_current_a"] = -0.1
        results = run(load(data), WCCADefaults())
        self.assertEqual(results["B2"], [])
        self.assertEqual(results.issues[0].code, "invalid_parameters")
        with self.assertRaisesRegex(ValueError, "温度范围"):
            run(load(model()), WCCADefaults(temp_min=85, temp_max=-40))

    def test_upstream_without_tp_cascades_to_another_sheet(self):
        extraction = load(model())
        results = run(extraction, WCCADefaults())
        self.assertEqual(list(results), ["B1", "B2"])
        self.assertEqual(results["B1"], [])
        tp = results["B2"][0]
        self.assertEqual((tp.eva_min, tp.eva_max), (-5.1, -4.3))
        self.assertEqual(tp.nominal, -4.7)
        self.assertEqual((tp.source_id, tp.block_id, tp.net), ("S2", "B2", "-5V"))
        self.assertIn("B1 → B2", tp.contributors[-1])
        report = render(extraction, results, WCCADefaults())
        self.assertIn("J1 pin 1 mates with J2 pin 3", report)
        self.assertIn("TP1 → S2", report)

    def test_pending_connections_fail_closed(self):
        data = model()
        data["connections"][0]["status"] = "pending"
        with self.assertRaisesRegex(ValueError, "unconfirmed"):
            run(load(data), WCCADefaults())

    def test_missing_and_rejected_inputs_are_reported_without_fake_values(self):
        for status in ["rejected", "missing"]:
            data = model()
            if status == "missing":
                data["connections"] = []
                data["blocks"][0]["input_net"] = "+5V"
            else:
                data["connections"][0]["status"] = status
            with self.subTest(status=status):
                extraction = load(data)
                results = run(extraction, WCCADefaults())
                self.assertEqual(results["B2"], [])
                self.assertEqual(results.issues[0].code, "missing_input")
                self.assertEqual(results.issues[0].test_points, ["TP1"])
                self.assertIn("缺项与不可计算项", render(extraction, results, WCCADefaults()))

    def test_missing_parameters_block_only_the_dependent_branch(self):
        data = model()
        data["blocks"][1]["components"][0]["part"] = "UNKNOWN_LDO"
        data["blocks"].append({
            "id": "B3", "name": "independent", "source_id": "S1",
            "topology": "ldo_fixed", "input_net": "VIN3", "output_net": "OUT3",
            "components": [{"ref": "U3", "part": "MIC5209-5.0", "role": "regulator"}],
            "test_points": [{"id": "TP3", "net": "OUT3"}],
        })
        data["external_inputs"].append({"block_id": "B3", "nominal": 12, "tolerance": 0.1})
        results = run(load(data), WCCADefaults())
        self.assertEqual(results["B1"], [])
        self.assertEqual(results["B2"], [])
        self.assertEqual(results["B3"][0].nominal, 5)
        self.assertEqual({issue.block_id: issue.code for issue in results.issues},
                         {"B1": "missing_parameters", "B2": "upstream_unavailable"})

    def test_cycles_duplicate_producers_and_invalid_locations(self):
        for mutation in ["cycle", "producer", "bounds", "source", "duplicate", "evidence", "pin"]:
            data = model()
            if mutation == "cycle":
                data["external_inputs"] = []
                data["connections"].append({
                    "id": "C2", "kind": "net_name", "status": "confirmed", "evidence": "loop",
                    "from": {"block_id": "B2", "source_id": "S2", "net": "-5V", "bbox": None},
                    "to": {"block_id": "B1", "source_id": "S1", "net": "VIN", "bbox": None},
                })
            elif mutation == "producer":
                data["connections"].append({**data["connections"][0], "id": "C2"})
            elif mutation == "bounds":
                data["blocks"][0]["test_points"][0]["bbox"] = [199, 10, 10, 10]
            elif mutation == "source":
                data["blocks"][0]["source_id"] = "unknown"
            elif mutation == "duplicate":
                data["blocks"][1]["components"].append(data["blocks"][1]["components"][0].copy())
            elif mutation == "evidence":
                data["connections"][0]["evidence"] = ""
            else:
                data["connections"][0]["to"]["pin"] = ""
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                prepare(load(data))

    def test_missing_resistor_and_unsupported_topology_are_distinct_issues(self):
        for topology, components, expected in [
            ("buck_adj", [{"ref": "U3", "part": "LM2675M-ADJ", "role": "regulator"},
                          {"ref": "R3", "role": "fb_top", "value": None}], "missing_parameters"),
            ("isolated_rectifier", [], "unsupported_model"),
        ]:
            data = model()
            data["blocks"].append({
                "id": "B3", "name": "incomplete", "source_id": "S1",
                "topology": topology, "input_net": "VIN3", "output_net": "OUT3",
                "components": components, "test_points": [{"id": "TP3", "net": "OUT3"}],
            })
            data["external_inputs"].append({"block_id": "B3", "nominal": 12, "tolerance": 0.1})
            with self.subTest(topology=topology):
                results = run(load(data), WCCADefaults())
                self.assertEqual(results["B3"], [])
                self.assertEqual(results.issues[0].code, expected)
                self.assertEqual(results["B2"][0].nominal, -4.7)

    def test_single_sheet_missing_input_does_not_use_default_voltage(self):
        data = model()
        data.pop("sources")
        data["schema_version"] = 1
        data["connections"] = []
        data["blocks"][0]["input_net"] = "+5V"
        results = run(load(data), WCCADefaults())
        self.assertTrue(all(not values for values in results.values()))
        self.assertEqual({issue.block_id: issue.code for issue in results.issues},
                         {"B1": "missing_input", "B2": "upstream_unavailable"})

    def test_cli_writes_all_unavailable_report_without_numeric_placeholders(self):
        data = model()
        data["external_inputs"] = []
        data["analysis_note"] = "All supplied sheets reviewed; isolated input remains unknown."
        with tempfile.TemporaryDirectory() as root:
            extraction_path = Path(root) / "extraction.json"
            report_path = Path(root) / "wcca.md"
            extraction_path.write_text(json.dumps(data), encoding="utf-8")
            process = subprocess.run(
                [sys.executable, str(Path(__file__).resolve().parents[1] / "main.py"),
                 "analyze", "--json", str(extraction_path), "--out", str(report_path)],
                capture_output=True, encoding="utf-8",
            )
            self.assertEqual(process.returncode, 0, process.stderr)
            payload = json.loads(report_path.with_suffix(".json").read_text(encoding="utf-8"))
            self.assertEqual(payload["_analysis_status"], "unavailable")
            self.assertEqual(payload["B1"], [])
            self.assertEqual(payload["B2"], [])
            self.assertEqual(len(payload["_issues"]), 2)
            self.assertEqual(payload["_model"], data)
            report = report_path.read_text(encoding="utf-8")
            self.assertIn(data["analysis_note"], report)
            self.assertIn("缺项与不可计算项", report)
            self.assertNotIn("| 0.000 |", report)

    def test_results_only_records_actual_settings_without_generating_a_formal_report(self):
        with tempfile.TemporaryDirectory() as root:
            extraction = Path(root) / "input.json"
            output = Path(root) / "results.md"
            extraction.write_text(json.dumps({"source_image": "inventory-only", "blocks": []}), encoding="utf-8")
            process = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "main.py"),
                "analyze", "--json", str(extraction), "--out", str(output), "--results-only", "--strict"],
                capture_output=True, encoding="utf-8")
            self.assertEqual(process.returncode, 0, process.stderr)
            self.assertFalse(output.exists())
            payload = json.loads(output.with_suffix(".json").read_text(encoding="utf-8"))
            self.assertEqual(payload["_analysis_status"], "unavailable")
            self.assertEqual(payload["_settings"]["temp_min"], WCCADefaults().temp_min)
            self.assertEqual(payload["_settings"]["mode"], "strict")

    def test_same_sheet_nets_and_explicit_external_input(self):
        data = model()
        data["connections"] = []
        data["blocks"][0]["input_net"] = "+5V"
        data["blocks"][0]["source_id"] = "S1"
        self.assertEqual(run(load(data), WCCADefaults())["B2"][0].eva_min, -5.1)
        data["blocks"][0]["source_id"] = "S2"
        data["external_inputs"].append({"block_id": "B2", "nominal": 3.3, "tolerance": 0.05})
        self.assertNotEqual(run(load(data), WCCADefaults())["B2"][0].eva_min, -5.1)

    def test_legacy_single_sheet_remains_supported(self):
        p = Path(__file__).resolve().parents[1] / "samples" / "example_extraction.json"
        self.assertTrue(run(Extraction.load(p), WCCADefaults()))


if __name__ == "__main__":
    unittest.main()
