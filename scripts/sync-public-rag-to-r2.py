#!/usr/bin/env python3
"""Fail-closed sync of BUCKET_1 (public_only) clinical references to R2 + AI Search.

Default mode is --dry-run (never uploads). Passing --apply is required to upload
verified BUCKET_1 documents to R2 (and optionally AI Search via --sync-ai-search).

HARD LINES:
- Only BUCKET_1 (public_only) documents with strict integer phi_flags == 0 and no
  quarantine/withhold/PHI hits from inbox_public, manifest-verified BUCKET_1 outputs,
  or --from-router (guidelines_router.json + library/) may ever be considered.
- Requires canonical BigSimmo/ai-rules patient_filter.py + sensitive-patterns.json
  (fails closed if missing, corrupt, or degraded; never passes source_path).
- Hard-aborts (non-zero exit, zero uploads) on any BUCKET_2, BUCKET_3,
  health.wa.gov.au, WA Health internal SOP markers, UMRN/MRN/URN, PSOLIS, WebPAS,
  Medicare/IHI/NDIS/DVA/TFN numbers, secrets, or patient identifiers (unless
  --skip-flagged is passed with --from-router, which logs rule names + opaque refs
  and skips flagged entries without upload).
- Enforces path-traversal/symlink/junction containment and ZIP/XML expansion limits.
- Never prints raw filenames, document excerpts, PHI, or secrets.
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import importlib.util
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from xml.etree import ElementTree

DEFAULT_INBOX_PUBLIC = Path(
    r"C:\Users\joshs\.gemini\antigravity\scratch\clinical-ocr-pipeline\inbox_public"
)
DEFAULT_PIPELINE_ROOT = Path(
    r"C:\Users\joshs\.gemini\antigravity\scratch\clinical-ocr-pipeline"
)
DEFAULT_ROUTER_JSON = (
    DEFAULT_PIPELINE_ROOT / "output_clinical_library" / "guidelines_router.json"
)
DEFAULT_HEADLESS_CORPUS = DEFAULT_PIPELINE_ROOT / "_headless_run" / "merged_corpus"
DEFAULT_ZOTERO_PUBLIC = Path(r"C:\Users\joshs\Tools\zotero-search\public_exports")
DEFAULT_BUCKET = "josh-public-rag"
DEFAULT_PREFIX = "public-rag/"
DEFAULT_AI_SEARCH_INSTANCE = "josh-public-rag"
DEFAULT_AI_SEARCH_NAMESPACE = "default"

ALLOWED_EXTENSIONS = {".pdf", ".md", ".txt", ".html", ".htm", ".docx", ".pptx", ".csv"}
IGNORED_DROPZONE_FILES = {"README_DROP_FILES_HERE.txt", ".gitkeep", "desktop.ini", "Thumbs.db"}

BUCKET_1 = "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK"
SCREENING_PUBLIC = "c:B1:0"

MIN_TEXT_CHARS = 200
MAX_SOURCE_BYTES = 60 * 1024 * 1024
MAX_OFFICE_FILES = 500
MAX_OFFICE_MEMBER_BYTES = 10 * 1024 * 1024
MAX_OFFICE_UNCOMPRESSED_BYTES = 50 * 1024 * 1024
MAX_OFFICE_COMPRESSION_RATIO = 100

SAFE_BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{1,62}$")
SAFE_PREFIX_RE = re.compile(r"^[A-Za-z0-9._/-]*$")
BLOCKED_TRIAGE_STATUSES = frozenset({"quarantined", "blocked", "hold", "held", "failed"})

QUARANTINED_DOC_IDS: frozenset[str] = frozenset({
    "clozapine_side_effects_prompts_932233f6",
    "icm_creating_clinic_lists_21e7f849",
    "sensitive_care_plan_e-writable_mr006_02_kemh__6c6e5a90",
    "detailed_clozapine_guide_1_ccd1b745",
})

WITHHELD_CHART_CODES_RE = re.compile(
    r"(?<![0-9a-z])(?:fec425ba4140|0e2b1bbaa72f|1a4acec9fc53|d2dfc4b3|843248a0|4be81a79|"
    r"932233f6|21e7f849|6c6e5a90|ccd1b745)(?![0-9a-z])",
    re.IGNORECASE,
)
WITHHELD_CHART_STEMS_RE = re.compile(
    r"(?:depression[_ -]+algorithms?|mdd[_ -]+episode[_ -]+algorithm)",
    re.IGNORECASE,
)

# Defense-in-depth fail-closed privacy / WA Health / PHI rules (rule_name, compiled regex).
# Runs IN ADDITION TO canonical ai-rules patient_filter.py (which covers secrets, TFN, bank,
# card, passport, bare/spaced UMRN+name, etc.). Only rule names are ever logged on match.
HARD_ABORT_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("bucket_2_marker", re.compile(r"\bBUCKET_2(?:_[A-Z0-9_]+)?\b", re.IGNORECASE)),
    ("bucket_3_marker", re.compile(r"\bBUCKET_3(?:_[A-Z0-9_]+)?\b", re.IGNORECASE)),
    ("wa_health_domain", re.compile(r"health\.wa\.gov\.au", re.IGNORECASE)),
    ("wa_health_label", re.compile(r"\bWA\s+Health\b", re.IGNORECASE)),
    (
        "wa_health_service",
        re.compile(
            r"\b(?:East Metropolitan Health Service|South Metropolitan Health Service|"
            r"North Metropolitan Health Service|Child and Adolescent Health Service|"
            r"WA Country Health Service|Royal Perth Hospital|Fiona Stanley Hospital|"
            r"Armadale Kalamunda|King Edward Memorial|Perth Children['’]?s Hospital|"
            r"Sir Charles Gairdner|Graylands Hospital|Bentley Health|Fremantle Hospital|"
            r"Joondalup Health|RPH|FSH|PCH|EMHS|SMHS|NMHS|RPBG|AKG|FSFHG|CAHS|WACHS|CAMHS|KEMH|RKPG|SCGH|WNHS)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "wa_hospital_doc_suffix",
        re.compile(r"_(?:PHC|FSH|RPH|PCH|KEMH|CAMHS|RKPG|AKG|SCGH|WNHS)__", re.IGNORECASE),
    ),
    (
        "internal_sop_marker",
        re.compile(
            r"\b(?:Standard Operating Procedure|Document Control|"
            r"For Internal Use Only|WA Health Internal|Hospital SOP)\b",
            re.IGNORECASE,
        ),
    ),
    ("umrn_identifier", re.compile(r"\b(?:UMRN|MRN|URN|medical\s+record\s+number)\b", re.IGNORECASE)),
    ("psolis_system", re.compile(r"\bPSOLIS\b", re.IGNORECASE)),
    ("webpas_system", re.compile(r"\bWebPAS\b", re.IGNORECASE)),
    (
        "medicare_number",
        re.compile(
            r"\bMedicare\s*(?:No|Number|#)?\.?\s*[:#-]?\s*(?:\d[\s-]?){9,11}\b",
            re.IGNORECASE,
        ),
    ),
    (
        "ihi_number",
        re.compile(r"\b(?:IHI\s*(?:(?:no\.?|number|#)\s*)?(?:[:#-]\s*)?)?800360(?:[\s-]?\d{4}){2}[\s-]?\d{2}\b", re.IGNORECASE),
    ),
    (
        "ndis_id",
        re.compile(r"\bNDIS\s*(?:participant\s*)?(?:(?:no\.?|number|id|#)\s*)?(?:[:#-]\s*)?\d{9}\b", re.IGNORECASE),
    ),
    (
        "dva_id",
        re.compile(r"\bDVA\s*(?:(?:file|card|no\.?|number|id|#)\s*){0,2}(?:[:#-]\s*)?[A-Z]{1,2}\d{5,8}[A-Z]?\b", re.IGNORECASE),
    ),
    (
        "tfn_identifier",
        re.compile(r"\b(?:TFN|tax\s+file\s+number)\s*(?:(?:no\.?|number|#)\s*)?(?:[:#-]\s*)?(?:\d[\s-]?){8,9}\b", re.IGNORECASE),
    ),
    (
        "patient_identifier",
        re.compile(
            r"(?:\bPatient\s+(?:Name|DOB|Details|ID|Record)\s*[:#]|"
            r"\b(?:DOB|D\.O\.B\.?|Date\s+of\s+Birth)\s*(?:[:#-]\s*)?(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d{2}-\d{2})|"
            r"\b(?:GP\s+Referral|Progress\s+Note|Mental\s+State\s+Examination\s+for|"
            r"Confidential\s*[-–]\s*Patient|Discharge\s+Summary\s+for|Dear\s+Dr)\b)",
            re.IGNORECASE,
        ),
    ),
]

_CLOUD_PLACEHOLDER_ATTRS = 0x1000 | 0x400000 | 0x40000
_INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF

_FILTER_CACHE: dict[str, tuple[Any, dict[str, Any]]] = {}


@dataclass(frozen=True)
class CandidateFile:
    source_path: Path
    r2_key: str
    size_bytes: int
    sha256: str
    source_kind: str
    doc_id: str = ""
    title: str = ""
    organisation: str = ""
    jurisdiction: str = ""
    doc_type: str = ""
    privacy_bucket: str = BUCKET_1
    phi_flags: int = 0


class PrivacyAbortError(RuntimeError):
    """Raised whenever any privacy rule or unreadable/non-BUCKET_1 item is found."""


def _safe_ref(value: object) -> str:
    """Opaque content-free digest for logs/errors so filenames containing PHI are never printed."""
    digest = hashlib.sha256(str(value).encode("utf-8", errors="replace")).hexdigest()[:12]
    return f"ref:{digest}"


def _is_strict_zero_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool) and val == 0


def _assert_candidate_decision_2a(item: CandidateFile) -> None:
    if item.privacy_bucket != BUCKET_1 or not _is_strict_zero_int(item.phi_flags):
        raise PrivacyAbortError(
            f"Storage-layer Decision 2A refusal on {_safe_ref(item.r2_key)}"
        )


def _is_link_or_junction(path: Path) -> bool:
    if path.is_symlink():
        return True
    isjunction = getattr(os.path, "isjunction", None)
    if callable(isjunction):
        try:
            return bool(isjunction(path))
        except OSError:
            return True
    return False


def _ensure_contained(
    root: Path,
    raw_path: str | Path,
    *,
    allow_absolute: bool = False,
    label: str = "path",
) -> Path:
    raw_str = str(raw_path)
    if not raw_str or "\x00" in raw_str:
        raise PrivacyAbortError(f"Invalid empty or NUL-containing {label}")
    p = Path(raw_str)
    root_resolved = root.resolve(strict=False)
    if p.is_absolute():
        if not allow_absolute:
            raise PrivacyAbortError(f"Absolute {label} rejected fail-closed ({_safe_ref(raw_str)})")
        candidate = p
    else:
        if ".." in p.parts:
            raise PrivacyAbortError(f"Path traversal rejected fail-closed ({_safe_ref(raw_str)})")
        cur = root
        for part in p.parts:
            if not part or part == ".":
                continue
            cur = cur / part
            if _is_link_or_junction(cur):
                raise PrivacyAbortError(f"Symlink/junction rejected fail-closed ({_safe_ref(raw_str)})")
        candidate = cur
    if _is_link_or_junction(candidate):
        raise PrivacyAbortError(f"Symlink/junction rejected fail-closed ({_safe_ref(raw_str)})")
    resolved = candidate.resolve(strict=False)
    if resolved == root_resolved or not resolved.is_relative_to(root_resolved):
        raise PrivacyAbortError(f"Path escapes root boundary ({_safe_ref(raw_str)})")
    return resolved


def _sanitize_key_part(raw: str, fallback: str = "doc") -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", raw).strip("._-")
    if not cleaned:
        digest = hashlib.sha256(raw.encode("utf-8", errors="replace")).hexdigest()[:12]
        return f"{fallback}_{digest}" if raw else fallback
    if len(cleaned) > 100 or cleaned != raw:
        digest = hashlib.sha256(raw.encode("utf-8", errors="replace")).hexdigest()[:12]
        return f"{cleaned[:87]}_{digest}"
    return cleaned


def _validate_bucket_and_prefix(bucket: str, prefix: str) -> None:
    if not SAFE_BUCKET_RE.match(bucket):
        raise PrivacyAbortError("Invalid R2 bucket name")
    if prefix.startswith("/") or ".." in prefix.split("/") or not SAFE_PREFIX_RE.match(prefix):
        raise PrivacyAbortError("Invalid R2 prefix")


def is_windows_cloud_placeholder(path: Path) -> bool:
    if os.name != "nt":
        return False
    try:
        get_attrs = ctypes.windll.kernel32.GetFileAttributesW
        get_attrs.argtypes = [ctypes.c_wchar_p]
        get_attrs.restype = ctypes.c_uint32
        attrs = int(get_attrs(str(path)))
    except Exception:
        return False
    if attrs == _INVALID_FILE_ATTRIBUTES:
        return False
    return bool(attrs & _CLOUD_PLACEHOLDER_ATTRS)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def load_canonical_patient_filter(ai_rules_dir: Path | None = None) -> tuple[Any, dict[str, Any]]:
    """Load canonical BigSimmo/ai-rules patient_filter.py + sensitive-patterns.json; fail closed."""
    candidates: list[Path] = []
    if ai_rules_dir is not None:
        candidates.append(ai_rules_dir)
    else:
        env_dir = os.environ.get("AI_RULES_DIR", "").strip()
        if env_dir:
            candidates.append(Path(env_dir))
        repo_sibling = Path(__file__).resolve().parents[2] / "ai-rules"
        candidates.append(repo_sibling)
        if os.name == "nt":
            candidates.append(Path(r"C:\Users\joshs\ai-rules"))

    chosen: Path | None = None
    for cand in candidates:
        if (cand / "patient_filter.py").is_file() and (cand / "sensitive-patterns.json").is_file():
            chosen = cand.resolve()
            break
    if chosen is None:
        raise PrivacyAbortError(
            "Canonical patient_filter.py / sensitive-patterns.json unavailable; set AI_RULES_DIR or --ai-rules-dir"
        )

    cache_key = str(chosen)
    if cache_key in _FILTER_CACHE:
        return _FILTER_CACHE[cache_key]

    pf_path = chosen / "patient_filter.py"
    spec_path = chosen / "sensitive-patterns.json"
    try:
        raw_spec = json.loads(spec_path.read_text(encoding="utf-8"))
        if not isinstance(raw_spec, dict) or not isinstance(raw_spec.get("patient_filter"), dict):
            raise ValueError("missing patient_filter key")
        mod_spec = importlib.util.spec_from_file_location("edge_sync_canonical_patient_filter", str(pf_path))
        if mod_spec is None or mod_spec.loader is None:
            raise ImportError("failed to create module spec")
        mod = importlib.util.module_from_spec(mod_spec)
        mod_spec.loader.exec_module(mod)
        if not callable(getattr(mod, "check_patient_data", None)):
            raise AttributeError("missing check_patient_data")
        loaded_spec = (
            mod.load_patient_spec(spec_path)
            if callable(getattr(mod, "load_patient_spec", None))
            else raw_spec["patient_filter"]
        )
    except Exception as exc:
        raise PrivacyAbortError(
            f"Canonical patient_filter.py failed to load ({type(exc).__name__})"
        ) from exc

    _FILTER_CACHE[cache_key] = (mod, loaded_spec)
    return mod, loaded_spec


def load_withhold_ids(withhold_file: Path | None = None) -> set[str]:
    """Load withheld/excluded doc IDs. Fails closed if an explicitly configured file is missing/unreadable."""
    ids: set[str] = set()
    explicit: list[Path] = []
    if withhold_file is not None:
        explicit.append(withhold_file)
    env_withhold = os.environ.get("RAG_PUBLIC_WITHHOLD_FILE", "").strip()
    if env_withhold:
        explicit.append(Path(env_withhold))

    optional: list[Path] = []
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        optional.append(Path(local_app_data) / "library-cloud-sync" / "exclude-doc-ids.txt")

    def _read_ids(p: Path, required: bool) -> None:
        if not p.is_file():
            if required:
                raise PrivacyAbortError(f"Configured withhold file missing ({_safe_ref(p)})")
            return
        try:
            for line in p.read_text(encoding="utf-8").splitlines():
                entry = line.strip()
                if not entry or entry.startswith("#"):
                    continue
                token = entry.split("\t", 1)[0].strip().lower()
                if token:
                    ids.add(token)
        except Exception as exc:
            raise PrivacyAbortError(
                f"Withhold file unreadable ({type(exc).__name__}, {_safe_ref(p)})"
            ) from exc

    for p in explicit:
        _read_ids(p, required=True)
    for p in optional:
        _read_ids(p, required=False)
    return ids


def _is_quarantined_or_withheld(
    *,
    doc_id: str = "",
    subjects: tuple[str, ...] = (),
    withheld_ids: set[str] | None = None,
) -> bool:
    doc_low = doc_id.strip().lower()
    if doc_low:
        if doc_low in QUARANTINED_DOC_IDS:
            return True
        if withheld_ids and doc_low in withheld_ids:
            return True
    for subj in subjects:
        if not subj:
            continue
        low = subj.lower()
        if WITHHELD_CHART_CODES_RE.search(subj.replace("_", " ")):
            return True
        if WITHHELD_CHART_STEMS_RE.search(subj):
            return True
        for q in QUARANTINED_DOC_IDS:
            if q in low:
                return True
        if withheld_ids:
            for wid in withheld_ids:
                if wid == low or (len(wid) >= 8 and wid in low):
                    return True
    return False


def _is_truthy_flag(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    if isinstance(val, (list, tuple, set, dict)):
        return len(val) > 0
    if isinstance(val, str):
        return val.strip().lower() not in {"", "0", "false", "no", "none", "null"}
    return bool(val)


def _check_decision_2a_record(
    rec: dict[str, Any],
    *,
    primary_bucket_key: str,
    doc_id: str,
    extra_subjects: tuple[str, ...],
    withheld_ids: set[str] | None,
) -> str | None:
    """Return None when record passes Decision 2A public admission, else a content-free reason code."""
    primary = str(rec.get(primary_bucket_key) or "").strip()
    if primary != BUCKET_1:
        return "not_bucket_1"
    other_key = "bucket" if primary_bucket_key == "privacy_bucket" else "privacy_bucket"
    if other_key in rec and rec.get(other_key) is not None:
        if str(rec.get(other_key) or "").strip() != BUCKET_1:
            return "conflicting_bucket"
    if "phi_flags" not in rec or not _is_strict_zero_int(rec.get("phi_flags")):
        return "phi_flags_nonzero_or_invalid"
    if _is_truthy_flag(rec.get("has_phi_hits")) or _is_truthy_flag(rec.get("phi_hits")):
        return "phi_hits_present"
    if _is_truthy_flag(rec.get("bad")):
        return "marked_bad"
    if _is_truthy_flag(rec.get("quarantined")) or _is_truthy_flag(rec.get("quarantine_reason")):
        return "quarantined_record"
    if _is_truthy_flag(rec.get("error")):
        return "record_error"
    if "cloud_eligible" in rec and rec.get("cloud_eligible") is not True:
        return "not_cloud_eligible"
    triage = rec.get("triage_status")
    if triage is not None and str(triage).strip().lower() in BLOCKED_TRIAGE_STATUSES:
        return "triage_blocked"
    if _is_quarantined_or_withheld(doc_id=doc_id, subjects=extra_subjects, withheld_ids=withheld_ids):
        return "quarantined_or_withheld"
    return None


def extract_text_for_screening(path: Path) -> str:
    """Extract text for privacy screening; fail closed on unreadable, oversized, or scan docs."""
    try:
        size = path.stat().st_size
    except OSError as exc:
        raise PrivacyAbortError(f"Unreadable file ({_safe_ref(path)})") from exc
    if size > MAX_SOURCE_BYTES:
        raise PrivacyAbortError(f"File exceeds size cap ({_safe_ref(path)})")

    ext = path.suffix.lower()
    if ext in {".md", ".txt", ".html", ".htm", ".csv", ".json"}:
        return path.read_text(encoding="utf-8", errors="replace")

    if ext == ".pdf":
        try:
            import fitz  # PyMuPDF
        except ImportError as exc:
            raise PrivacyAbortError(
                f"Cannot screen PDF without PyMuPDF (fitz) installed ({_safe_ref(path)})"
            ) from exc
        doc = fitz.open(path)
        try:
            if doc.is_encrypted:
                raise PrivacyAbortError(f"Encrypted PDF cannot be verified public ({_safe_ref(path)})")
            pages_text = [page.get_text("text") for page in doc]
        finally:
            doc.close()
        text = "\n".join(pages_text).strip()
        if len(text) < MIN_TEXT_CHARS:
            raise PrivacyAbortError(
                f"PDF has insufficient extractable text (<{MIN_TEXT_CHARS} chars; possible scan) ({_safe_ref(path)})"
            )
        return text

    if ext in {".docx", ".pptx"}:
        parts: list[str] = []
        total_bytes = 0
        try:
            with zipfile.ZipFile(path, "r") as zf:
                infos = zf.infolist()
                if len(infos) > MAX_OFFICE_FILES:
                    raise PrivacyAbortError(f"Office archive exceeds member count cap ({_safe_ref(path)})")
                for info in infos:
                    if not (info.filename.endswith(".xml") and (info.filename.startswith("word/") or info.filename.startswith("ppt/"))):
                        continue
                    if info.file_size > MAX_OFFICE_MEMBER_BYTES:
                        raise PrivacyAbortError(f"Office XML member exceeds size cap ({_safe_ref(path)})")
                    if (
                        info.compress_size > 0
                        and info.file_size > 1024 * 1024
                        and (info.file_size / info.compress_size) > MAX_OFFICE_COMPRESSION_RATIO
                    ):
                        raise PrivacyAbortError(f"Office XML compression ratio rejected ({_safe_ref(path)})")
                    with zf.open(info, "r") as member:
                        raw_xml = member.read(MAX_OFFICE_MEMBER_BYTES + 1)
                    if len(raw_xml) > MAX_OFFICE_MEMBER_BYTES:
                        raise PrivacyAbortError(f"Office XML member exceeded cap while reading ({_safe_ref(path)})")
                    total_bytes += len(raw_xml)
                    if total_bytes > MAX_OFFICE_UNCOMPRESSED_BYTES:
                        raise PrivacyAbortError(f"Office archive exceeded uncompressed cap ({_safe_ref(path)})")
                    upper = raw_xml.upper()
                    if b"<!DOCTYPE" in upper or b"<!ENTITY" in upper:
                        raise PrivacyAbortError(f"Office XML DTD/entity rejected ({_safe_ref(path)})")
                    root = ElementTree.fromstring(raw_xml)
                    parts.append(" ".join(t.strip() for t in root.itertext() if t.strip()))
        except PrivacyAbortError:
            raise
        except Exception as exc:
            raise PrivacyAbortError(
                f"Unreadable Office XML document ({type(exc).__name__}, {_safe_ref(path)})"
            ) from exc
        text = "\n".join(parts).strip()
        if not text:
            raise PrivacyAbortError(f"Empty Office XML document rejected fail-closed ({_safe_ref(path)})")
        return text

    raise PrivacyAbortError(f"Unsupported file extension for public RAG sync ({_safe_ref(path)})")


def screen_text_and_path(
    path: Path,
    extra_metadata: str = "",
    *,
    doc_id: str = "",
    withheld_ids: set[str] | None = None,
    ai_rules_dir: Path | None = None,
) -> None:
    """Hard-abort with PrivacyAbortError if path, metadata, or content matches forbidden markers."""
    ref = _safe_ref(path)
    if _is_link_or_junction(path):
        raise PrivacyAbortError(f"Symlink/junction rejected fail-closed ({ref})")
    if is_windows_cloud_placeholder(path):
        raise PrivacyAbortError(f"Unhydrated cloud placeholder rejected fail-closed ({ref})")

    path_str = str(path)
    if "inbox_offline_local" in path_str.lower():
        raise PrivacyAbortError(f"Forbidden offline/local path ({ref})")

    if _is_quarantined_or_withheld(
        doc_id=doc_id,
        subjects=(path.name, path_str, extra_metadata),
        withheld_ids=withheld_ids,
    ):
        raise PrivacyAbortError(f"Privacy hard-abort ({ref}): matched rules quarantined_or_withheld")

    pf_mod, pf_spec = load_canonical_patient_filter(ai_rules_dir)
    content = extract_text_for_screening(path)
    hits: list[str] = []

    # Combined scan catches split name (metadata/filename) + ID (body) across boundaries.
    combined = "\n".join(s for s in (path.name, extra_metadata, content) if s)
    for subject in (path_str, combined):
        if not subject:
            continue
        # NEVER pass source_path: avoids synthetic fixture exemption bypass.
        pf_res = pf_mod.check_patient_data(
            subject,
            tier="store_send",
            spec=pf_spec,
            source_path=None,
        )
        if not isinstance(pf_res, dict) or pf_res.get("degraded") is True:
            raise PrivacyAbortError(f"Canonical patient_filter degraded ({ref})")
        if pf_res.get("blocked"):
            for reason in pf_res.get("reasons") or ["patient_filter"]:
                tag = f"pf:{reason}"
                if tag not in hits:
                    hits.append(tag)
        for rule_name, pattern in HARD_ABORT_PATTERNS:
            if pattern.search(subject) and rule_name not in hits:
                hits.append(rule_name)

    if hits:
        raise PrivacyAbortError(
            f"Privacy hard-abort ({ref}): matched rules {', '.join(hits)}"
        )


def _walk_directory_safe(base_dir: Path) -> list[Path]:
    """Walk base_dir without following symlinks; abort if any symlink/junction exists inside."""
    files: list[Path] = []
    if _is_link_or_junction(base_dir):
        raise PrivacyAbortError(f"Root directory is a symlink/junction ({_safe_ref(base_dir)})")
    for dirpath, dirnames, filenames in os.walk(base_dir, followlinks=False):
        cur_dir = Path(dirpath)
        for d in sorted(dirnames):
            dp = cur_dir / d
            if _is_link_or_junction(dp):
                raise PrivacyAbortError(f"Symlink/junction directory rejected fail-closed ({_safe_ref(dp)})")
        for fname in sorted(filenames):
            fp = cur_dir / fname
            if _is_link_or_junction(fp):
                raise PrivacyAbortError(f"Symlink/junction file rejected fail-closed ({_safe_ref(fp)})")
            _ensure_contained(base_dir, fp, allow_absolute=True, label="walk entry")
            files.append(fp)
    return sorted(files)


def collect_from_inbox(
    inbox_dir: Path,
    prefix: str,
    *,
    withheld_ids: set[str] | None = None,
    ai_rules_dir: Path | None = None,
) -> list[CandidateFile]:
    if not inbox_dir.exists():
        return []
    candidates: list[CandidateFile] = []
    for p in _walk_directory_safe(inbox_dir):
        if not p.is_file():
            continue
        if p.parent == inbox_dir and p.name in IGNORED_DROPZONE_FILES:
            continue
        if p.suffix.lower() not in ALLOWED_EXTENSIONS:
            raise PrivacyAbortError(f"Disallowed file type in public inbox ({_safe_ref(p)})")
        screen_text_and_path(p, withheld_ids=withheld_ids, ai_rules_dir=ai_rules_dir)
        rel = p.relative_to(inbox_dir).as_posix()
        key = f"{prefix.rstrip('/')}/inbox/{rel}"
        candidates.append(
            CandidateFile(
                source_path=p,
                r2_key=key,
                size_bytes=p.stat().st_size,
                sha256=sha256_file(p),
                source_kind="inbox_public",
                privacy_bucket=BUCKET_1,
                phi_flags=0,
            )
        )
    return candidates


def resolve_library_root(router_path: Path, explicit_root: Path | None) -> Path:
    if explicit_root is not None:
        return explicit_root
    local_lib = router_path.parent / "library"
    if local_lib.is_dir() and any(local_lib.iterdir()):
        return router_path.parent
    if (DEFAULT_HEADLESS_CORPUS / "library").is_dir():
        return DEFAULT_HEADLESS_CORPUS
    return router_path.parent


def collect_from_router(
    router_path: Path,
    library_root: Path,
    prefix: str,
    limit: int | None,
    doc_types: set[str] | None,
    skip_flagged: bool,
    flagged_log: list[dict[str, str]],
    *,
    withheld_ids: set[str] | None = None,
    ai_rules_dir: Path | None = None,
) -> list[CandidateFile]:
    """Collect verified BUCKET_1 (phi_flags == 0) verbatim markdown docs from guidelines_router.json."""
    data = json.loads(router_path.read_text(encoding="utf-8"))
    documents = data.get("documents")
    if not isinstance(documents, list):
        raise ValueError("Invalid guidelines_router.json format")

    candidates: list[CandidateFile] = []
    for doc in documents:
        if not isinstance(doc, dict):
            continue
        raw_bucket = str(doc.get("privacy_bucket") or "").strip()
        if raw_bucket != BUCKET_1:
            continue

        doc_type = str(doc.get("doc_type") or "").strip()
        if doc_types and doc_type not in doc_types:
            continue

        doc_id = str(doc.get("doc_id") or "").strip()
        if not doc_id:
            continue
        rel = str(doc.get("verbatim_md") or "").strip()
        if not rel:
            continue

        title = str(doc.get("title") or "").strip()
        org = str(doc.get("organisation") or "").strip()
        jurisdiction = str(doc.get("jurisdiction") or "").strip()
        ref = _safe_ref(doc_id)

        admission_err = _check_decision_2a_record(
            doc,
            primary_bucket_key="privacy_bucket",
            doc_id=doc_id,
            extra_subjects=(title, org, jurisdiction, rel),
            withheld_ids=withheld_ids,
        )
        if admission_err is not None:
            if skip_flagged:
                flagged_log.append({"doc_ref": ref, "reason": admission_err})
                continue
            raise PrivacyAbortError(f"Decision 2A admission refused ({ref}): {admission_err}")

        try:
            target = _ensure_contained(library_root, rel, allow_absolute=False, label="router verbatim_md")
        except PrivacyAbortError as exc:
            if skip_flagged:
                flagged_log.append({"doc_ref": ref, "reason": "path_containment_failed"})
                continue
            raise exc

        if not target.is_file():
            if skip_flagged:
                flagged_log.append({"doc_ref": ref, "reason": "missing_verbatim_md"})
                continue
            raise PrivacyAbortError(f"Missing router BUCKET_1 markdown file ({ref})")

        meta = f"{doc_id} {title} {org} {jurisdiction} {doc_type}"
        try:
            screen_text_and_path(
                target,
                extra_metadata=meta,
                doc_id=doc_id,
                withheld_ids=withheld_ids,
                ai_rules_dir=ai_rules_dir,
            )
        except PrivacyAbortError as exc:
            if skip_flagged:
                flagged_log.append({"doc_ref": ref, "reason": str(exc)})
                continue
            raise

        safe_doc_id = _sanitize_key_part(doc_id)
        candidates.append(
            CandidateFile(
                source_path=target,
                r2_key=f"{prefix.rstrip('/')}/router/{safe_doc_id}.md",
                size_bytes=target.stat().st_size,
                sha256=sha256_file(target),
                source_kind="router_bucket_1",
                doc_id=safe_doc_id,
                title=title or safe_doc_id,
                organisation=org,
                jurisdiction=jurisdiction,
                doc_type=doc_type,
                privacy_bucket=BUCKET_1,
                phi_flags=0,
            )
        )
        if limit is not None and len(candidates) >= limit:
            break

    return candidates


def collect_from_manifest(
    manifest_path: Path,
    pipeline_root: Path,
    prefix: str,
    *,
    withheld_ids: set[str] | None = None,
    ai_rules_dir: Path | None = None,
) -> list[CandidateFile]:
    """Collect ONLY explicitly verified BUCKET_1 (phi_flags == 0) outputs from a pipeline manifest JSON."""
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    candidates: list[CandidateFile] = []

    if isinstance(data, dict) and isinstance(data.get("documents"), list):
        lib_root = resolve_library_root(manifest_path, None)
        flagged: list[dict[str, str]] = []
        return collect_from_router(
            router_path=manifest_path,
            library_root=lib_root,
            prefix=prefix,
            limit=None,
            doc_types=None,
            skip_flagged=False,
            flagged_log=flagged,
            withheld_ids=withheld_ids,
            ai_rules_dir=ai_rules_dir,
        )

    if isinstance(data, dict) and isinstance(data.get("records"), list):
        for rec in data["records"]:
            if not isinstance(rec, dict):
                continue
            bucket = str(rec.get("bucket") or "").strip()
            if bucket != BUCKET_1:
                continue
            doc_id = str(rec.get("doc_id") or "").strip()
            filename = str(rec.get("filename") or "").strip()
            ref = _safe_ref(doc_id or filename or rec.get("path") or "unknown")
            admission_err = _check_decision_2a_record(
                rec,
                primary_bucket_key="bucket",
                doc_id=doc_id,
                extra_subjects=(filename, str(rec.get("title") or "")),
                withheld_ids=withheld_ids,
            )
            if admission_err is not None:
                raise PrivacyAbortError(f"Contradictory BUCKET_1 record in manifest ({ref}): {admission_err}")
            if rec.get("cloud_placeholder") is True or rec.get("inspection_mode") != "full_content":
                raise PrivacyAbortError(f"Uninspected BUCKET_1 record in manifest ({ref})")
            raw_path = str(rec.get("path") or "").strip()
            resolved = _ensure_contained(
                pipeline_root,
                raw_path,
                allow_absolute=True,
                label="manifest path",
            )
            if not resolved.is_file():
                raise PrivacyAbortError(f"Manifest BUCKET_1 file missing on disk ({ref})")
            screen_text_and_path(
                resolved,
                extra_metadata=f"{doc_id} {filename}".strip(),
                doc_id=doc_id,
                withheld_ids=withheld_ids,
                ai_rules_dir=ai_rules_dir,
            )
            safe_name = _sanitize_key_part(resolved.stem) + resolved.suffix.lower()
            candidates.append(
                CandidateFile(
                    source_path=resolved,
                    r2_key=f"{prefix.rstrip('/')}/preflight/{safe_name}",
                    size_bytes=resolved.stat().st_size,
                    sha256=sha256_file(resolved),
                    source_kind="manifest_bucket_1",
                    doc_id=_sanitize_key_part(doc_id) if doc_id else "",
                    privacy_bucket=BUCKET_1,
                    phi_flags=0,
                )
            )
        return candidates

    raise ValueError("Unrecognized manifest JSON structure")


def collect_zotero_public(
    zotero_dir: Path,
    prefix: str,
    *,
    withheld_ids: set[str] | None = None,
    ai_rules_dir: Path | None = None,
) -> list[CandidateFile]:
    if not zotero_dir.exists():
        return []
    candidates: list[CandidateFile] = []
    for p in _walk_directory_safe(zotero_dir):
        if not p.is_file() or p.name in IGNORED_DROPZONE_FILES:
            continue
        if p.suffix.lower() not in ALLOWED_EXTENSIONS:
            raise PrivacyAbortError(f"Disallowed file type in Zotero public export ({_safe_ref(p)})")
        screen_text_and_path(p, withheld_ids=withheld_ids, ai_rules_dir=ai_rules_dir)
        rel = p.relative_to(zotero_dir).as_posix()
        candidates.append(
            CandidateFile(
                source_path=p,
                r2_key=f"{prefix.rstrip('/')}/zotero-public/{rel}",
                size_bytes=p.stat().st_size,
                sha256=sha256_file(p),
                source_kind="zotero_public",
                privacy_bucket=BUCKET_1,
                phi_flags=0,
            )
        )
    return candidates


def resolve_cf_argv(cf_bin: str) -> list[str]:
    """Run npm's cf.cmd shim through node directly so cmd.exe cannot split metadata characters."""
    if cf_bin.lower().endswith((".cmd", ".bat")):
        js = Path(cf_bin).parent / "node_modules" / "cf" / "bin" / "cf"
        node = shutil.which("node")
        if js.is_file() and node:
            return [node, str(js)]
    return [cf_bin]


