"""Phase 4 reproducibility, manifest integrity, and TFLite inference verification tests."""
import hashlib
import json
import unittest
from pathlib import Path

import numpy as np
import tensorflow as tf

BASE_DIR = Path(__file__).resolve().parent
ASSETS_DIR = BASE_DIR.parent / "android" / "sensing-core" / "src" / "main" / "assets"
MANIFEST_PATH = ASSETS_DIR / "models" / "model_manifest.json"
EVAL_REPORT_PATH = BASE_DIR / "eval_report.json"
FL_REPORT_PATH = BASE_DIR / "federated_eval_report.json"


class Phase4MlPipelineTests(unittest.TestCase):
    def test_model_manifest_files_exist_and_sha256_match(self):
        self.assertTrue(MANIFEST_PATH.exists(), "model_manifest.json missing")
        manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        models = manifest["models"]
        self.assertGreaterEqual(len(models), 2)
        for entry in models:
            model_path = ASSETS_DIR / entry["file"]
            self.assertTrue(model_path.exists(), f"Missing model file: {model_path}")
            data = model_path.read_bytes()
            self.assertEqual(len(data), entry["size_bytes"])
            self.assertEqual(hashlib.sha256(data).hexdigest(), entry["sha256"])

    def test_exported_tflite_models_run_cleanly(self):
        manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        for entry in manifest["models"]:
            model_bytes = (ASSETS_DIR / entry["file"]).read_bytes()
            interp = tf.lite.Interpreter(model_content=model_bytes)
            interp.allocate_tensors()
            for det in interp.get_input_details():
                interp.set_tensor(det["index"], np.zeros(det["shape"], dtype=np.float32))
            interp.invoke()
            out = interp.get_tensor(interp.get_output_details()[0]["index"])
            self.assertTrue(np.all(np.isfinite(out)))

    def test_eval_and_fl_reports_show_zero_leakage_and_robustness(self):
        eval_rep = json.loads(EVAL_REPORT_PATH.read_text(encoding="utf-8"))
        self.assertTrue(eval_rep["split_info"]["zero_group_leakage"])
        self.assertGreater(eval_rep["models"]["tiny_int8"]["roc_auc"], 0.90)
        self.assertGreater(
            eval_rep["models"]["tiny_int8"]["roc_auc"],
            eval_rep["baselines"]["myshake_2016_features"]["roc_auc"],
        )

        fl_rep = json.loads(FL_REPORT_PATH.read_text(encoding="utf-8"))
        self.assertLess(fl_rep["fedavg"][-1]["test_roc_auc"], 0.25)
        self.assertGreater(fl_rep["krum"][-1]["test_roc_auc"], 0.85)


if __name__ == "__main__":
    unittest.main()
