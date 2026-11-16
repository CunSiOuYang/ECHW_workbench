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
    def test_existing_resistor_values_are_distinct_from_missing_values_and_inapplicable_sources(self):
        from src.models import AnalysisUnavailable, Component
        from src.resistor import resistor_extremes
        verified = {"kind": "manual", "verified": True, "reference": "validated fixture resistor"}
        component = Component(ref="R4", part="FIXTURE-R", value=1000, tol=0.01, tcr_ppm=100, aging=0.001,
            parameter_sources={key: dict(verified) for key in ["value", "tol", "tcr_ppm", "aging"]})
        cfg = WCCADefaults(strict=True, parameter_reference="validated fixture temperature")
        component.parameter_sources["tcr_ppm"]["verified"] = False
        with self.assertRaises(AnalysisUnavailable) as existing:
            resistor_extremes(component, cfg)
        diagnostic = existing.exception.parameter_diagnostics[0]
        self.assertEqual(diagnostic["state"], "source_unverified")
        self.assertEqual(diagnostic["value"], 100)
        self.assertEqual(diagnostic["checks"][0]["code"], "confirmation_missing")
        self.assertNotIn("缺少", str(existing.exception))
        self.assertEqual(component.tcr_ppm, 100)
        component.tcr_ppm = None
        with self.assertRaises(AnalysisUnavailable) as missing:
            resistor_extremes(component, cfg)
        self.assertEqual(missing.exception.parameter_diagnostics[0]["state"], "value_missing")
        component.tcr_ppm = 100
        component.parameter_sources["tcr_ppm"] = {**verified, "origin": "online", "limit_type": "guaranteed",
            "condition_scope": "full_operating_range", "matched_part": "FIXTURE-R", "temp_min": 0, "temp_max": 50}
        with self.assertRaises(AnalysisUnavailable) as outside:
            resistor_extremes(component, cfg)
        diagnostic = outside.exception.parameter_diagnostics[0]
        self.assertEqual(diagnostic["state"], "source_inapplicable")
        self.assertEqual(diagnostic["checks"][0]["code"], "temperature_uncovered")
        self.assertEqual(diagnostic["checks"][0]["documented"], [0, 50])
        self.assertEqual(component.tcr_ppm, 100)
        component.parameter_sources["tcr_ppm"].update(origin="review", condition_scope="project_conditions", temp_min=-40, temp_max=85)
        reviewed = resistor_extremes(component, cfg)
        self.assertEqual(reviewed.nominal, 1000)
        with self.assertRaises(AnalysisUnavailable) as changed_conditions:
            resistor_extremes(component, WCCADefaults(strict=True, temp_min=-50, parameter_reference="new temperature"))
        self.assertEqual(changed_conditions.exception.parameter_diagnostics[0]["state"], "source_inapplicable")

    def test_scoped_conditions_require_matching_explicit_values_and_do_not_reuse_legacy_notes(self):
        data = model()
        for block in data["blocks"]:
            block.pop("load_current_a", None)
            component = block["components"][0]
            component["parameters"] = ({"vout_nom": 5, "acc_total": 0.01, "dropout_max_v": 0.3}
                if block["id"] == "B1" else {"rout_min_ohm": 0, "rout_max_ohm": 20})
            component["parameter_sources"] = {key: {"kind": "manual", "verified": True, "reference": "fixture device"}
                for key in component["parameters"]}
        source = lambda values: {"kind": "manual", "verified": True, "reference": "engineer specified", "values": values}
        data["external_inputs"][0].update(reference="fixture supply", source=source({"nominal": 12, "tolerance": 0.1}))
        explicit = {"temp_min", "temp_max", "load_current_a"}
        missing = run(load(data), WCCADefaults(strict=True, condition_sources={}, parameter_reference="old note", explicit_parameters=explicit))
        self.assertEqual(missing.issues[0].scope, "project")
        sources = {"temperature": source({"tempMin": -40, "tempMax": 85})}
        missing_load = run(load(data), WCCADefaults(strict=True, condition_sources=sources, parameter_reference="old note", explicit_parameters=explicit))
        self.assertEqual(missing_load.issues[0].scope, "module")
        sources["load"] = source({"load": 0.02})
        complete = run(load(data), WCCADefaults(strict=True, condition_sources=sources, explicit_parameters=explicit))
        self.assertEqual(complete.issues, [])
        data["blocks"][0]["load_current_a"] = 0.03
        data["blocks"][0]["parameter_sources"] = {"load_current_a": source({"load": 0.02})}
        shared = run(load(data), WCCADefaults(strict=True, condition_sources=sources, explicit_parameters=explicit))
        self.assertEqual(shared["B2"][0].nominal, complete["B2"][0].nominal,
                 "A stale independent load must use the separately confirmed common rule")
        without_shared = {"temperature": sources["temperature"]}
        stale_load = run(load(data), WCCADefaults(strict=True, condition_sources=without_shared, explicit_parameters=explicit))
        self.assertEqual(stale_load.issues[0].scope, "module")
        data["blocks"][0]["parameter_sources"]["load_current_a"] = source({"load": 0.03})
        independent = run(load(data), WCCADefaults(strict=True, condition_sources=without_shared, explicit_parameters=explicit))
        self.assertEqual(independent.issues, [])
        changed = run(load(data), WCCADefaults(strict=True, condition_sources=sources, temp_min=0, explicit_parameters=explicit))
        self.assertEqual(changed.issues[0].scope, "project")
        sources["temperature"]["kind"] = "proposal"
        assumed = run(load(data), WCCADefaults(strict=True, condition_sources=sources, explicit_parameters=explicit))
        self.assertEqual(assumed.issues[0].scope, "project")
        sources["temperature"]["kind"] = "manual"
        no_explicit = run(load(data), WCCADefaults(strict=True, condition_sources=sources))
        self.assertEqual(no_explicit.issues[0].scope, "project")
        data["external_inputs"][0]["nominal"] = 6.3
        changed_input = run(load(data), WCCADefaults(strict=True, condition_sources=sources, explicit_parameters=explicit))
        self.assertEqual(changed_input.issues[0].scope, "input")

    def test_diagnostics_separate_project_conditions_from_component_parameters(self):
        data = model()
        data["external_inputs"][0]["reference"] = "validated project supply"
        buck = data["blocks"][1]
        buck["topology"] = "buck_adj"
        buck["components"] = [
            {"ref": "U1", "part": "FIXTURE-BUCK", "role": "regulator",
             "parameters": {"vref_nom": 1.2, "vref_min": 1.18, "vref_max": 1.22, "ifb_max_a": 0}},
            {"ref": "R2", "role": "fb_top", "value": 4220, "tol": 0.01, "tcr_ppm": 100, "aging": 0.001},
            {"ref": "R4", "role": "fb_bottom", "value": 1000, "tol": 0.01, "tcr_ppm": 100, "aging": 0.001},
        ]
        for component in buck["components"]:
            keys = component.get("parameters", {}) or ["value", "tol", "tcr_ppm", "aging"]
            component["parameter_sources"] = {key: {"kind": "manual", "verified": True,
                "reference": "validated fixture component specification"} for key in keys}
        inverter = data["blocks"][0]
        inverter["parameter_sources"] = {"load_current_a": {"kind": "project", "reference": "fixture load"}}
        inverter["components"][0]["parameters"] = {"rout_min_ohm": 0, "rout_max_ohm": 20}
        inverter["components"][0]["parameter_sources"] = {key: {"kind": "manual", "verified": True,
            "reference": "fixture inverter specification"} for key in ["rout_min_ohm", "rout_max_ohm"]}
        blocked = run(load(data), WCCADefaults(strict=True))
        self.assertEqual([(issue.block_id, issue.scope) for issue in blocked.issues],
                         [("B1", "project"), ("B2", "upstream")])
        self.assertEqual(blocked.issues[0].component_ref, "")
        self.assertIn("parameter_reference", blocked.issues[0].parameter_keys)
        complete = run(load(data), WCCADefaults(strict=True, parameter_reference="validated temperature specification"))
        self.assertEqual(complete.issues, [])
        buck["components"][1]["parameter_sources"]["tol"]["verified"] = False
        missing_component = run(load(data), WCCADefaults(strict=True, parameter_reference="validated temperature specification"))
        self.assertEqual(missing_component.issues[0].scope, "component")
        self.assertEqual(missing_component.issues[0].component_ref, "R2")
        self.assertEqual(missing_component.issues[0].parameter_keys, ["tol"])
        self.assertEqual(missing_component.issues[1].scope, "upstream")

    def test_strict_analysis_rejects_unverified_library_estimates(self):
        results = run(load(model()), WCCADefaults(strict=True))
        self.assertEqual(results["B1"], [])
        self.assertEqual(results.issues[0].code, "unverified_parameters")
        self.assertEqual(results.issues[0].scope, "input")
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

    def test_online_parameters_must_cover_the_current_part_and_temperature(self):
        data = model()
        data["blocks"] = [data["blocks"][1]]
        data["connections"] = []
        data["external_inputs"][0]["reference"] = "validated supply range"
        component = data["blocks"][0]["components"][0]
        component["parameters"] = {"vout_nom": 5, "acc_total": 0.01, "dropout_max_v": 0.3}
        component["parameter_sources"] = {key: {"kind": "datasheet", "verified": True,
            "reference": "official fixture datasheet p3", "origin": "online", "matched_part": "MIC5209-5.0",
            "limit_type": "guaranteed", "condition_scope": "full_operating_range", "temp_min": 0, "temp_max": 50,
            "vin_min_v": 6, "vin_max_v": 26, "load_min_a": 0, "load_max_a": 0.05}
            for key in component["parameters"]}
        valid = run(load(data), WCCADefaults(strict=True, temp_min=0, temp_max=50))
        self.assertEqual(valid.issues, [])
        outside = run(load(data), WCCADefaults(strict=True, temp_min=-40, temp_max=85))
        self.assertEqual(outside.issues[0].code, "unverified_parameters")
        self.assertEqual(outside.issues[0].parameter_diagnostics[0]["state"], "source_inapplicable")
        self.assertIn("temperature_uncovered", [check["code"] for check in outside.issues[0].parameter_diagnostics[0]["checks"]])
        component["part"] = "ANOTHER-LDO"
        wrong_part = run(load(data), WCCADefaults(strict=True, temp_min=0, temp_max=50))
        self.assertEqual(wrong_part.issues[0].code, "unverified_parameters")
        component["part"] = "MIC5209-5.0"
        wrong_load = run(load(data), WCCADefaults(strict=True, temp_min=0, temp_max=50, load_current_a=0.1))
        self.assertEqual(wrong_load.issues[0].code, "unverified_parameters")
        data["external_inputs"][0]["nominal"] = 3
        wrong_input = run(load(data), WCCADefaults(strict=True, temp_min=0, temp_max=50))
        self.assertEqual(wrong_input.issues[0].code, "unverified_parameters")

    def test_strict_load_cannot_inherit_an_unverified_extraction_value(self):
        from src.topologies import AnalysisContext
        from src.wcca_engine import analyze_block
        data = model()
        extraction = load(data)
        context = AnalysisContext(cfg=WCCADefaults(strict=True), kb={})
        with self.assertRaisesRegex(ValueError, "负载电流") as raised:
            analyze_block(extraction.blocks[0], context)
        self.assertEqual(raised.exception.scope, "module")
        self.assertEqual(raised.exception.parameter_keys, ["load_current_a"])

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
