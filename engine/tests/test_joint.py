import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.config import WCCADefaults
from src.joint import prepare, resolve_supply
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


def fixed_converter():
    part = "PDC-2412S"
    proof = {
        "kind": "datasheet", "reference": "fixture manufacturer p. 3", "verified": True, "origin": "online",
        "official": True, "limit_type": "guaranteed", "spec_kind": "fixed_output_envelope",
        "condition_scope": "full_operating_range", "model_kind": "isolated_dc_dc_fixed", "matched_part": part,
        "manufacturer": "fixture", "url": "https://example.com/data.pdf", "page": 3, "revision": "A",
        "quote": "Guaranteed regulated output 11.6 to 12.3 V",
        "vin_min_v": 18, "vin_max_v": 36, "temp_min": -20, "temp_max": 70,
        "load_min_a": 0.05, "load_max_a": 0.6, "temperature_basis": "ambient",
        "enable_wiring": "input_return", "output_mode": "default",
    }
    return {
        "id": "CONV", "name": "isolated supply", "source_id": "S1", "topology": "isolated_dc_dc_fixed",
        "input_net": "SUPPLY", "output_net": "RADIO_V", "load_current_a": 0.2,
        "fixed_dc_dc": {"part": part, "paired_ports": True, "enable_wiring": "input_return", "output_mode": "default"},
        "parameter_sources": {"load_current_a": {"kind": "project", "reference": "fixture load",
                                                 "verified": True, "values": {"load": 0.2}}},
        "components": [{"ref": "PS9", "role": "regulator", "part": part,
            "parameters": {"vout_nom": 12, "vout_min_v": 11.6, "vout_max_v": 12.3},
            "parameter_sources": {"vout_nom": {"kind": "bom", "reference": "fixture part row"},
                                  "vout_min_v": dict(proof), "vout_max_v": dict(proof)}}],
        "test_points": [],
    }