def upload_to_r2(cf_bin: str, bucket: str, item: CandidateFile) -> None:
    _assert_candidate_decision_2a(item)
    mime, _ = mimetypes.guess_type(item.source_path.name)
    content_type = mime or (
        "text/markdown; charset=utf-8" if item.source_path.suffix == ".md" else "application/octet-stream"
    )
    cmd = [
        *resolve_cf_argv(cf_bin),
        "r2",
        "buckets",
        "objects",
        "upload",
        item.r2_key,
        "--bucket-name",
        bucket,
        "--file",
        str(item.source_path),
        "--content-type",
        content_type,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(
            f"cf R2 upload failed for {_safe_ref(item.r2_key)} (exit={res.returncode})"
        )


def ai_search_item_key(item: CandidateFile) -> str:
    ident = item.doc_id or item.r2_key or item.source_path.stem
    digest = hashlib.sha256(f"{item.source_kind}:{item.r2_key}".encode("utf-8")).hexdigest()[:12]
    stem = _sanitize_key_part(ident, fallback="doc")
    ext = item.source_path.suffix.lower()
    max_stem = max(1, 120 - len(ext) - 1 - len(digest))
    return f"{stem[:max_stem]}_{digest}{ext}"


def list_existing_r2_sizes(cf_bin: str, bucket: str, prefix: str) -> dict[str, int]:
    """Return {r2_key: size_bytes} for existing objects under prefix; fail closed on CLI/JSON error."""
    sizes: dict[str, int] = {}
    start_after: str | None = None
    argv0 = resolve_cf_argv(cf_bin)
    for _ in range(50):
        cmd = [
            *argv0,
            "r2",
            "buckets",
            "objects",
            "list",
            "--bucket-name",
            bucket,
            "--prefix",
            prefix,
            "--per-page",
            "100",
        ]
        if start_after:
            cmd.extend(["--start-after", start_after])
        res = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if res.returncode != 0:
            raise RuntimeError(f"cf R2 list failed (exit={res.returncode})")
        try:
            rows = json.loads(res.stdout or "[]")
        except json.JSONDecodeError as exc:
            raise RuntimeError("cf R2 list returned invalid JSON") from exc
        if not isinstance(rows, list):
            raise RuntimeError("cf R2 list returned non-list payload")
        if not rows:
            break
        for row in rows:
            if isinstance(row, dict) and isinstance(row.get("key"), str):
                sizes[row["key"]] = int(row.get("size") or -1)
        if len(rows) < 100:
            break
        last_key = rows[-1].get("key")
        if not isinstance(last_key, str) or last_key == start_after:
            break
        start_after = last_key
    return sizes


def list_existing_ai_search_statuses(
    cf_bin: str, instance_id: str, namespace: str
) -> dict[str, str]:
    """Return {item_key: status} for existing AI Search items; fail closed on CLI/JSON error."""
    statuses: dict[str, str] = {}
    argv0 = resolve_cf_argv(cf_bin)
    for page in range(1, 50):
        cmd = [
            *argv0,
            "ai-search",
            "items",
            "list",
            "--id",
            instance_id,
            "--name",
            namespace,
            "--per-page",
            "50",
            "--page",
            str(page),
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if res.returncode != 0:
            raise RuntimeError(f"cf ai-search items list failed (exit={res.returncode})")
        try:
            rows = json.loads(res.stdout or "[]")
        except json.JSONDecodeError as exc:
            raise RuntimeError("cf ai-search items list returned invalid JSON") from exc
        if not isinstance(rows, list):
            raise RuntimeError("cf ai-search items list returned non-list payload")
        if not rows:
            break
        for row in rows:
            if isinstance(row, dict) and isinstance(row.get("key"), str):
                statuses[row["key"]] = str(row.get("status") or "")
        if len(rows) < 50:
            break
    return statuses


def build_ai_search_metadata(item: CandidateFile) -> dict[str, object]:
    """Build <=5 custom metadata fields (Cloudflare AI Search cap) with strict Decision 2A markers."""
    _assert_candidate_decision_2a(item)
    doc_id = item.doc_id or f"doc_{item.sha256[:12]}"
    return {
        "doc_id": doc_id,
        "title": (item.title or doc_id)[:120],
        "privacy_bucket": BUCKET_1,
        "phi_flags": 0,
        "screening": SCREENING_PUBLIC,
    }


def upload_to_ai_search(
    cf_bin: str,
    instance_id: str,
    namespace: str,
    item: CandidateFile,
    staged_dir: Path,
) -> dict[str, object]:
    """Upload markdown document to managed AI Search with unique hash-suffixed key and metadata."""
    _assert_candidate_decision_2a(item)
    safe_name = ai_search_item_key(item)
    staged_path = staged_dir / safe_name
    staged_path.write_bytes(item.source_path.read_bytes())
    metadata = build_ai_search_metadata(item)
    cmd = [
        *resolve_cf_argv(cf_bin),
        "ai-search",
        "items",
        "upload",
        instance_id,
        "--name",
        namespace,
        "--file",
        str(staged_path),
        "--metadata",
        json.dumps(metadata, separators=(",", ":")),
    ]
    last_exit = -1
    try:
        for attempt in range(3):
            res = subprocess.run(cmd, capture_output=True, text=True, check=False)
            if res.returncode == 0:
                try:
                    return json.loads(res.stdout)
                except json.JSONDecodeError:
                    return {"raw": "ok"}
            last_exit = res.returncode
            if attempt < 2:
                time.sleep(4.0 * (attempt + 1))
    finally:
        staged_path.unlink(missing_ok=True)
    raise RuntimeError(f"cf ai-search items upload failed for {_safe_ref(safe_name)} (exit={last_exit})")


def _r2_state_key(bucket: str, r2_key: str) -> str:
    return f"r2:{bucket}:{r2_key}"


def _ais_state_key(instance_id: str, namespace: str, ais_key: str) -> str:
    return f"ais:{instance_id}:{namespace}:{ais_key}"


def _load_sha_state(state_file: Path | None) -> dict[str, str]:
    if state_file is None or not state_file.is_file():
        return {}
    raw = json.loads(state_file.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise RuntimeError("Invalid state file format")
    return {str(k): str(v) for k, v in raw.items() if isinstance(k, str) and isinstance(v, str)}


def _save_sha_state(state_file: Path | None, state: dict[str, str]) -> None:
    if state_file is None:
        return
    state_file.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".sync_state_", suffix=".tmp", dir=str(state_file.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=2, sort_keys=True)
        os.replace(tmp_name, state_file)
    except Exception:
        Path(tmp_name).unlink(missing_ok=True)
        raise


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Sync ONLY verified BUCKET_1 (phi_flags == 0) documents to R2 josh-public-rag."
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate privacy and report eligible files without uploading (default).",
    )
    mode.add_argument(
        "--apply",
        action="store_true",
        help="Upload verified BUCKET_1 files to R2 (and AI Search if enabled) via `cf` CLI.",
    )
    parser.add_argument("--inbox-dir", type=Path, default=DEFAULT_INBOX_PUBLIC)
    parser.add_argument("--manifest", type=Path, default=None)
    parser.add_argument("--pipeline-root", type=Path, default=DEFAULT_PIPELINE_ROOT)
    parser.add_argument(
        "--from-router",
        action="store_true",
        help="Read verified BUCKET_1 markdown docs from guidelines_router.json + library/.",
    )
    parser.add_argument("--router-json", type=Path, default=DEFAULT_ROUTER_JSON)
    parser.add_argument("--library-root", type=Path, default=None)
    parser.add_argument(
        "--ai-rules-dir",
        type=Path,
        default=None,
        help="Path to canonical BigSimmo/ai-rules checkout containing patient_filter.py.",
    )
    parser.add_argument(
        "--withhold-file",
        type=Path,
        default=None,
        help="Optional explicit withheld doc_id list (also reads RAG_PUBLIC_WITHHOLD_FILE).",
    )
    parser.add_argument(
        "--state-file",
        type=Path,
        default=None,
        help="Optional JSON file mapping r2_key -> sha256 to skip unchanged uploads safely.",
    )
    parser.add_argument(
        "--doc-type",
        action="append",
        default=None,
        help="Optional doc_type filter for --from-router (e.g. international_reference).",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Cap number of router docs synced (defaults to 30 when --from-router is set).",
    )
    parser.add_argument(
        "--skip-flagged",
        action="store_true",
        help="With --from-router, log rule names and skip flagged BUCKET_1 entries cleanly.",
    )
    parser.add_argument(
        "--sync-ai-search",
        action="store_true",
        help="On --apply, also upload each verified file to Cloudflare AI Search.",
    )
    parser.add_argument("--ai-search-instance", default=DEFAULT_AI_SEARCH_INSTANCE)
    parser.add_argument("--ai-search-namespace", default=DEFAULT_AI_SEARCH_NAMESPACE)
    parser.add_argument(
        "--delay-seconds",
        type=float,
        default=1.5,
        help="Delay between AI Search uploads to avoid Vectorize rate limits (default: 1.5s).",
    )
    parser.add_argument(
        "--include-zotero-public",
        action="store_true",
        default=False,
        help="Also screen and include public Zotero exports (off by default).",
    )
    parser.add_argument("--zotero-public-dir", type=Path, default=DEFAULT_ZOTERO_PUBLIC)
    parser.add_argument("--bucket", default=DEFAULT_BUCKET)
    parser.add_argument("--prefix", default=DEFAULT_PREFIX)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    apply_mode = bool(args.apply)
    flagged_log: list[dict[str, str]] = []

    try:
        _validate_bucket_and_prefix(args.bucket, args.prefix)
        # Fail closed upfront if canonical patient_filter.py or explicit withhold file is unavailable.
        load_canonical_patient_filter(args.ai_rules_dir)
        withheld_ids = load_withhold_ids(args.withhold_file)

        candidates: list[CandidateFile] = []
        candidates.extend(
            collect_from_inbox(
                args.inbox_dir,
                args.prefix,
                withheld_ids=withheld_ids,
                ai_rules_dir=args.ai_rules_dir,
            )
        )
        if args.manifest is not None:
            candidates.extend(
                collect_from_manifest(
                    args.manifest,
                    args.pipeline_root,
                    args.prefix,
                    withheld_ids=withheld_ids,
                    ai_rules_dir=args.ai_rules_dir,
                )
            )
        if args.from_router:
            lib_root = resolve_library_root(args.router_json, args.library_root)
            limit = args.limit if args.limit is not None else 30
            doc_types = set(args.doc_type) if args.doc_type else {"international_reference"}
            candidates.extend(
                collect_from_router(
                    router_path=args.router_json,
                    library_root=lib_root,
                    prefix=args.prefix,
                    limit=limit,
                    doc_types=doc_types,
                    skip_flagged=bool(args.skip_flagged),
                    flagged_log=flagged_log,
                    withheld_ids=withheld_ids,
                    ai_rules_dir=args.ai_rules_dir,
                )
            )
        if args.include_zotero_public:
            candidates.extend(
                collect_zotero_public(
                    args.zotero_public_dir,
                    args.prefix,
                    withheld_ids=withheld_ids,
                    ai_rules_dir=args.ai_rules_dir,
                )
            )
    except PrivacyAbortError as exc:
        print(f"PRIVACY_ABORT: {exc}", file=sys.stderr)
        return 2

    total_bytes = sum(c.size_bytes for c in candidates)
    summary: dict[str, object] = {
        "mode": "apply" if apply_mode else "dry-run",
        "bucket": args.bucket,
        "prefix": args.prefix,
        "from_router": bool(args.from_router),
        "include_zotero_public": bool(args.include_zotero_public),
        "eligible_count": len(candidates),
        "eligible_bytes": total_bytes,
        "skipped_flagged_count": len(flagged_log),
        "skipped_flagged": flagged_log[:25],
        "uploaded_count": 0,
        "ai_search_uploaded_count": 0,
        "files": [
            {
                "r2_key": c.r2_key,
                "size_bytes": c.size_bytes,
                "sha256": c.sha256,
                "source_kind": c.source_kind,
                "doc_id": c.doc_id,
                "privacy_bucket": c.privacy_bucket,
                "phi_flags": c.phi_flags,
            }
            for c in candidates
        ],
    }

    if not apply_mode:
        print(json.dumps(summary, indent=2))
        return 0

    cf_bin = shutil.which("cf") or shutil.which("cf.cmd")
    if not cf_bin:
        print("ERROR: `cf` CLI not found on PATH.", file=sys.stderr)
        return 3

    saved_shas = _load_sha_state(args.state_file)
    existing_r2 = list_existing_r2_sizes(cf_bin, args.bucket, args.prefix)
    existing_ais = (
        list_existing_ai_search_statuses(
            cf_bin, args.ai_search_instance, args.ai_search_namespace
        )
        if args.sync_ai_search
        else {}
    )

    r2_uploaded = 0
    r2_skipped = 0
    ai_uploaded = 0
    ai_skipped = 0
    with tempfile.TemporaryDirectory(prefix="pubrag_ais_") as tmpdir:
        staged_dir = Path(tmpdir)
        for item in candidates:
            _assert_candidate_decision_2a(item)
            r2_state_key = _r2_state_key(args.bucket, item.r2_key)
            r2_remote_matches = (
                item.r2_key in existing_r2 and existing_r2[item.r2_key] == item.size_bytes
            )
            r2_unchanged = r2_remote_matches and saved_shas.get(r2_state_key) == item.sha256
            if r2_unchanged:
                r2_skipped += 1
            else:
                upload_to_r2(cf_bin, args.bucket, item)
                saved_shas[r2_state_key] = item.sha256
                _save_sha_state(args.state_file, saved_shas)
                existing_r2[item.r2_key] = item.size_bytes
                r2_uploaded += 1
            if args.sync_ai_search:
                ais_key = ai_search_item_key(item)
                ais_state_key = _ais_state_key(
                    args.ai_search_instance, args.ai_search_namespace, ais_key
                )
                ais_unchanged = (
                    existing_ais.get(ais_key) == "completed"
                    and saved_shas.get(ais_state_key) == item.sha256
                )
                if ais_unchanged:
                    ai_skipped += 1
                else:
                    upload_to_ai_search(
                        cf_bin,
                        args.ai_search_instance,
                        args.ai_search_namespace,
                        item,
                        staged_dir,
                    )
                    saved_shas[ais_state_key] = item.sha256
                    _save_sha_state(args.state_file, saved_shas)
                    ai_uploaded += 1
                    if args.delay_seconds > 0:
                        time.sleep(args.delay_seconds)

    summary["uploaded_count"] = r2_uploaded
    summary["r2_skipped_existing"] = r2_skipped
    summary["ai_search_uploaded_count"] = ai_uploaded
    summary["ai_search_skipped_existing"] = ai_skipped
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
