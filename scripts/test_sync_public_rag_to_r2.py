"""Offline unit tests for scripts/sync-public-rag-to-r2.py (SYNC-DOC-01 & SYNC-DOC-12).

Synthetic data only; secret-looking tokens are assembled at runtime from parts.
"""

from __future__ import annotations

import importlib.util
import json
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parent / "sync-public-rag-to-r2.py"
AI_RULES_DIR = Path(os.environ.get("AI_RULES_DIR") or "/home/antigravity/BigSimmo/ai-rules")

_SPEC = importlib.util.spec_from_file_location("sync_public_rag_to_r2", str(SCRIPT_PATH))
assert _SPEC and _SPEC.loader
sync_mod = importlib.util.module_from_spec(_SPEC)
import sys
sys.modules[_SPEC.name] = sync_mod
_SPEC.loader.exec_module(sync_mod)


class TestSyncPublicRagHardening(unittest.TestCase):
    def setUp(self) -> None:
        sync_mod._FILTER_CACHE.clear()

    def test_fails_closed_when_patient_filter_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            empty_rules = Path(tmp) / "no-ai-rules"
            empty_rules.mkdir()
            with self.assertRaises(sync_mod.PrivacyAbortError):
                sync_mod.load_canonical_patient_filter(empty_rules)
            rc = sync_mod.main(["--inbox-dir", str(Path(tmp) / "missing"), "--ai-rules-dir", str(empty_rules)])
            self.assertEqual(rc, 2)

    def test_screens_phi_secrets_and_cross_field_splits_without_filename_leak(self) -> None:
        self.assertTrue((AI_RULES_DIR / "patient_filter.py").is_file(), f"Missing ai-rules at {AI_RULES_DIR}")
        vectors = {
            "openai_key": "sk-" + "proj-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4",
            "gsk_key": "gsk_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0",
            "pem_key": "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADAN\n-----END " + "PRIVATE KEY-----",
            "ihi": "Identifier 800360 1234 5678 90",
            "ndis": "NDIS participant 123456789",
            "dva": "DVA file WA123456",
            "tfn": "TFN 123 456 789",
            "urn_label": "URN 1234567",
            "mrn_label": "Medical record number 1234567",
            "dob_no_colon": "Patient Jane Citizen DOB 01/02/1980",
            "bare_spaced_umrn": "Jane Citizen A123 4567",
            "rph_abbrev": "Internal RPH escalation note",
        }
        with tempfile.TemporaryDirectory() as tmp:
            for name, body in vectors.items():
                doc = Path(tmp) / f"Jane_Citizen_Secret_{name}.md"
                doc.write_text(body, encoding="utf-8")
                with self.assertRaises(sync_mod.PrivacyAbortError, msg=name) as ctx:
                    sync_mod.screen_text_and_path(doc, ai_rules_dir=AI_RULES_DIR)
                self.assertNotIn("Jane_Citizen_Secret", str(ctx.exception), name)
                self.assertNotIn(body, str(ctx.exception), name)

            # Cross-field split: name in metadata, UMRN in body
            split_doc = Path(tmp) / "clean_doc.md"
            split_doc.write_text("Reference ID A1234567 attached.", encoding="utf-8")
            with self.assertRaises(sync_mod.PrivacyAbortError):
                sync_mod.screen_text_and_path(
                    split_doc,
                    extra_metadata="Patient: Jane Citizen",
                    ai_rules_dir=AI_RULES_DIR,
                )

            # Fixture-like path must NEVER exempt PHI (source_path is always None)
            fixture_dir = Path(tmp) / "fixtures"
            fixture_dir.mkdir()
            fixture_doc = fixture_dir / "safety-gate-cases.md"
            fixture_doc.write_text("Patient: Jane Citizen UMRN A1234567", encoding="utf-8")
            with self.assertRaises(sync_mod.PrivacyAbortError):
                sync_mod.screen_text_and_path(fixture_doc, ai_rules_dir=AI_RULES_DIR)

            # Clean international reference passes
            clean = Path(tmp) / "nice_guideline.md"
            clean.write_text("General public literature overview of lithium monitoring intervals.", encoding="utf-8")
            sync_mod.screen_text_and_path(clean, extra_metadata="NICE Guideline", ai_rules_dir=AI_RULES_DIR)

    def test_decision_2a_admission_and_withholds_on_router_and_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib = root / "library"
            lib.mkdir()
            good_md = lib / "good.md"
            good_md.write_text("Public clinical reference text without identifiers.", encoding="utf-8")
            withhold_file = root / "withhold.txt"
            withhold_file.write_text("# comment\nwithheld_doc_99\n", encoding="utf-8")
            withheld_ids = sync_mod.load_withhold_ids(withhold_file)

            def run_router(doc: dict) -> list:
                router = root / "guidelines_router.json"
                router.write_text(json.dumps({"documents": [doc]}), encoding="utf-8")
                return sync_mod.collect_from_router(
                    router_path=router,
                    library_root=root,
                    prefix="public-rag/",
                    limit=None,
                    doc_types=None,
                    skip_flagged=False,
                    flagged_log=[],
                    withheld_ids=withheld_ids,
                    ai_rules_dir=AI_RULES_DIR,
                )

            base = {
                "doc_id": "nice_01",
                "privacy_bucket": sync_mod.BUCKET_1,
                "phi_flags": 0,
                "verbatim_md": "library/good.md",
                "title": "Public Reference",
                "doc_type": "international_reference",
            }
            cands = run_router(base)
            self.assertEqual(len(cands), 1)
            self.assertEqual(cands[0].phi_flags, 0)
            self.assertEqual(cands[0].privacy_bucket, sync_mod.BUCKET_1)

            bad_mutations = [
                {k: v for k, v in base.items() if k != "phi_flags"},
                {**base, "phi_flags": 1},
                {**base, "phi_flags": -1},
                {**base, "phi_flags": 0.0},
                {**base, "phi_flags": "0"},
                {**base, "phi_flags": False},
                {**base, "phi_flags": True},
                {**base, "bucket": "BUCKET_2_HEALTH_SERVICE_SOP_REVIEW"},
                {**base, "has_phi_hits": True},
                {**base, "phi_hits": ["umrn"]},
                {**base, "bad": True},
                {**base, "quarantined": True},
                {**base, "cloud_eligible": False},
                {**base, "triage_status": "hold"},
                {**base, "doc_id": "withheld_doc_99"},
                {**base, "doc_id": "Detailed_Clozapine_Guide_1_ccd1b745"},
                {**base, "doc_id": "chart_1a4acec9fc53"},
                {**base, "doc_id": "chart_fec425ba4140"},
            ]
            for mut in bad_mutations:
                with self.assertRaises(sync_mod.PrivacyAbortError, msg=str(mut)):
                    run_router(mut)

            # Missing explicit withhold file fails closed
            with self.assertRaises(sync_mod.PrivacyAbortError):
                sync_mod.load_withhold_ids(root / "missing-withhold.txt")

            # Manifest records branch checks strict integer phi_flags == 0
            manifest = root / "manifest.json"
            manifest.write_text(json.dumps({
                "records": [{
                    "bucket": sync_mod.BUCKET_1,
                    "phi_flags": "0",
                    "inspection_mode": "full_content",
                    "path": "library/good.md",
                }]
            }), encoding="utf-8")
            with self.assertRaises(sync_mod.PrivacyAbortError):
                sync_mod.collect_from_manifest(
                    manifest,
                    root,
                    "public-rag/",
                    withheld_ids=withheld_ids,
                    ai_rules_dir=AI_RULES_DIR,
                )

    def test_path_traversal_and_symlink_containment(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "root"
            root.mkdir()
            outside = Path(tmp) / "outside.md"
            outside.write_text("outside secret", encoding="utf-8")

            with self.assertRaises(sync_mod.PrivacyAbortError):
                sync_mod._ensure_contained(root, "../outside.md", allow_absolute=False)
            with self.assertRaises(sync_mod.PrivacyAbortError):
                sync_mod._ensure_contained(root, str(outside), allow_absolute=True)

            link = root / "escape.md"
            link.symlink_to(outside)
            with self.assertRaises(sync_mod.PrivacyAbortError):
                sync_mod.collect_from_inbox(root, "public-rag/", ai_rules_dir=AI_RULES_DIR)

    def test_zip_bomb_and_xml_entity_guards(self) -> None:
        self.assertGreaterEqual(sync_mod.MIN_TEXT_CHARS, 200)
        with tempfile.TemporaryDirectory() as tmp:
            dtd_docx = Path(tmp) / "dtd.docx"
            with zipfile.ZipFile(dtd_docx, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                zf.writestr("word/document.xml", "<!DOCTYPE foo [<!ENTITY x 'y'>]><doc>&x;</doc>")
            with self.assertRaises(sync_mod.PrivacyAbortError):
                sync_mod.extract_text_for_screening(dtd_docx)

            bomb_docx = Path(tmp) / "bomb.docx"
            payload = ("A" * (2 * 1024 * 1024)).encode("utf-8")
            with zipfile.ZipFile(bomb_docx, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                zf.writestr("word/document.xml", payload)
            with self.assertRaises(sync_mod.PrivacyAbortError):
                sync_mod.extract_text_for_screening(bomb_docx)

    def test_ai_search_metadata_hash_keys_and_fail_closed_listings(self) -> None:
        item_a = sync_mod.CandidateFile(
            source_path=Path("a" * 150 + ".md"),
            r2_key="public-rag/inbox/sub1/" + "a" * 150 + ".md",
            size_bytes=10,
            sha256="1" * 64,
            source_kind="inbox_public",
            privacy_bucket=sync_mod.BUCKET_1,
            phi_flags=0,
        )
        item_b = sync_mod.CandidateFile(
            source_path=Path("a" * 150 + ".md"),
            r2_key="public-rag/inbox/sub2/" + "a" * 150 + ".md",
            size_bytes=10,
            sha256="2" * 64,
            source_kind="inbox_public",
            privacy_bucket=sync_mod.BUCKET_1,
            phi_flags=0,
        )
        self.assertNotEqual(sync_mod.ai_search_item_key(item_a), sync_mod.ai_search_item_key(item_b))
        self.assertLessEqual(len(sync_mod.ai_search_item_key(item_a)), 120)

        meta = sync_mod.build_ai_search_metadata(item_a)
        self.assertLessEqual(len(meta), 5)
        self.assertEqual(meta["privacy_bucket"], sync_mod.BUCKET_1)
        self.assertIs(type(meta["phi_flags"]), int)
        self.assertEqual(meta["phi_flags"], 0)
        self.assertEqual(meta["screening"], "c:B1:0")

        bad_item = sync_mod.CandidateFile(
            source_path=Path("x.md"),
            r2_key="public-rag/inbox/x.md",
            size_bytes=10,
            sha256="3" * 64,
            source_kind="inbox_public",
            privacy_bucket=sync_mod.BUCKET_1,
            phi_flags=1,
        )
        with self.assertRaises(sync_mod.PrivacyAbortError):
            sync_mod.build_ai_search_metadata(bad_item)
        with self.assertRaises(sync_mod.PrivacyAbortError):
            sync_mod.upload_to_r2("cf", "josh-public-rag", bad_item)

        with mock.patch.object(sync_mod.subprocess, "run") as run_mock:
            run_mock.return_value = mock.Mock(returncode=1, stdout="", stderr="boom")
            with self.assertRaises(RuntimeError):
                sync_mod.list_existing_r2_sizes("cf", "josh-public-rag", "public-rag/")
            with self.assertRaises(RuntimeError):
                sync_mod.list_existing_ai_search_statuses("cf", "inst", "default")

            run_mock.return_value = mock.Mock(returncode=0, stdout="{bad json", stderr="")
            with self.assertRaises(RuntimeError):
                sync_mod.list_existing_r2_sizes("cf", "josh-public-rag", "public-rag/")
            with self.assertRaises(RuntimeError):
                sync_mod.list_existing_ai_search_statuses("cf", "inst", "default")

        self.assertEqual(sync_mod.resolve_cf_argv("/usr/local/bin/cf"), ["/usr/local/bin/cf"])

    def test_state_file_checks_remote_r2_existence_bucket_scope_and_separate_ai_search_state(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            inbox = root / "inbox"
            inbox.mkdir()
            doc = inbox / "guide.md"
            doc.write_text("Public clinical guidance v1 without identifiers.", encoding="utf-8")
            state_file = root / "sync_state.json"
            r2_key = "public-rag/inbox/guide.md"

            remote_r2: dict[str, dict[str, int]] = {"bucket-a": {}, "bucket-b": {}}
            remote_ais: dict[str, str] = {}
            r2_uploads: list[tuple[str, str]] = []
            ais_uploads: list[str] = []

            def fake_list_r2(_cf: str, bucket: str, _prefix: str) -> dict[str, int]:
                return dict(remote_r2.get(bucket, {}))

            def fake_upload_r2(_cf: str, bucket: str, item: sync_mod.CandidateFile) -> None:
                r2_uploads.append((bucket, item.r2_key))
                remote_r2.setdefault(bucket, {})[item.r2_key] = item.size_bytes

            def fake_list_ais(_cf: str, _inst: str, _ns: str) -> dict[str, str]:
                return dict(remote_ais)

            def fake_upload_ais(
                _cf: str, _inst: str, _ns: str, item: sync_mod.CandidateFile, _staged: Path
            ) -> dict[str, object]:
                key = sync_mod.ai_search_item_key(item)
                ais_uploads.append(key)
                remote_ais[key] = "completed"
                return {"ok": True}

            base_argv = [
                "--apply",
                "--inbox-dir", str(inbox),
                "--ai-rules-dir", str(AI_RULES_DIR),
                "--state-file", str(state_file),
                "--delay-seconds", "0",
            ]

            with (
                mock.patch.object(sync_mod.shutil, "which", return_value="/usr/local/bin/cf"),
                mock.patch.object(sync_mod, "list_existing_r2_sizes", side_effect=fake_list_r2),
                mock.patch.object(sync_mod, "upload_to_r2", side_effect=fake_upload_r2),
                mock.patch.object(sync_mod, "list_existing_ai_search_statuses", side_effect=fake_list_ais),
                mock.patch.object(sync_mod, "upload_to_ai_search", side_effect=fake_upload_ais),
            ):
                # 1. Initial R2 + AI Search sync uploads to both.
                self.assertEqual(sync_mod.main([*base_argv, "--bucket", "bucket-a", "--sync-ai-search"]), 0)
                self.assertEqual(len(r2_uploads), 1)
                self.assertEqual(len(ais_uploads), 1)

                # 2. Repeat unchanged skips both.
                self.assertEqual(sync_mod.main([*base_argv, "--bucket", "bucket-a", "--sync-ai-search"]), 0)
                self.assertEqual(len(r2_uploads), 1)
                self.assertEqual(len(ais_uploads), 1)

                # 3. Update file, run R2-only first, then run --sync-ai-search:
                #    AI Search must still re-upload instead of skipping on the R2 SHA.
                doc.write_text("Public clinical guidance v2 updated content without identifiers.", encoding="utf-8")
                self.assertEqual(sync_mod.main([*base_argv, "--bucket", "bucket-a"]), 0)
                self.assertEqual(len(r2_uploads), 2)
                self.assertEqual(len(ais_uploads), 1)
                self.assertEqual(sync_mod.main([*base_argv, "--bucket", "bucket-a", "--sync-ai-search"]), 0)
                self.assertEqual(len(r2_uploads), 2)
                self.assertEqual(len(ais_uploads), 2)

                # 4. Remote R2 deletion restores the missing object despite matching local state SHA.
                remote_r2["bucket-a"].pop(r2_key)
                self.assertEqual(sync_mod.main([*base_argv, "--bucket", "bucket-a"]), 0)
                self.assertEqual(len(r2_uploads), 3)
                self.assertIn(r2_key, remote_r2["bucket-a"])

                # 5. Reusing the same state file with a different bucket does not skip the new bucket.
                self.assertEqual(sync_mod.main([*base_argv, "--bucket", "bucket-b"]), 0)
                self.assertEqual(len(r2_uploads), 4)
                self.assertIn(r2_key, remote_r2["bucket-b"])

    def test_long_router_doc_ids_preserve_unique_r2_and_ai_search_keys(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib = root / "library"
            lib.mkdir()
            (lib / "a.md").write_text("Public clinical guidance alpha without identifiers.", encoding="utf-8")
            (lib / "b.md").write_text("Public clinical guidance beta without identifiers.", encoding="utf-8")
            prefix100 = "international_clinical_guideline_long_descriptive_title_" + ("x" * 55)
            router = root / "guidelines_router.json"
            router.write_text(json.dumps({
                "documents": [
                    {
                        "doc_id": f"{prefix100}_aaaa1111",
                        "privacy_bucket": sync_mod.BUCKET_1,
                        "phi_flags": 0,
                        "verbatim_md": "library/a.md",
                        "title": "Guideline A",
                        "doc_type": "international_reference",
                    },
                    {
                        "doc_id": f"{prefix100}_bbbb2222",
                        "privacy_bucket": sync_mod.BUCKET_1,
                        "phi_flags": 0,
                        "verbatim_md": "library/b.md",
                        "title": "Guideline B",
                        "doc_type": "international_reference",
                    },
                ]
            }), encoding="utf-8")
            cands = sync_mod.collect_from_router(
                router_path=router,
                library_root=root,
                prefix="public-rag/",
                limit=None,
                doc_types=None,
                skip_flagged=False,
                flagged_log=[],
                ai_rules_dir=AI_RULES_DIR,
            )
            self.assertEqual(len(cands), 2)
            self.assertNotEqual(cands[0].doc_id, cands[1].doc_id)
            self.assertNotEqual(cands[0].r2_key, cands[1].r2_key)
            self.assertNotEqual(sync_mod.ai_search_item_key(cands[0]), sync_mod.ai_search_item_key(cands[1]))
            self.assertLessEqual(len(cands[0].doc_id), 100)
            self.assertLessEqual(len(cands[1].doc_id), 100)


if __name__ == "__main__":
    unittest.main()