class FixedIsolatedTests(unittest.TestCase):
    def setUp(self):
        self.data = model()
        self.data["parameter_workflow"] = True
        self.converter = fixed_converter()
        self.data["blocks"] = [self.converter]
        self.data["connections"] = []
        self.input_values = {"nominal": 24, "tolerance": 0.1}
        self.input_source = {"kind": "project", "reference": "fixture supply", "verified": True, "values": self.input_values}
        self.data["external_inputs"] = [{"block_id": "CONV", **self.input_values, "source": self.input_source}]
        self.cfg = WCCADefaults(strict=True, temp_min=0, temp_max=55, explicit_parameters={"temp_min", "temp_max"},
            condition_sources={"temperature": {"kind": "project", "reference": "fixture ambient test",
                                               "verified": True, "values": {"tempMin": 0, "tempMax": 55}}})

    def evaluate(self):
        return run(load(self.data), self.cfg, allow_partial_branches=True)

    def test_documented_envelope_produces_a_rail_without_inventing_a_tp(self):
        results = self.evaluate()
        self.assertEqual(results.issues, [])
        self.assertEqual(results["CONV"], [])
        self.assertEqual(results.rail_outputs["CONV"], {"net": "RADIO_V", "source_id": "S1",
            "nominal": 12, "min_v": 11.6, "max_v": 12.3, "assumptions": []})
        self.assertIn("RADIO_V", render(load(self.data), results, self.cfg))

    def test_ideal_input_provenance_reaches_the_module_output_and_passive_output(self):
        self.cfg.allow_reference = True
        self.data["external_inputs"] = []
        self.data["ideal_pass_trial"] = {
            "stages": [
                {"id": "INPUT", "name": "input filter", "source_id": "S1",
                 "input_net": "SOURCE", "output_net": "SUPPLY", "topology": "input_protection_filter"},
                {"id": "OUTPUT", "name": "output filter", "source_id": "S1",
                 "input_net": "RADIO_V", "output_net": "PORT", "topology": "output_emi_filter"},
            ],
            "inputs": [{"block_id": "INPUT", **self.input_values, "source": self.input_source}],
            "links": [{"from": "INPUT", "to": "CONV", "return_evidence": "Input pair traced"},
                      {"from": "CONV", "to": "OUTPUT", "return_evidence": "Output pair traced"}],
        }
        results = self.evaluate()
        self.assertEqual(results.issues, [])
        self.assertEqual((results.ideal_outputs["OUTPUT"]["min_v"], results.ideal_outputs["OUTPUT"]["max_v"]), (11.6, 12.3))
        self.assertTrue(any("input filter" in note for note in results.rail_outputs["CONV"]["assumptions"]))
        self.converter["fixed_dc_dc"]["enable_wiring"] = "controlled"
        results = self.evaluate()
        self.assertEqual(results.rail_outputs, {})
        self.assertEqual(set(results.ideal_outputs), {"INPUT"})
        self.assertEqual({issue.code for issue in results.issues}, {"isolated_enable_unconfirmed", "upstream_unavailable"})

    def test_full_range_fit_and_actual_operating_conditions_are_independent_gates(self):
        self.data["external_inputs"][0].update(nominal=19, tolerance=0.1)
        self.input_values.update(nominal=19, tolerance=0.1)
        self.assertEqual(self.evaluate().issues[0].parameter_diagnostics[0]["checks"][0]["code"], "input_uncovered")
        self.data["external_inputs"][0].update(nominal=24, tolerance=0.1)
        self.input_values.update(nominal=24, tolerance=0.1)
        self.converter["parameter_sources"] = {}
        self.assertEqual(self.evaluate().issues[0].parameter_keys, ["load_current_a"])
        self.cfg.condition_sources.clear()
        self.assertEqual(self.evaluate().issues[0].scope, "project")

    def test_no_typical_mixed_source_or_other_part_is_allowed_even_in_exploration(self):
        self.cfg.strict = False
        source = self.converter["components"][0]["parameter_sources"]["vout_max_v"]
        for patch in ({"limit_type": "typical"}, {"matched_part": "OTHER"}, {"revision": "B"},
                      {"output_mode": "select_high"}, {"temperature_basis": "case"}):
            with self.subTest(patch=patch):
                original = source.copy()
                source.update(patch)
                results = self.evaluate()
                self.assertEqual(results.rail_outputs, {})
                self.assertEqual(results.issues[0].parameter_keys, ["vout_max_v"])
                source.clear()
                source.update(original)

    def test_same_positive_net_without_return_does_not_power_a_following_module(self):
        downstream = model()["blocks"][1]
        downstream["input_net"] = "RADIO_V"
        self.data["blocks"].append(downstream)
        extraction = load(self.data)
        self.assertEqual(resolve_supply(extraction)[0]["B1"].status, "pending")
        extraction.connections = [{"id": "paired", "kind": "net_name", "status": "confirmed",
            "evidence": "Same positive node", "return_evidence": "Same output return also traced",
            "from": {"block_id": "CONV", "source_id": "S1", "net": "RADIO_V"},
            "to": {"block_id": "B1", "source_id": "S1", "net": "RADIO_V"}}]
        self.assertEqual(resolve_supply(extraction)[0]["B1"].upstream, "CONV")


class JointTests(unittest.TestCase):
    def test_operating_input_limit_blocks_the_affected_stage_and_not_independent_outputs(self):
        data = model()
        data["connections"] = []
        data["external_inputs"].append({"block_id": "B2", "nominal": 6, "tolerance": 0.1})
        data["operating_input_limits"] = [{"block_id": "B1", "min_v": 14, "max_v": 160,
                                           "reference": "Fixture documented operating range"}]
        results = run(load(data), WCCADefaults(), allow_partial_branches=True)
        self.assertEqual(results["B1"], [])
        self.assertTrue(results["B2"])
        issue = next(item for item in results.issues if item.block_id == "B1")
        self.assertEqual(issue.code, "operating_input_range_exceeded")
        self.assertEqual(issue.severity, "unassessed")
        self.assertIn("Fixture documented operating range", issue.reason)

    def test_explicit_ideal_filters_copy_available_ranges_and_taint_only_dependent_results(self):
        data = model()
        data["parameter_workflow"] = True
        data["blocks"].append({
            "id": "B3", "name": "local regulator", "source_id": "S1",
            "topology": "ldo_fixed", "input_net": "FILT", "output_net": "OUT3",
            "components": [{"ref": "U3", "role": "regulator", "part": "MIC5209-5.0"}],
            "test_points": [{"id": "TP3", "net": "OUT3"}],
        })
        data["ideal_pass_trial"] = {
            "stages": [
                {"id": "FILTER", "name": "input filter", "source_id": "S1",
                 "topology": "input_protection_filter", "input_net": "VBAT", "output_net": "FILT"},
                {"id": "OUTPUT", "name": "output filter", "source_id": "S1",
                 "topology": "output_emi_filter", "input_net": "+5V", "output_net": "J2"},
            ],
            "inputs": [{"block_id": "FILTER", "nominal": 10, "tolerance": 0.1}],
            "links": [{"from": "FILTER", "to": "B3", "return_evidence": "Exact same unnamed return traced on the original sheet"},
                      {"from": "B1", "to": "OUTPUT", "reference_net": "GND"}],
        }
        extraction = load(data)
        results = run(extraction, WCCADefaults(), allow_partial_branches=True)
        self.assertEqual((results.ideal_outputs["FILTER"]["min_v"], results.ideal_outputs["FILTER"]["max_v"]), (9, 11))
        self.assertIn("OUTPUT", results.ideal_outputs, "A calculated rail can feed a filter without a physical output TP")
        self.assertNotIn("FILTER", results, "A trial output is not a new physical TP")
        self.assertEqual(results["B3"][0].quality, "reference")
        self.assertTrue(any(note.startswith("理想直通试算：") for note in results["B3"][0].assumptions))
        self.assertEqual(results["B2"][0].quality, "supported")

        formal = run(extraction, WCCADefaults(strict=True), allow_partial_branches=True)
        self.assertFalse(formal.ideal_outputs)
        self.assertFalse(formal["B3"])

        data["ideal_pass_trial"]["links"] = []
        disconnected = run(load(data), WCCADefaults(), allow_partial_branches=True)
        self.assertFalse(disconnected["B3"], "A matching net name is not an allowed trial wire")
        self.assertNotIn("OUTPUT", disconnected.ideal_outputs)
        data["ideal_pass_trial"]["inputs"][0]["nominal"] = -10
        reversed_diode = run(load(data), WCCADefaults(), allow_partial_branches=True)
        self.assertNotIn("FILTER", reversed_diode.ideal_outputs)
        self.assertIn("ideal_pass_polarity", [issue.code for issue in reversed_diode.issues])

    def test_no_supported_power_blocks_produces_a_drawing_level_unassessed_report(self):
        joint = model()
        joint.update(blocks=[], connections=[], external_inputs=[])
        for data in (joint, {"blocks": []}):
            with self.subTest(schema=data.get("schema_version", 1)):
                extraction = load(data)
                cfg = WCCADefaults()
                result = run(extraction, cfg)
                self.assertFalse(result)
                self.assertEqual(result.supply_graph["inputs"], {})
                self.assertEqual([(issue.block_id, issue.code, issue.severity) for issue in result.issues],
                                 [("", "no_supported_power_blocks", "unassessed")])
                self.assertIn("本次图纸 [no_supported_power_blocks]", render(extraction, result, cfg))

        bad = model()
        bad.update(blocks=[], external_inputs=[])
        with self.assertRaisesRegex(ValueError, "endpoint does not match"):
            run(load(bad), WCCADefaults())

    def test_supply_graph_records_the_edges_used_for_cascade_and_actual_blocking(self):
        data = model()
        expected = {"status": "connected", "upstream": "B1", "cross_page": True, "blocked": False}
        result = run(load(data), WCCADefaults())
        route = result.supply_graph["inputs"]["B2"]
        self.assertEqual({key: route[key] for key in expected}, expected)
        self.assertTrue(result["B2"])

        data["blocks"][1]["components"][0]["part"] = "UNKNOWN_LDO"
        result = run(load(data), WCCADefaults())
        route = result.supply_graph["inputs"]["B2"]
        self.assertEqual({key: route[key] for key in expected}, {**expected, "blocked": True})
        self.assertEqual(next(issue.upstream_block_id for issue in result.issues if issue.block_id == "B2"), "B1")
        self.assertEqual(result["B2"], [])

    def test_supply_graph_refuses_ambiguous_rejected_and_cyclic_local_edges(self):
        data = model()
        data["connections"] = []
        consumer, producer = data["blocks"]
        consumer.update(input_net="+5V", source_id="S1")
        alternative = {**producer, "id": "B3", "name": "Other source", "components": [], "input_net": "VIN2"}
        data["blocks"].append(alternative)
        inputs, _ = resolve_supply(load(data))
        self.assertEqual((inputs["B2"].status, inputs["B2"].candidates), ("conflict", ["B1", "B3"]))
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            run(load(data), WCCADefaults())
        data["connections"] = [{
            "id": "reject", "kind": "net_name", "status": "rejected", "evidence": "fixture, disconnected",
            "from": {"block_id": "B3", "source_id": "S1", "net": "+5V"},
            "to": {"block_id": "B2", "source_id": "S1", "net": "+5V"},
        }]
        inputs, _ = resolve_supply(load(data))
        self.assertEqual(inputs["B2"].upstream, "B1")
        alternative["source_id"] = "S2"
        producer["input_net"] = consumer["output_net"]
        data["external_inputs"] = []
        inputs, _ = resolve_supply(load(data))
        self.assertEqual((inputs["B1"].status, inputs["B2"].status, inputs["B3"].status), ("cycle", "cycle", "unknown"))
        self.assertEqual(inputs["B1"].upstream, "")

    def test_supply_inspection_accepts_pending_links_without_calculating_or_writing(self):
        data = model()
        data["connections"][0]["status"] = "pending"
        data["connections"][0]["evidence"] = "同名端子尚待核对"
        with tempfile.TemporaryDirectory() as root:
            process = subprocess.run([sys.executable, "-B", str(Path(__file__).resolve().parents[1] / "main.py"), "supply-graph"],
                input=json.dumps(data, ensure_ascii=False).encode("utf-8"), capture_output=True, cwd=root, timeout=10)
            self.assertEqual(process.returncode, 0, process.stderr)
            graph = json.loads(process.stdout)
            self.assertEqual(graph["inputs"]["B2"]["status"], "pending")
            self.assertEqual(graph["inputs"]["B2"]["candidates"], ["B1"])
            self.assertFalse(graph["inputs"]["B2"]["upstream"])
            self.assertNotIn("_analysis_status", graph)
            self.assertFalse(list(Path(root).iterdir()))

    def test_trial_input_taints_only_dependent_results_and_pending_links_do_not_block_other_rails(self):
        data = model()
        manual = {"kind": "manual", "verified": True, "reference": "fixture confirmed conditions"}
        trial = {"kind": "proposal", "origin": "assessment-trial", "verified": False,
                 "reference": "首轮试算：12 V ±5%（非保证供电范围）"}
        ldo_parameters = {"vout_nom": 5, "acc_total": 0.02, "dropout_max_v": 0.6}
        data["blocks"][1]["components"][0].update(parameters=ldo_parameters,
            parameter_sources={key: manual for key in ldo_parameters})
        data["blocks"][0]["parameter_sources"] = {"load_current_a": {**manual, "values": {"load": 0.02}}}
        pump = data["blocks"][0]["components"][0]
        pump["parameters"] = {"rout_min_ohm": 0, "rout_max_ohm": 20}
        pump["parameter_sources"] = {key: manual for key in pump["parameters"]}
        data["blocks"].append({"id": "B3", "name": "independent", "source_id": "S1",
            "topology": "ldo_fixed", "input_net": "VIN3", "output_net": "OUT3",
            "components": [{**data["blocks"][1]["components"][0], "ref": "U3", "bbox": None, "locations": []}],
            "test_points": [{"id": "TP3", "net": "OUT3"}]})
        inputs = {"nominal": 12, "tolerance": 0.05}
        data["external_inputs"] = [
            {"block_id": "B1", **inputs, "source": {**trial, "values": inputs}},
            {"block_id": "B3", **inputs, "source": {**manual, "values": inputs}},
        ]
        cfg = WCCADefaults(strict=True, allow_reference=True,
                          explicit_parameters={"temp_min", "temp_max"},
                          condition_sources={"temperature": {**manual, "values": {"tempMin": -40, "tempMax": 85}}})
        result = run(load(data), cfg)
        self.assertIn(trial["reference"], result["B2"][0].assumptions)
        self.assertEqual(result["B2"][0].quality, "reference")
        self.assertEqual(result["B3"][0].quality, "supported")
        formal = WCCADefaults(strict=True, explicit_parameters=cfg.explicit_parameters,
                             condition_sources=cfg.condition_sources)
        self.assertEqual(run(load(data), formal)["B2"], [])
        data["connections"][0]["status"] = "pending"
        result = run(load(data), cfg)
        self.assertEqual(result["B2"], [])
        self.assertEqual(result["B3"][0].quality, "supported")
        self.assertEqual([(issue.block_id, issue.code) for issue in result.issues], [("B2", "unconfirmed_connection")])
        with self.assertRaisesRegex(ValueError, "unconfirmed"):
            run(load(data), formal)

    def test_automatic_reference_mode_distinguishes_cited_estimates_and_propagates_them(self):
        data = model()
        data["external_inputs"][0]["reference"] = "fixture supply"
        component = data["blocks"][1]["components"][0]
        component["parameters"] = {"vout_nom": 5, "acc_total": 0.02, "dropout_max_v": 0.6}
        source = {"kind": "datasheet", "origin": "online", "official": True,
            "matched_part": "MIC5209-5.0", "verified": False,
            "reference": "synthetic official PDF p3", "url": "https://www.microchip.com/fixture.pdf",
            "revision": "fixture", "page": 3, "quote": "Synthetic typical electrical characteristics",
            "limit_type": "typical", "condition_scope": "specified_test_conditions",
            "temp_min": 25, "temp_max": 25, "vin_min_v": 6, "vin_max_v": 26,
            "load_min_a": 0.5, "load_max_a": 0.5}
        component["parameter_sources"] = {key: dict(source) for key in component["parameters"]}
        for key in ["rout_min_ohm", "rout_max_ohm"]:
            value = 0 if key == "rout_min_ohm" else 20
            data["blocks"][0]["components"][0].setdefault("parameters", {})[key] = value
            data["blocks"][0]["components"][0].setdefault("parameter_sources", {})[key] = {
                "kind": "manual", "verified": True, "reference": "fixture inverter limits"}
        cfg = WCCADefaults(strict=True, allow_reference=True, parameter_reference="fixture conditions",
                          explicit_parameters={"load_current_a"})
        result = run(load(data), cfg)
        self.assertEqual(result.issues, [])
        self.assertEqual(result["B2"][0].quality, "reference")
        self.assertTrue(result["B2"][0].assumptions)
        strict = run(load(data), WCCADefaults(strict=True, parameter_reference="fixture conditions"))
        self.assertEqual(strict["B2"], [])
        component["parameter_sources"]["acc_total"]["matched_part"] = "ANOTHER-LDO"
        wrong = run(load(data), cfg)
        self.assertEqual(wrong["B2"], [], "Reference mode must never accept another device's limits")
        component["parameter_sources"]["acc_total"] = {}
        missing = run(load(data), cfg)
        self.assertEqual(missing["B2"], [], "Unknown data cannot be invented from library estimates")

    def test_rated_output_current_produces_a_risk_without_fabricated_voltage(self):
        data = model()
        data["blocks"] = [data["blocks"][1]]
        data["blocks"][0]["test_points"] = [{"id": "TP1", "net": "+5V"}]
        data["connections"] = []
        data["external_inputs"][0]["reference"] = "fixture supply"
        block = data["blocks"][0]
        block["load_current_a"] = 2
        block["parameter_sources"] = {"load_current_a": {
            "kind": "manual", "verified": True, "reference": "fixture actual module load"}}
        component = block["components"][0]
        component["parameters"] = {"iout_max_a": 0.5}
        component["parameter_sources"] = {"iout_max_a": {
            "kind": "datasheet", "origin": "online", "official": True, "verified": True,
            "matched_part": component["part"], "limit_type": "guaranteed", "spec_kind": "rated_limit",
            "reference": "synthetic rated-current document", "url": "https://www.microchip.com/fixture.pdf",
            "revision": "fixture", "page": 1, "quote": "Synthetic 500 mA rated output current limit"}}
        cfg = WCCADefaults(strict=True, allow_reference=True, parameter_reference="fixture conditions")
        result = run(load(data), cfg)
        self.assertEqual(result["B1"], [])
        self.assertEqual(result.issues[0].code, "output_current_rating_exceeded")
        self.assertEqual(result.issues[0].severity, "risk")
        self.assertIn("2 A", result.issues[0].reason)
        self.assertIn("0.5 A", result.issues[0].reason)
        self.assertEqual(component["parameters"], {"iout_max_a": 0.5})
        component["parameter_sources"]["iout_max_a"]["spec_kind"] = "test_point"
        test_only = run(load(data), cfg)
        self.assertNotEqual(test_only.issues[0].code, "output_current_rating_exceeded",
            "A parameter test current must not be mistaken for the device's rated current")
        source = component["parameter_sources"]["iout_max_a"]
        source["spec_kind"] = "rated_limit"
        quote = source.pop("quote")
        incomplete = run(load(data), cfg)
        self.assertNotEqual(incomplete.issues[0].code, "output_current_rating_exceeded",
            "An online rating without traceable document evidence must not become a design verdict")
        source["quote"] = quote
        component["parameters"]["fitted"] = False
        not_fitted = run(load(data), cfg)
        self.assertEqual(not_fitted.issues[0].code, "not_fitted")
        component["parameters"].pop("fitted")
        component["parameters"]["device_kind"] = "opamp"
        wrong_model = run(load(data), cfg)
        self.assertEqual(wrong_model.issues[0].code, "unsupported_model")
        component["parameters"].pop("device_kind")
        block.pop("load_current_a")
        cfg.load_current_a = 2
        no_actual_load = run(load(data), cfg)
        self.assertNotEqual(no_actual_load.issues[0].code, "output_current_rating_exceeded",
            "A default load is not an actual project load")

    def test_reference_resistor_edits_require_real_finite_values_without_defaulting_missing_fields(self):
        from src.models import AnalysisUnavailable, Component
        from src.resistor import resistor_extremes
        proposed = {"kind": "proposal", "origin": "user-edit", "verified": False}
        component = Component(ref="R1", value=1000, tol=0.01, tcr_ppm=100, aging=0.001,
            parameter_sources={key: dict(proposed) for key in ["value", "tol", "tcr_ppm", "aging"]})
        cfg = WCCADefaults(strict=True, allow_reference=True, parameter_reference="Synthetic fixture project temperature")
        self.assertEqual(resistor_extremes(component, cfg).nominal, 1000)
        self.assertTrue(cfg.reference_notes)
        for key in ["value", "tol", "tcr_ppm", "aging"]:
            previous = getattr(component, key)
            for value in [None, True, float("inf")]:
                with self.subTest(key=key, value=value):
                    setattr(component, key, value)
                    with self.assertRaises(AnalysisUnavailable):
                        resistor_extremes(component, cfg)
            setattr(component, key, previous)

    def test_downstream_overload_is_reported_even_when_upstream_has_no_valid_output(self):
        data = model()
        data["external_inputs"][0]["reference"] = "Synthetic fixture supply"
        for block in data["blocks"]:
            block["load_current_a"] = 2
            block["parameter_sources"] = {"load_current_a": {
                "kind": "manual", "verified": True, "reference": "Synthetic actual load"}}
            component = block["components"][0]
            component["parameters"] = {"iout_max_a": 0.5}
            component["parameter_sources"] = {"iout_max_a": {
                "kind": "manual", "verified": True, "reference": "Synthetic explicit rated limit",
                "limit_type": "guaranteed", "spec_kind": "rated_limit"}}
        cfg = WCCADefaults(strict=True, parameter_reference="Synthetic project conditions")
        result = run(load(data), cfg)
        self.assertEqual({issue.block_id: issue.code for issue in result.issues},
            {"B1": "output_current_rating_exceeded", "B2": "output_current_rating_exceeded"})
        self.assertTrue(all(issue.severity == "risk" for issue in result.issues))
        self.assertEqual(result["B1"], [])
        self.assertEqual(result["B2"], [])
        data["blocks"][0]["parameter_sources"] = {}
        unsourced = run(load(data), cfg)
        self.assertEqual(next(issue for issue in unsourced.issues if issue.block_id == "B2").code,
            "upstream_unavailable", "An unsourced/default load must not create an independent overload verdict")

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

    def test_adopted_local_pdf_revalidates_field_part_and_envelope_before_calculation(self):
        data = model()
        data.update(blocks=[data["blocks"][1]], connections=[])
        data["external_inputs"][0]["reference"] = "fixture supply range"
        block = data["blocks"][0]
        manual = {"kind": "manual", "verified": True, "reference": "fixture operating data"}
        block.update(load_current_a=0.02, parameter_sources={"load_current_a": manual},
                     test_points=[{"id": "TP_LDO", "net": "+5V"}])
        component = block["components"][0]
        component["parameters"] = {"vout_nom": 5, "acc_total": 0.01, "dropout_max_v": 0.3}
        component["parameter_sources"] = {key: manual for key in component["parameters"]}
        proof = {"kind": "datasheet", "origin": "local_pdf", "verified": True, "reference": "fixture, p. 2",
                 "document_sha256": "a" * 64, "quote": "Guaranteed total output accuracy: +/- 1%",
                 "page": 2, "matched_part": component["part"], "parameter_key": "acc_total",
                 "limit_type": "guaranteed", "condition_scope": "full_operating_range", "temp_min": 0,
                 "temp_max": 50, "vin_min_v": 6, "vin_max_v": 20, "load_min_a": 0, "load_max_a": 0.1}
        component["parameter_sources"]["acc_total"] = proof
        self.assertEqual(run(load(data), WCCADefaults(strict=True, temp_min=0, temp_max=50))["B1"][0].tp_id,
                         "TP_LDO")
        for strict in (True, False):
            result = run(load(data), WCCADefaults(strict=strict, temp_min=-20, temp_max=50))
            self.assertEqual(result["B1"], [])
            checks = result.issues[0].parameter_diagnostics[0]["checks"]
            self.assertIn("temperature_uncovered", [check["code"] for check in checks])
        for change, code in [({"parameter_key": "vout_nom"}, "local_evidence_invalid"),
                             ({"matched_part": "MIC5209-3.3"}, "part_mismatch"),
                             ({"limit_type": "typical"}, "not_guaranteed"),
                             ({"load_max_a": 0.01}, "load_uncovered"),
                             ({"vin_max_v": 12}, "input_uncovered")]:
            with self.subTest(code=code):
                component["parameter_sources"]["acc_total"] = {**proof, **change}
                result = run(load(data), WCCADefaults(strict=True, temp_min=0, temp_max=50))
                self.assertEqual(result["B1"], [])
                checks = result.issues[0].parameter_diagnostics[0]["checks"]
                self.assertIn(code, [check["code"] for check in checks])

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

    def test_bad_auxiliary_tp_does_not_discard_the_actual_output_rail(self):
        for with_output_tp in (True, False):
            with self.subTest(with_output_tp=with_output_tp):
                data = model()
                source = data["blocks"][1]
                if with_output_tp:
                    source["test_points"] = [
                        {"id": "TP_OUT", "net": "+5V", "bbox": [45, 40, 10, 10]},
                        {"id": "TP_PEER", "net": "+5V", "bbox": [65, 40, 10, 10]},
                    ]
                source["test_points"].append({"id": "TP_EN", "net": "EN", "bbox": [10, 60, 10, 10]})
                extraction, cfg = load(data), WCCADefaults()
                results = run(extraction, cfg)
                self.assertEqual([point.tp_id for point in results["B1"]],
                                 ["TP_OUT", "TP_PEER"] if with_output_tp else [])
                self.assertEqual([point.tp_id for point in results["B2"]], ["TP1"])
                self.assertFalse(results.supply_graph["inputs"]["B2"]["blocked"])
                self.assertEqual([(issue.scope, issue.block_id, issue.test_points) for issue in results.issues],
                                 [("test_point", "B1", ["TP_EN"])])
                report = render(extraction, results, cfg)
                self.assertIn("受影响 TP: TP_EN", report)
                self.assertIn("| TP1 |", report)
                if with_output_tp:
                    self.assertIn("| TP_OUT |", report)

    def test_pending_connections_fail_closed(self):
        data = model()
        data["connections"][0]["status"] = "pending"
        with self.assertRaisesRegex(ValueError, "unconfirmed"):
            run(load(data), WCCADefaults())

    def test_partial_workbench_run_keeps_an_independent_branch_when_supply_is_not_resolved(self):
        for state in ("pending", "conflict"):
            with self.subTest(state=state):
                data = model()
                data["blocks"][1]["test_points"] = [{"id": "TP_OUT", "net": "+5V"}]
                if state == "pending":
                    data["connections"][0]["status"] = state
                else:
                    data["external_inputs"].append({"block_id": "B2", "nominal": 5, "tolerance": 0.1})
                result = run(load(data), WCCADefaults(), allow_partial_branches=True)
                self.assertEqual([point.tp_id for point in result["B1"]], ["TP_OUT"])
                self.assertEqual(result["B2"], [])
                self.assertEqual(result.supply_graph["inputs"]["B2"]["status"], state)
                self.assertEqual([(issue.block_id, issue.code) for issue in result.issues],
                                 [("B2", "unconfirmed_connection" if state == "pending" else "supply_conflict")])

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
            for flag, mode in [("--strict", "strict"), ("--qualified", "automatic")]:
                with self.subTest(mode=mode):
                    process = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "main.py"),
                        "analyze", "--json", str(extraction), "--out", str(output), "--results-only", flag],
                        capture_output=True, encoding="utf-8")
                    self.assertEqual(process.returncode, 0, process.stderr)
                    self.assertEqual(json.loads(process.stdout)["mode"], mode)
                    self.assertFalse(output.exists())
                    payload = json.loads(output.with_suffix(".json").read_text(encoding="utf-8"))
                    self.assertEqual(payload["_analysis_status"], "unavailable")
                    self.assertEqual(payload["_supply_graph"], {"schema_version": 1, "inputs": {}})
                    self.assertEqual(payload["_settings"]["temp_min"], WCCADefaults().temp_min)
                    self.assertEqual(payload["_settings"]["mode"], mode)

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
