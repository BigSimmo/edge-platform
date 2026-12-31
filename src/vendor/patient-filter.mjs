// Shared zero-dependency two-tier patient data filter (Phase A4, S1a-calibrated).
// Canonical spec: ./sensitive-patterns.json (v2.0.0). Fails closed to embedded v2 spec
// if the JSON file is missing or corrupt.
// Workers supply the same bundled JSON policy explicitly. Node callers keep the adjacent-file loader.
const nodeRuntime = globalThis.process;
const nodeUrl = nodeRuntime?.getBuiltinModule?.('node:url');
const nodeFs = nodeRuntime?.getBuiltinModule?.('node:fs');
export const DEFAULT_SPEC_PATH = nodeUrl?.fileURLToPath(new URL('./sensitive-patterns.json', import.meta.url));

// --- Filter switches (shared/filter-switch spec, 23 Dec 2026) --------------------------------------------------------
// Hot-reload on/off switches read from JOSH_FILTER_SWITCHES_PATH or ~/.config/josh-filters/switches.json.
// They live here, with no import, so every copy of this file (pc-monitor, vendored gateway and hub copies, Workers)
// keeps loading on its own. shared-safety/filter-switches.mjs re-exports them; shared-safety/filter_switches.py is the
// Python twin. A missing, unreadable or malformed file, or no node:fs (Workers), means DEFAULT_SWITCHES.
// Hard lines: mail_wa_health_draft_only and outbound_secret_filter always read true, whatever the file says. A hard line
// only changes in code, with Josh's own words.
const nodeOs = nodeRuntime?.getBuiltinModule?.('node:os');
const nodePath = nodeRuntime?.getBuiltinModule?.('node:path');

export const DEFAULT_SWITCHES = Object.freeze({
  paperclip_privacy_filter: false,
  paperclip_secret_filter: false,
  paperclip_upload_scan: false,
  memory_auto_capture: true,
  memory_patient_filter: true,
  documents_cloud_privacy_gate: true,
  documents_unlabelled_strict: false,
  documents_colab_filter: false,
  mail_wa_health_draft_only: true,
  outbound_secret_filter: true,
});

export const HARDLINE_SWITCHES = Object.freeze(['mail_wa_health_draft_only', 'outbound_secret_filter']);
const HARDLINE_SWITCH_SET = new Set(HARDLINE_SWITCHES);
export const SWITCH_CACHE_MAX_MS = 2000;
const switchCache = new Map();

export function defaultSwitchesPath(env = nodeRuntime?.env ?? {}) {
  const override = String(env?.JOSH_FILTER_SWITCHES_PATH ?? '').trim();
  if (override) return override;
  if (!nodeOs || !nodePath) return null;
  try {
    return nodePath.join(nodeOs.homedir(), '.config', 'josh-filters', 'switches.json');
  } catch {
    return null;
  }
}

export function clearSwitchesCache() {
  switchCache.clear();
}

export function isHardlineSwitch(name) {
  return HARDLINE_SWITCH_SET.has(name);
}

/** Known keys only, booleans only; hard lines are forced true. */
export function normalizeSwitches(raw) {
  const out = { ...DEFAULT_SWITCHES };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of Object.keys(DEFAULT_SWITCHES)) {
      if (typeof raw[key] === 'boolean') out[key] = raw[key];
    }
  }
  for (const key of HARDLINE_SWITCHES) out[key] = true;
  return Object.freeze(out);
}

/** All switches, re-read when the file changes (cached at most SWITCH_CACHE_MAX_MS). Never throws. */
export function readSwitches(options = {}) {
  let target;
  try {
    target = options.path !== undefined ? options.path : defaultSwitchesPath(options.env);
  } catch {
    return DEFAULT_SWITCHES;
  }
  if (!target || !nodeFs) return DEFAULT_SWITCHES;
  const now = Date.now();
  const cached = switchCache.get(target);
  let stat;
  try {
    stat = nodeFs.statSync(target, { bigint: true });
  } catch {
    switchCache.delete(target);
    return DEFAULT_SWITCHES;
  }
  if (
    !options.fresh && cached && cached.mtimeNs === stat.mtimeNs && cached.size === stat.size
    && now - cached.loadedAt < SWITCH_CACHE_MAX_MS
  ) {
    return cached.switches;
  }
  try {
    const switches = normalizeSwitches(JSON.parse(nodeFs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '')));
    switchCache.set(target, { mtimeNs: stat.mtimeNs, size: stat.size, loadedAt: now, switches });
    return switches;
  } catch {
    switchCache.delete(target);
    return DEFAULT_SWITCHES;
  }
}

/** One switch. A hard line is always true. An unknown name gives options.fallback (default true). Never throws. */
export function isFilterEnabled(name, options = {}) {
  if (HARDLINE_SWITCH_SET.has(name)) return true;
  const switches = readSwitches(options);
  if (Object.hasOwn(switches, name)) return Boolean(switches[name]);
  return options.fallback !== undefined ? Boolean(options.fallback) : true;
}

const EMBEDDED_FALLBACK_WA_ROUTING = Object.freeze({
  wa_health_email_regex: '@(?:[\\w-]+\\.)*health\\.wa\\.gov\\.au\\b',
  wa_health_domain_regex: '(?:^|[^\\w.-])(?:[\\w-]+\\.)*health\\.wa\\.gov\\.au\\b',
  wa_health_exchange_dn_regex: '/o=(?:HealthWA|[A-Za-z0-9_-]+)\\b',
  blocked_send_domains: ['agentmail.to'],
  wa_health_prohibited_recipients_regex:
    '(?:^|[\\s<,;\\"\'])([a-z0-9._%+-]*(?:servicedesk|helpdesk|it\\.support|ict|hss|privacy|foi|infogov|governance|postmaster|mailadmin|exchange|cybersecurity|security|records\\.management)[a-z0-9._%+-]*@(?:[\\w-]+\\.)*(?:health\\.wa|wa)\\.gov\\.au)\\b',
});

const EMBEDDED_FALLBACK_SPEC = Object.freeze({
  schema_version: '2.0.0',
  s1a_umrn_slot: {
    s1a_calibrated: true,
    umrn_regex: '\\b(?:UMRN\\s*(?:(?:no\\.?|number|#)\\s*)?(?:[:#-]\\s*)?)?(?:[G-Z]\\d{7}\\b|[A-F]\\d{7}\\b(?!-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\\b)|(?<![0-9A-Za-z]-)(?!S-1-\\d{1,2}-)[A-Z](?:[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2013-]{1,3}(?!\\d[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2013-]\\d{3}[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2013-]\\d{3}\\b)\\d(?:[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2013-]?\\d){6}|\\d{3}[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2013-]\\d{4})\\b(?![ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2013-]?\\d|-[0-9A-Fa-f]{4}))',
    umrn_flags: 'i',
    labelled_umrn_regex: '\\b(?:UMRN|MRN|URN|hospital[\\s_]{0,3}(?:number|num|no|id)\\b(?!\\D{0,8}(?:0\\d\\)?[ -]?)?\\d{4}[ -]\\d{4}\\b))(?:\\\\?["\'])?\\s*(?:(?:no\\.?|number|#)\\s*)?(?:\\.\\s*)?(?:is\\s+)?(?:[:#-]\\s*(?:\\\\?["\'])?)?(?:[A-Z][ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2013-]{0,3})?(?!\\d{4}[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2013-]{1,3}\\d{2}[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2013-]{1,3}\\d{2}\\b)\\d(?:[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2013-]{0,3}\\d){5,7}\\b',
    labelled_umrn_flags: 'i',
    patient_name_regex:
      '(?:\\b(?:[Pp]atient|PATIENT|[Pp]t|PT)\\s+[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){1,2}\\b|\\b(?:[Pp]atient|PATIENT|[Pp]t|PT|[Nn]ame|NAME|[Cc]lient|CLIENT|[Ss]urname|SURNAME|[Gg]iven\\s+[Nn]ame|GIVEN\\s+NAME|[Rr]e|RE)\\s*[:#-]\\s*[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){1,2}\\b|\\b(?!(?:CRP|ECG|EEG|EMG|FBC|CBC|LFT|TSH|ANC|WBC|WCC|RBC|ESR|CK|BNP|INR|BMI|GFR|AST|ALT|GGT|LDH|PSA|CT|MRI|PET|MHA|ECT|TMS|NMS|DVT|PE|MI|AF|OSA|COPD|CKD|AKI|UTI|ICU|ED|GP|IV|IM|PO|SC|PRN|BD|TDS|QID|OD|BP|HR|RR|ULN|GCS|UEC|WA|AU|UK|US|USA|NSW|VIC|QLD|SA|NT|ACT|TAS|SOP|PBS|TGA|RANZCP|NMHS|EMHS|SMHS|WACHS|CAHS|RPH|FSH|SCGH|KEMH|PCH|AKG)\\s*,\\s*(?:Echo|Echocardiogram|Troponin|Baseline|Weekly|Monthly|Daily|Repeat|Monitor|Monitoring|Check|Review|Start|Stop|Table|Figure|Appendix|Section|Form|Clozapine|Lithium|Olanzapine|Risperidone|Quetiapine|Haloperidol|Sodium|Potassium|Glucose|Creatinine|Magnesium|Prolactin|Neutrophils|Platelets|Lipids|Thyroid|Renal|Liver|Blood|Pulse|Temp|Temperature|Weight|Height|Oral|Chest|Urine|Serum|Fasting|Metabolic|Physical|Vital)\\b)[A-Z]{2,20},\\s*[A-Z][a-z\'’-]{1,20}\\b)',
    patient_name_flags: '',
    proximity_chars: 240,
    require_both_in_read_tier: true,
  },
  read_tier: {
    mode: 'umrn_and_name_only',
    blanket_wa_health_block: false,
    uses_s1a_slot: true,
  },
  store_send_tier: {
    inherits_read_tier: true,
    blanket_wa_health_block: false,
    patterns: [
      {
        id: 'labelled_umrn_mrn',
        regex: '\\b(?:UMRN|MRN|URN)\\s*(?:(?:no\\.?|number|#)\\s*)?(?:[:#-]\\s*)?(?:[A-Z][\\s-]?)?(?:\\d[\\s-]?){4,9}\\d\\b',
        flags: 'i',
      },
      {
        id: 'medicare_number',
        regex:
          '\\b(?:medicare(?:\\s*(?:no\\.?|num|number|#|id|card))?\\s*(?:[:#-]\\s*)?)?[2-6]\\d{3}[\\s-]?\\d{5}[\\s-]?\\d(?:[\\s/-]?\\d)?\\b',
        flags: 'i',
        require_keyword_context: '\\bmedicare\\b',
      },
      {
        id: 'ihi_number',
        regex: '\\b(?:IHI\\s*(?:(?:no\\.?|number|#)\\s*)?(?:[:#-]\\s*)?)?800360(?:[\\s-]?\\d{4}){2}[\\s-]?\\d{2}\\b',
        flags: 'i',
      },
      {
        id: 'ndis_id',
        regex: '\\bNDIS\\s*(?:participant\\s*)?(?:(?:no\\.?|number|id|#)\\s*)?(?:[:#-]\\s*)?\\d{9}\\b',
        flags: 'i',
      },
      {
        id: 'dva_id',
        regex: '\\bDVA\\s*(?:(?:file|card)\\s*)?(?:(?:no\\.?|number|id|#)\\s*)?(?:[:#-]\\s*)?[A-Z]{1,2}\\d{5,8}[A-Z]?\\b',
        flags: 'i',
      },
      {
        id: 'mha_patient_id',
        regex:
          '\\b(?:MHA\\s*(?:order\\s+ref|order\\s+no\\.?|order\\s+number|id|no\\.?|number|order|ref)\\s*(?:[:#-]\\s*)?[A-Z0-9-]{4,14}|Form\\s+(?:1[A-D]|2|3[A-D]|4[A-B]|5[A-B]|6[A-D]|7[A-D]|8[A-B]|9|10[A-B]|11[A-B])\\b[^\\n]{0,80}\\b(?:UMRN|DOB|patient\\s*name|surname)\\b)',
        flags: 'i',
      },
    ],
    cooccurrence_rules: [
      {
        id: 'name_plus_dob',
        a_regex:
          '(?:\\b(?:[Pp]atient\\s+[Nn]ame|PATIENT\\s+NAME|[Pp]t\\s+[Nn]ame|PT\\s+NAME|[Cc]lient\\s+[Nn]ame|CLIENT\\s+NAME|[Ss]urname|SURNAME|[Gg]iven\\s+[Nn]ame|GIVEN\\s+NAME)\\s*[:#-]\\s*[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){0,2}\\b|\\b(?:[Pp]atient|PATIENT|[Pp]t|PT|[Nn]ame|NAME|[Cc]lient|CLIENT|[Rr]e|RE)\\s*[:#-]\\s*[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){1,2}\\b|\\b(?!(?:CRP|ECG|EEG|EMG|FBC|CBC|LFT|TSH|ANC|WBC|WCC|RBC|ESR|CK|BNP|INR|BMI|GFR|AST|ALT|GGT|LDH|PSA|CT|MRI|PET|MHA|ECT|TMS|NMS|DVT|PE|MI|AF|OSA|COPD|CKD|AKI|UTI|ICU|ED|GP|IV|IM|PO|SC|PRN|BD|TDS|QID|OD|BP|HR|RR|ULN|GCS|UEC|WA|AU|UK|US|USA|NSW|VIC|QLD|SA|NT|ACT|TAS|SOP|PBS|TGA|RANZCP|NMHS|EMHS|SMHS|WACHS|CAHS|RPH|FSH|SCGH|KEMH|PCH|AKG)\\s*,\\s*(?:Echo|Echocardiogram|Troponin|Baseline|Weekly|Monthly|Daily|Repeat|Monitor|Monitoring|Check|Review|Start|Stop|Table|Figure|Appendix|Section|Form|Clozapine|Lithium|Olanzapine|Risperidone|Quetiapine|Haloperidol|Sodium|Potassium|Glucose|Creatinine|Magnesium|Prolactin|Neutrophils|Platelets|Lipids|Thyroid|Renal|Liver|Blood|Pulse|Temp|Temperature|Weight|Height|Oral|Chest|Urine|Serum|Fasting|Metabolic|Physical|Vital)\\b)[A-Z]{2,20},\\s*[A-Z][a-z\'’-]{1,20}\\b)',
        a_flags: '',
        b_regex:
          '\\b(?:DOB|D\\.O\\.B\\.?|date\\s+of\\s+birth)\\s*(?:[:#-]\\s*)?(?:\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\s+\\d{2,4})\\b',
        b_flags: 'i',
        proximity_chars: 240,
      },
      {
        id: 'name_plus_clinical_detail',
        a_regex:
          '(?:\\b(?:[Pp]atient\\s+[Nn]ame|PATIENT\\s+NAME|[Pp]t\\s+[Nn]ame|PT\\s+NAME|[Cc]lient\\s+[Nn]ame|CLIENT\\s+NAME|[Ss]urname|SURNAME|[Gg]iven\\s+[Nn]ame|GIVEN\\s+NAME)\\s*[:#-]\\s*[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){0,2}\\b|\\b(?:[Pp]atient|PATIENT|[Pp]t|PT|[Nn]ame|NAME|[Cc]lient|CLIENT|[Rr]e|RE)\\s*[:#-]\\s*[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){1,2}\\b|\\b(?!(?:CRP|ECG|EEG|EMG|FBC|CBC|LFT|TSH|ANC|WBC|WCC|RBC|ESR|CK|BNP|INR|BMI|GFR|AST|ALT|GGT|LDH|PSA|CT|MRI|PET|MHA|ECT|TMS|NMS|DVT|PE|MI|AF|OSA|COPD|CKD|AKI|UTI|ICU|ED|GP|IV|IM|PO|SC|PRN|BD|TDS|QID|OD|BP|HR|RR|ULN|GCS|UEC|WA|AU|UK|US|USA|NSW|VIC|QLD|SA|NT|ACT|TAS|SOP|PBS|TGA|RANZCP|NMHS|EMHS|SMHS|WACHS|CAHS|RPH|FSH|SCGH|KEMH|PCH|AKG)\\s*,\\s*(?:Echo|Echocardiogram|Troponin|Baseline|Weekly|Monthly|Daily|Repeat|Monitor|Monitoring|Check|Review|Start|Stop|Table|Figure|Appendix|Section|Form|Clozapine|Lithium|Olanzapine|Risperidone|Quetiapine|Haloperidol|Sodium|Potassium|Glucose|Creatinine|Magnesium|Prolactin|Neutrophils|Platelets|Lipids|Thyroid|Renal|Liver|Blood|Pulse|Temp|Temperature|Weight|Height|Oral|Chest|Urine|Serum|Fasting|Metabolic|Physical|Vital)\\b)[A-Z]{2,20},\\s*[A-Z][a-z\'’-]{1,20}\\b)',
        a_flags: '',
        b_regex:
          '\\b(?:diagnos(?:is|ed)|schizophrenia|bipolar|psychosis|suicid(?:al|e)|involuntary|inpatient|admitted|discharged|prescribed|clozapine|lithium|olanzapine|risperidone|depot|MSE|mental\\s+state\\s+exam|risk\\s+assessment|triage\\s+note|discharge\\s+summary|referral\\s+letter|ward\\b|chart\\b)\\b',
        b_flags: 'i',
        proximity_chars: 240,
      },
      {
        id: 'dob_plus_clinical_detail',
        a_regex:
          '\\b(?:DOB|D\\.O\\.B\\.?|date\\s+of\\s+birth)\\s*(?:[:#-]\\s*)?(?:\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\s+\\d{2,4})\\b',
        a_flags: 'i',
        b_regex:
          '\\b(?:diagnos(?:is|ed)|schizophrenia|bipolar|psychosis|suicid(?:al|e)|involuntary|inpatient|admitted|discharged|prescribed|clozapine|lithium|olanzapine|risperidone|depot|MSE|mental\\s+state\\s+exam|risk\\s+assessment|triage\\s+note|discharge\\s+summary|referral\\s+letter|ward\\b|chart\\b)\\b',
        b_flags: 'i',
        proximity_chars: 240,
      },
      {
        id: 'lowercase_name_plus_umrn',
        a_regex:
          '\\b(?:[Pp]atient(?:\\s*[Nn]ame)?|PATIENT(?:\\s*NAME)?|[Pp]t|PT|name|[Ss]urname|SURNAME|[Gg]iven\\s+[Nn]ame|GIVEN\\s+NAME)\\s*[:#]+\\s*[a-z\u00c0-\u024f][a-z\u00c0-\u024f\'’-]{1,24}\\s+[A-Za-z\u00c0-\u024f][a-z\u00c0-\u024f\'’-]{1,24}(?:\\s+[A-Za-z\u00c0-\u024f][a-z\u00c0-\u024f\'’-]{1,24})?\\b',
        a_flags: '',
        b_regex:
          '\\b(?:UMRN|MRN|URN)?\\s*(?:(?:no\\.?|number|#)\\s*)?(?:[:#-]\\s*)?(?:[G-Z]\\d{7}\\b|[A-F]\\d{7}\\b(?!-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\\b))|\\b(?:UMRN|MRN|URN)\\s*(?:(?:no\\.?|number|#)\\s*)?(?:[:#-]\\s*)?[A-Z]?\\d{6,8}\\b',
        b_flags: 'i',
        proximity_chars: 240,
      },
    ],
  },
});

const EXPLICIT_CLINICAL_KEY_RE =
  /^(?:patient(?:[_. ]?(?:name|dob|id|umrn|mrn))?|surname|given[_. ]?name|(?:client|pt)[_. ]?(?:name|dob|id|umrn|mrn)|umrn|mrn|urn|dob|date_?of_?birth|medicare(?:_?number)?|ihi|ndis|dva|mha(?:_?(?:ref|order|id|no|number))?)$/i;
// Number fields the core filter reads by label ({ tfn: "..." }); medicare and medicare_number are labelled above.
const TFN_KEY_RE = /^(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))$/i;
const MEDICARE_CARD_KEY_RE = /^medicare(?:[ _-]?card(?:[ _-]?(?:number|num|no|id))?|[ _-]?(?:number|num|no|id))$/i;
const PATIENT_SCOPED_NAME_RE = /^(?:full[_. ]?)?name$/i;
const SYNTHETIC_FIXTURE_PATH = String.raw`(?:\.test\.[^/.\s]+$|(?:^|/)(?:tests|fixtures)/[^/].*)`;

function formatClinicalLeaf(keyPath, key, value) {
  // A secret held under a secret-named key ({ password: "..." }) is read as an assignment so the core filter sees it.
  // The raw value follows on its own line so the other checks (tokens, cards, IDs) still see it unescaped.
  if (typeof key === 'string' && SECRET_KEY_RE.test(key)) return `${key}=${JSON.stringify(String(value))}\n${value}`;
  const patientScope = keyPath.slice(0, -1).some(part => /^(?:patients?|client|pt)$/i.test(part));
  if (patientScope && PATIENT_SCOPED_NAME_RE.test(key)) return `patient name: ${value}`;
  if (TFN_KEY_RE.test(key)) return `TFN: ${value.trim()}`;
  if (MEDICARE_CARD_KEY_RE.test(key)) return `medicare: ${value.trim()}`;
  if (!EXPLICIT_CLINICAL_KEY_RE.test(key)) return value;
  const label = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_.]/g, ' ');
  return `${label}: ${value}`;
}

// Only callers scanning a local synthetic file supply sourcePath. An outbound
// payload's own path fields never establish an exemption.
function isSyntheticFixturePath(sourcePath, spec) {
  if (typeof sourcePath !== 'string' || !sourcePath.trim()) return false;
  const normalized = sourcePath.replaceAll('\\', '/');
  if (/[\x00-\x1f]/.test(normalized) || normalized.split('/').some(part => /^\.\.[. ]*$/.test(part))) return false;
  const pattern = Object.hasOwn(spec, 'synthetic_fixture_path_regex') ? spec.synthetic_fixture_path_regex : SYNTHETIC_FIXTURE_PATH;
  if (typeof pattern !== 'string' || !pattern) return false;
  try { return new RegExp(pattern, 'i').test(normalized); } catch { return false; }
}

const CHUNK_SIZE = 65536;
const CHUNK_OVERLAP = 512;

let defaultSpecCache = null;
const compiledCache = new WeakMap();

function cloneFallbackSpec() {
  return { ...structuredClone(EMBEDDED_FALLBACK_SPEC), degraded: true };
}

function isValidPatientSpec(obj) {
  return Boolean(
    obj &&
      typeof obj === 'object' &&
      obj.s1a_umrn_slot &&
      typeof obj.s1a_umrn_slot === 'object' &&
      obj.read_tier &&
      typeof obj.read_tier === 'object' &&
      obj.store_send_tier &&
      typeof obj.store_send_tier === 'object',
  );
}

export function loadPatientSpec(specPath = DEFAULT_SPEC_PATH) {
  if (!nodeFs) throw new Error('The patient filter requires a bundled policy in Workers');
  const isDefault = specPath === DEFAULT_SPEC_PATH;
  if (isDefault && defaultSpecCache) return defaultSpecCache;
  try {
    const raw = nodeFs.readFileSync(specPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    const pf = parsed && typeof parsed === 'object' ? parsed.patient_filter : null;
    if (!isValidPatientSpec(pf)) {
      const fb = cloneFallbackSpec();
      if (isDefault) defaultSpecCache = fb;
      return fb;
    }
    const spec = { ...pf, degraded: false };
    if (isDefault) defaultSpecCache = spec;
    return spec;
  } catch {
    const fb = cloneFallbackSpec();
    if (isDefault) defaultSpecCache = fb;
    return fb;
  }
}

export function loadWaHealthRoutingSpec(specPath = DEFAULT_SPEC_PATH) {
  if (!nodeFs) throw new Error('The mail routing filter requires a bundled policy in Workers');
  try {
    const raw = nodeFs.readFileSync(specPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    const routing = parsed && typeof parsed === 'object' ? parsed.wa_health_routing_and_send : null;
    if (routing && typeof routing === 'object' && typeof routing.wa_health_prohibited_recipients_regex === 'string') {
      return { ...routing, degraded: false };
    }
  } catch {
    // fall through to embedded fail-closed fallback
  }
  return { ...structuredClone(EMBEDDED_FALLBACK_WA_ROUTING), degraded: true };
}

function toGlobalRegex(pattern, flags = '') {
  const cleanFlags = [...new Set((String(flags || '') + 'g').split(''))].join('');
  return new RegExp(pattern, cleanFlags);
}

const KNOWN_ONLY = Symbol('knownSpellingsOnly');
const knownSpecs = new WeakMap();
// The same settings, reading only the spellings known before 23 Dec 2026. redactObjectPatientData and the memory saver use it so that reading
// more spellings never leaves a field visible, or lets a call through, that the filter used to mask or refuse.
// `wholeDoses` still masks a cut dose whole; without it the result is exactly the older one, for judging what is refused.
// The name this had before; other copies of this filter's callers still ask for it.
export const cutDosesSpec = (spec) => knownSpellingsSpec(spec);
export function knownSpellingsSpec(spec = loadPatientSpec(), { wholeDoses = false } = {}) {
  if (!knownSpecs.has(spec)) knownSpecs.set(spec, [true, 'whole doses'].map((kind) => ({ ...spec, [KNOWN_ONLY]: kind })));
  return knownSpecs.get(spec)[wholeDoses ? 1 : 0];
}
function compileSpec(spec) {
  if (compiledCache.has(spec)) return compiledCache.get(spec);
  const slot = spec.s1a_umrn_slot || EMBEDDED_FALLBACK_SPEC.s1a_umrn_slot;
  const store = spec.store_send_tier || EMBEDDED_FALLBACK_SPEC.store_send_tier;
  const compiled = {
    // Read only the spellings known before 23 Dec 2026 (see knownSpellingsSpec).
    knownOnly: Boolean(spec[KNOWN_ONLY]),
    cutDoses: spec[KNOWN_ONLY] === true,
    s1aCalibrated: Boolean(slot.s1a_calibrated),
    proximityChars: Number.isFinite(slot.proximity_chars) ? slot.proximity_chars : 240,
    requireBothInReadTier: slot.require_both_in_read_tier !== false,
    umrnRe: toGlobalRegex(slot.umrn_regex, slot.umrn_flags ?? 'i'),
    labelledUmrnRe: slot.labelled_umrn_regex
      ? toGlobalRegex(slot.labelled_umrn_regex, slot.labelled_umrn_flags ?? 'i')
      : null,
    patientNameRe: toGlobalRegex(slot.patient_name_regex, slot.patient_name_flags ?? ''),
    inheritsReadTier: store.inherits_read_tier !== false,
    patterns: (Array.isArray(store.patterns) ? store.patterns : []).map((p) => ({
      id: String(p.id || 'pattern'),
      re: toGlobalRegex(p.regex, p.flags ?? 'i'),
      keywordRe: p.require_keyword_context ? new RegExp(p.require_keyword_context, 'i') : null,
    })),
    cooccurrenceRules: (Array.isArray(store.cooccurrence_rules) ? store.cooccurrence_rules : []).map((r) => ({
      id: String(r.id || 'cooccurrence'),
      aRe: toGlobalRegex(r.a_regex, r.a_flags ?? ''),
      bRe: toGlobalRegex(r.b_regex, r.b_flags ?? 'i'),
      proximityChars: Number.isFinite(r.proximity_chars) ? r.proximity_chars : 240,
    })),
  };
  compiledCache.set(spec, compiled);
  return compiled;
}

// Append without spreading into arguments: a spread of a very long list overflows the call stack (B3 ReDoS fix).
function pushAll(target, items) {
  for (const item of items) target.push(item);
  return target;
}

function findSpans(regex, text) {
  if (!regex || !text) return [];
  regex.lastIndex = 0;
  const spans = [];
  let m;
  while ((m = regex.exec(text)) !== null) {
    if (m[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

// The spans of `spans` that lie within maxDist of at least one span of `others`. Sorting `others` and keeping a running
// maximum of their ends answers each span in log time, so many names next to many numbers stay fast (B3 ReDoS fix:
// the old pair-by-pair loop was quadratic in the number of spans).
function spansWithPartner(spans, others, maxDist) {
  const sorted = others.slice().sort((x, y) => x[0] - y[0]);
  const maxEnd = [];
  let mx = -Infinity;
  for (const o of sorted) {
    if (o[1] > mx) mx = o[1];
    maxEnd.push(mx);
  }
  const out = [];
  for (const a of spans) {
    // The gap between a and b is at most maxDist exactly when b starts by a[1] + maxDist and ends at or after a[0] - maxDist.
    const limit = a[1] + maxDist;
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid][0] <= limit) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && maxEnd[lo - 1] >= a[0] - maxDist) out.push(a);
  }
  return out;
}

// Every span of A or B that has a partner in the other list within maxDist. Each span is listed once; callers only
// test for any span and merge the spans for redaction, so listing a span once per partner added nothing.
function findProximitySpans(spansA, spansB, maxDist) {
  if (!spansA.length || !spansB.length || !(maxDist >= 0)) return [];
  return [...spansWithPartner(spansA, spansB, maxDist), ...spansWithPartner(spansB, spansA, maxDist)];
}

// --- Core content filter (Josh, 19 Dec 2026 13:51 AWST, "Keep mask and mail rule") ---------------------------
// One content filter, the same on every route that screens content (shell, MCP tools, Paperclip, Colab, notifications,
// Drive, Supermemory, extracted text, Hermes, cloud workers). It flags only:
//   (a) secrets: passwords, private keys, bearer and provider tokens, JWTs, passwords inside URLs;
//   (b) bank account and card numbers;
//   (c) government ID numbers: tax file number (TFN), Medicare number, passport number;
//   (d) a UMRN/MRN number next to a likely patient name (the paperclip_write name rule below; a bare number passes).
// Clinical wording, WA Health mentions and name+DOB heuristics are no longer screened. The 'store_send' tier is this same
// filter unless HARDSTOPS_STRICT=1, which brings back the older store_send patterns (the one-step undo).
// Mirrors _core_* in ./patient_filter.py; tests/regression/core-filter-parity.mjs checks both.
export const CORE_REASONS = Object.freeze({
  secret: 'secret',
  card: 'card_number',
  bank: 'bank_account',
  tfn: 'tax_file_number',
  medicare: 'medicare_number',
  passport: 'passport_number',
});
const CORE_NON_PATIENT_REASONS = new Set(Object.values(CORE_REASONS));
// Josh, 31 Dec 2026 ("Keep them held"): a card, bank, tax file, passport or Medicare number is held on its own again, as it
// was before 30 Dec. It is also listed in `notices`, so a route that masks and passes (maskNotices) can hide it and carry
// on. A Medicare number next to a likely person name carries its own reason as well (medicare_and_name).
export const NOTICE_REASONS = Object.freeze(new Set([
  CORE_REASONS.card, CORE_REASONS.bank, CORE_REASONS.tfn, CORE_REASONS.passport, CORE_REASONS.medicare,
]));

export function coreFilterStrict(env = (typeof process !== 'undefined' ? process.env : {})) {
  return String(env?.HARDSTOPS_STRICT ?? '').trim() === '1';
}

const CORE_PLACEHOLDER_RE = /^(?:\[REDACTED(?::[^\]]+)?\]|\[[^\]]*removed\]|<[^>]+>|\$\{[^}]+\}|\{\{[^}]+\}\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|(?:your|example|placeholder|replace|insert|changeme|redacted|dummy|sample|fake|test)(?:[-_ ].*)?|password|passphrase|passwd|passcode|pin|token|api[-_]?key|secret|xxx+|\*+|\.+|•+)$/i;
// A value that names where the secret comes from (process.env.X, secrets.X, os.environ["X"], getSecret(...)) is not a secret.
const CORE_REFERENCE_VALUE_RE = /^(?:(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|env|secrets|vars|config|settings|self|this|ctx|context|req|request|args|options|opts|params)\b[.[(]|[A-Za-z_$][\w$.]*\()|^(?:loaded|stored|read|fetched|managed|configured|resolved|sourced|injected|retrieved|pulled|kept|held|saved|defined|set|provided)_(?:from|in|by|via|at|into|on)_/i;
// Private key blocks: PEM, PGP and PuTTY, each with its own first and last line. pemSpans below gives, for each kind, the
// same matches as the one-piece pattern, here the PEM one:
// /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----)?/g, but finds the
// next END line once instead of searching to the end of the text again after every BEGIN line (B3 ReDoS fix).
const CORE_KEY_BLOCKS = [
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g, /-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g],
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY BLOCK-----/g, /-----END (?:[A-Z0-9]+ )*PRIVATE KEY BLOCK-----/g],
  [/PuTTY-User-Key-File-[0-9]/g, /Private-MAC:[ \t]*[0-9A-Fa-f]+/g],
];
const CORE_PROVIDER_TOKEN_RE = /(?<![A-Za-z0-9_])(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|sm_[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9_-]{10,}|xapp-[A-Za-z0-9_-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[0-9A-Za-z_-]{35}|ops_[A-Za-z0-9_+/=-]{40,}|sb_secret_[A-Za-z0-9_-]{16,}|(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{30,}|ntn_[A-Za-z0-9_-]{20,}|pcp_[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g;
// Other services' keys, told apart by their own fixed prefix or shape, and key headers written another way. Only forms that
// ordinary writing cannot contain are listed.
// Every form in the list below holds an unbroken run at least this long; text without one is skipped, which keeps big tables fast.
const CORE_LONG_RUN_RE = /[A-Za-z0-9+/=_-]{16}/;
const CORE_VENDOR_KEY_RE = new RegExp(
  [
    String.raw`(?<![A-Za-z0-9_])(?:GOCSPX-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9_-]{30,}|1//0[A-Za-z0-9_-]{40,}|sbp_[a-f0-9]{40}|secret_[A-Za-z0-9]{43}|xoxe-[A-Za-z0-9_-]{20,}|whsec_[A-Za-z0-9+/=_-]{24,})(?![A-Za-z0-9_-])`,
    String.raw`(?<![A-Za-z0-9_])(?:gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{60,}|pplx-[A-Za-z0-9]{40,}|r8_[A-Za-z0-9]{37}|re_[A-Za-z0-9]{8}_[A-Za-z0-9]{24}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}|dop_v1_[a-f0-9]{64}|fm2_[A-Za-z0-9+/=_-]{60,}|sntrys_[A-Za-z0-9_=-]{40,}|tskey-[a-z]{3,10}-[A-Za-z0-9_-]{20,}|lin_api_[A-Za-z0-9]{32,}|dp\.(?:st|pt|ct|sa)\.(?:[a-z0-9_-]{2,35}\.)?[A-Za-z0-9]{40,}|AGE-SECRET-KEY-1[A-Z0-9]{58}|fc-[a-f0-9]{32}|ctx7sk-[0-9a-f-]{36})(?![A-Za-z0-9_-])`,
    String.raw`(?<![A-Za-z0-9_])(?:bot)?\d{8,10}:AA[A-Za-z0-9_-]{32,35}(?![A-Za-z0-9_-])`,
    String.raw`(?<![A-Za-z0-9_-])eyJhIjoi[A-Za-z0-9_-]{60,}`,
    String.raw`(?<![A-Za-z0-9])A3-[A-Z0-9]{6}-[A-Z0-9]{6}(?:-[A-Z0-9]{5}){4}(?![A-Za-z0-9])`,
    String.raw`hooks\.slack\.com/services/T[A-Z0-9]{6,}/B[A-Z0-9]{6,}/[A-Za-z0-9]{18,}`,
    String.raw`(?<![A-Za-z0-9_-])[MNO](?=[A-Za-z0-9_.-]{0,79}\d)[A-Za-z0-9_-]{22,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}(?![A-Za-z0-9_-])|discord(?:app)?\.com/api/(?:v\d{1,2}/)?webhooks/\d{16,20}/[A-Za-z0-9_-]{60,}`,
  ].join('|'),
  'g',
);
const CORE_KEY_HEADER_RE = new RegExp(
  [
    String.raw`\bAuthorization[\"']?[ \t]*[:=][ \t]*[\"']?(?:Basic|token)[ \t]+[\"']?([A-Za-z0-9._~+/=-]{16,})`,
    String.raw`\b(?:X-Auth-Key|CF-Access-Client-Secret)[\"']?[ \t]*[:=][ \t]*[\"']?([A-Za-z0-9_-]{32,})`,
    String.raw`\bAccountKey=[A-Za-z0-9+/]{40,}={0,2}`,
  ].join('|'),
  'gi',
);
const CORE_JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g;
const CORE_BEARER_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})(?![A-Za-z0-9._~+/=-])/gi;
const CORE_AUTH_BEARER_RE = /\bAuthorization["']?[ \t]*[:=][ \t]*["']?Bearer[ \t]+["']?([A-Za-z0-9._~+/=-]{8,})(?![A-Za-z0-9._~+/=-])["']?/gi;
// A password inside a URL ("scheme://user:password@host"). The scheme is found by looking back from "://" (B3 ReDoS fix:
// the old single pattern re-read a long run of scheme characters from every start, which took seconds on 100 KB).
// urlPasswordMatches below gives the same matches as /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:<>"'`]*:([^\s/@<>"'`]+)@/gi.
const CORE_URL_PASSWORD_TAIL_RE = /:\/\/[^\s/@:<>"'`]*:([^\s/@<>"'`]+)@/g;
// "name = value" where the name ends in a secret word (api_key, password, token...). The name is read as one run of
// name characters and checked once (B3 ReDoS fix: the old single pattern re-read long "a-b-c-..." runs from every
// start). assignMatches below gives the same matches as the old pattern:
// /\b((?:[A-Za-z][A-Za-z0-9]*[_-])*(?:<secret word>))["']?\s*[:=]\s*(<value>)/gi
const CORE_ASSIGN_WORD_RE = /^(?:api[_-]?key|access[_-]?key[_-]?id|secret[_-]?access[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|pass[_-]?phrase|passwd|pwd|secret|client[_-]?secret|private[_-]?key)$/i;
// How every one of those words ends: one quick look that rules out ordinary words.
const CORE_ASSIGN_WORD_END_RE = /(?:key|id|token|word|phrase|wd|secret)$/i;
const CORE_ASSIGN_WORD_MAX = 17; // the longest secret word ("secret_access_key")
const CORE_ASSIGN_NAME_RUN_RE = /[A-Za-z0-9_-]+/g;
const CORE_ASSIGN_TAIL_RE = /(?:\\?["'])?\s*[:=]\s*(\\"[^"\\\n]*\\"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\[[^\]\r\n]{1,64}\](?=[.,;:?)\]]*(?:[\s"'`<>]|$))|[^\s\u00a0\u2000-\u200a\u202f\u3000,;"'`<>]+)/y;
const CORE_PROSE_PASSWORD_RE = /\b(?:password|pass[ _-]?phrase|passwd|pwd)[ \t]+is\b(?:[ \t]*([:=])[ \t]*|[ \t]+)("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\[[^\]\r\n]{1,64}\](?=[.,;:?)\]]*(?:[\s"'`<>]|$))|(?!password\b|pass[ _-]?phrase\b|passwd\b|pwd\b)[^\s\u00a0\u2000-\u200a\u202f\u3000,;"'`<>]+)/gi;
const CORE_PASSCODE_PIN_RE = /(?<![A-Za-z0-9])(passcode|pin(?:[ \t]+(?:code|number|no\.?))?)(?:[ \t]+is\b(?:[ \t]*([:=])[ \t]*|[ \t]+)|(?:\\?["'])?[ \t]*([:=])[ \t]*|[ \t]*#[ \t]*(?:([:=])[ \t]*)?)(\\"[^"\\\n]*\\"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\[[^\]\r\n]{1,64}\](?=[.,;:?)\]]*(?:[\s"'`<>]|$))|(?!passcode\b|pin\b)(?:\d+(?=[ \t]*\}(?:[\s,;}\]"'`<>]|$))|[^\s\u00a0\u2000-\u200a\u202f\u3000,;"'`<>]+))/gi;
const CORE_PASSCODE_PIN_PREFIX_RE = /\b(?:[A-Za-z][A-Za-z0-9]{0,31}[_-]){1,4}$/;
const CORE_CLI_SECRET_RE = /--(?:password|pass[-_]?phrase|passwd|token|api[-_]?key|access[-_]?token|auth[-_]?token|secret|client[-_]?secret|private[-_]?key)(?:\s*=\s*|\s+)("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\[[^\]\r\n]{1,64}\](?=[.,;:?)\]]*(?:[\s"'`<>]|$))|[^\s\u00a0\u2000-\u200a\u202f\u3000,;"'`<>]+)/gi;
// Common English predicate words that follow "password is ..." in ordinary prose without disclosing a secret.
const CORE_PROSE_NOT_SECRET_RE = /^(?:required|optional|mandatory|incorrect|correct|invalid|valid|expired|expiring|missing|empty|blank|hidden|masked|redacted|encrypted|decrypted|hashed|salted|stored|saved|cached|loaded|changed|unchanged|updated|rotated|reset|deleted|removed|cleared|created|checked|verified|validated|accepted|rejected|blocked|allowed|disabled|enabled|locked|unlocked|active|inactive|forgotten|compromised|deprecated|supported|unsupported|configured|unconfigured|generated|protected|unprotected|provided|supplied|specified|expected|received|returned|selected|attached|included|excluded|replaced|restored|remembered|recognized|recognised|documented|restricted|recommended|established|maintained|accessible|acceptable|available|unavailable|different|identical|forbidden|permitted|submitted|confirmed|completed|cancelled|canceled|processed|displayed|preserved|overridden|inherited|associated|registered|provisioned|authorized|authorised|authenticated|automatically|currently|previously|temporary|permanent|sensitive|confidential|plaintext|cleartext|something|everything|anything|nothing|neither|another|already|default|present|visible|readable|writable|undefined|unknown|hardcoded|working|failing|running|waiting|loading|pending|passing|testing|checking|matching|blocking|masking|sending|storing|reading|writing|leaking|sharing|keeping|holding|setting|getting|broken|failed|leaked|copied|pasted|public|private|static|manual|normal|simple|unique|custom|global|remote|secure|unsafe|strong|medium|always|before|behind|within|inside|without|through|between|against|because|instead|needed|wanted|shared|synced|logged|passed|1password|case-sensitive|read-only|one-time|non-empty|auto-generated|user-defined|pre-shared|hard-coded|two-factor|multi-factor|client-side|server-side|short-lived|long-lived|single-use|self-service|well-formed|\d+-(?:bit|char|character|digit|word|byte|day|hour|min|minute|month|year)s?)$/i;
// Hyphenated descriptions ("user-supplied", "bcrypt-hashed", "operator-only"): a known describing word on each side.
// Read only in an unquoted "password is ..." sentence, never after ":" or "=". Any other hyphenated value is a secret.
const CORE_PROSE_COMPOUND_RE = /^(?:user|client|server|system|admin|operator|owner|developer|vendor|customer|tenant|staff|team|host|app|application|service|platform|machine|browser|device|account|environment|session|project|site|vault|keychain|auto|automatically|randomly|pre|well|self|securely|externally|internally|centrally|manually|previously|properly|poorly|non|bcrypt|scrypt|argon2(?:id|i|d)?|pbkdf2|sha-?\d{1,3}|md5)-(?:hashed|salted|encrypted|protected|generated|supplied|provided|defined|specified|configured|managed|controlled|stored|rotated|issued|assigned|chosen|created|derived|dependent|specific|only)$/;
// Cursor and page tokens are not secrets.
const CORE_NOT_SECRET_NAME_RE = /(?:^|[_-])(?:page|next|prev|previous|cursor|continuation|sync|resume|csrf|xsrf|max|min|num|count)[_-]?token$/i;
const CORE_CARD_RE = /(?<![\w.-])(?:(?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|6011)(?:[ -]?\d{4}){3}|3[47]\d{2}[ -]?\d{6}[ -]?\d{5})(?![\w-]|\.\d)/g;
const CORE_BSB_RE = /\bBSB\s*(?:(?:no\.?|number|#)\s*)?(?:[:#-]\s*)?\d{3}[- ]?\d{3}\b/gi;
const CORE_ACCOUNT_RE = /\b(?:bank\s+)?(?:account|acct|a\/c)\s*(?:no\.?|num(?:ber)?|#)\s*(?:[:#-]\s*)?\d(?:[ -]?\d){5,11}\b/gi;
const CORE_IBAN_RE = /\bIBAN\s*(?:[:#-]\s*)?[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b/gi;
const CORE_TFN_RE = /\b(?:TFN|tax\s+file\s+(?:no\.?|num(?:ber)?|#))\s*(?:is\s+)?(?:[:#-]\s*)?\d{3}[ -]?\d{3}[ -]?\d{2,3}\b/gi;
const ID_WS = '[ \\t\\r\\n\\u00a0\\u2000-\\u200a\\u202f\\u3000]';
const ID_GAP = '[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u2010-\\u2015\\u2212-]';
const ID_SPACE = '[ \\t\\u00a0\\u2000-\\u200a\\u202f]';
const ID_JOIN = `${ID_GAP}{1,3}`;
const ID_UNIT =
  '(?:mg|mcg|micrograms?|milligrams?|grams?|\\u00b5g|\\u03bcg|\\u039cg|ug|kg|ml|mls|mmol|umol|units?|iu|tabs?|tablets?|caps?|capsules?|puffs?|drops?|doses?|ampoules?|' +
  'hrs?|hours?|hourly|mins?|minutes?|days?|weeks?|wks?|months?|mths?|years?|yrs?|yo|times|nocte|mane|nightly|daily|weekly|bd|tds|qid|prn)(?![A-Za-z])';
const ID_DOSE =
  `(?:\\d{1,5}(?:[.,]\\d{1,3})?(?:${ID_WS}{0,2}(?:[\\u2010-\\u2015\\u2212-]|to)${ID_WS}{0,2}\\d{1,5}(?:\\.\\d{1,3})?)?${ID_WS}{0,2}(?:${ID_UNIT}|%)` +
  `|\\d{1,2}(?:[:.]\\d{1,2})?${ID_WS}{0,2}(?:g|l|am|pm)(?![A-Za-z]))`;
// Where a Medicare number stops: its last digit (the person's place on the card) may follow a space, but a figure that starts
// a dose ("1 2.5 mg", "1 5 or 10 mg", "1 1/2 tablets") is the dose, and is never taken as part of the number.
const MEDICARE_NEXT_DOSE = `(?:${ID_DOSE}|\\d+[.,]\\d|(?:\\d{1,2}[ ])?\\d[/\\u2044]\\d|\\d+[ ]?[\\u00bc-\\u00be\\u2150-\\u215e]|\\d+[ ]?(?:or|and|to)[ ]?${ID_DOSE})`;
const MEDICARE_LAST = `(?:\\d|[ /-](?!${MEDICARE_NEXT_DOSE})\\d)?`;
const withMedicareLast = (re) => new RegExp(re.source.replace('LAST', MEDICARE_LAST), re.flags);
const CORE_MEDICARE_RE = withMedicareLast(/\bmedicare(?:\s*(?:card|no\.?|num(?:ber)?|#|id))*\s*(?:is\s+)?(?:[:#-]\s*)?[2-6]\d{3}[ .-]?\d{5}[ .-]?\dLAST\b/gi);
// The same two numbers as a JSON key and value (`"tfn":"..."`, `"medicareNumber": 2...`), plain or escaped. Whole keys
// only, so ids, counts and item codes under other names (`medicare_item`, `tfn_valid`) pass. The key's two quotes must
// be the same kind, and both plain or both escaped: in `"note \"tfn":` the first belongs to another key's text. A list is taken whole
// when any item is such a number, so masking it leaves nothing behind.
const CORE_TFN_JSON_RE = /(?:(?<=")(?<!\\")(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))"|(?<=')(?<!\\')(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))'|(?<=\\")(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))\\"|(?<=\\')(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))\\')\s*:\s*(?:\\?["'][\s\u00a0]*)?\d{3}[ -]?\d{3}[ -]?\d{2,3}(?![\dA-Za-z.-])/gi;
const CORE_MEDICARE_JSON_RE = withMedicareLast(/(?:(?<=")(?<!\\")medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?"|(?<=')(?<!\\')medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?'|(?<=\\")medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?\\"|(?<=\\')medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?\\')\s*:\s*(?:\\?["'][\s\u00a0]*)?[2-6]\d{3}[ .-]?\d{5}[ .-]?\dLAST(?![\dA-Za-z.-])/gi);
const CORE_TFN_JSON_LIST_RE = /(?:(?<=")(?<!\\")(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))"|(?<=')(?<!\\')(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))'|(?<=\\")(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))\\"|(?<=\\')(?:tfn|tax[ _-]?file[ _-]?(?:number|num|no))\\')\s*:\s*\[/gi;
const CORE_MEDICARE_JSON_LIST_RE = /(?:(?<=")(?<!\\")medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?"|(?<=')(?<!\\')medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?'|(?<=\\")medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?\\"|(?<=\\')medicare(?:[ _-]?card)?(?:[ _-]?(?:number|num|no|id))?\\')\s*:\s*\[/gi;
const CORE_TFN_ITEM_RE = /[\[,]\s*(?:\\?["'][\s\u00a0]*)?\d{3}[ -]?\d{3}[ -]?\d{2,3}(?![\dA-Za-z.-])/i;
const CORE_MEDICARE_ITEM_RE = withMedicareLast(/[\[,]\s*(?:\\?["'][\s\u00a0]*)?[2-6]\d{3}[ .-]?\d{5}[ .-]?\dLAST(?![\dA-Za-z.-])/i);
const CORE_PASSPORT_RE = /\bpassport(?:\s*(?:no\.?|num(?:ber)?|#|id))*\s*(?:is\s+)?(?:[:#-]\s*)?[A-Z]{1,2}\d{6,8}\b/gi;

function unquote(raw) {
  return (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")) ? raw.slice(1, -1) : raw;
}

// A secret-store reference ("op://Vault/Item/field", "HermesSecrets/EDGE_HUB_KEY": a path ending in an UPPER_SNAKE
// name) says where a secret lives; it is not the secret.
const CORE_STORE_REF_RE = /^(?:op:\/\/.+|[A-Za-z][\w.-]*(?:\/[A-Za-z][\w.-]*)*\/[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/;
function isSecretValue(val, minLen) {
  return val.length >= minLen && !CORE_PLACEHOLDER_RE.test(val) && !CORE_REFERENCE_VALUE_RE.test(val) && !CORE_STORE_REF_RE.test(val);
}

// A value inside escaped JSON text (\"Value\") is read as the plain quoted value ("Value").
function unescapeJsonQuoted(raw) {
  return raw.startsWith('\\"') ? `"${raw.slice(2, -2)}"` : raw;
}

// "Authorization: basic responsibilities are" is a sentence: a real value there has a digit or mixed capitals.
function isKeyHeaderValue(m) {
  if (m[1]) return isSecretValue(m[1], 16) && (/[0-9]/.test(m[1]) || (/[a-z]/.test(m[1]) && /[A-Z]/.test(m[1])));
  return !m[2] || isSecretValue(m[2], 32);
}

function stripTrailingProsePunct(val, quoted) {
  if (quoted || CORE_PLACEHOLDER_RE.exec(val)) return val;
  let clean = val.replace(/[.,;:?]+$/, '');
  if (clean.startsWith('(') && clean.endsWith(')')) clean = clean.slice(1, -1);
  else if (!clean.includes('(')) clean = clean.replace(/\)+$/, '');
  return clean;
}

function isProsePasswordValue(hasDelim, rawVal) {
  const quoted = (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"));
  const clean = stripTrailingProsePunct(unquote(rawVal), quoted);
  if (!isSecretValue(clean, 6) || CORE_PROSE_NOT_SECRET_RE.exec(clean)) return false;
  if (hasDelim || quoted) return true;
  if (CORE_PROSE_COMPOUND_RE.test(clean)) return false;
  return /[^A-Za-z]/.test(clean) || /[a-z][A-Z]/.test(clean);
}

function isPasscodePinValue(label, hasDelim, rawVal) {
  const quoted = (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"));
  const clean = stripTrailingProsePunct(unquote(rawVal), quoted);
  if (!isSecretValue(clean, 4)) return false;
  if (/^(?:\d{4,}|\d{3,4}-\d{3,4})$/.test(clean)) return true;
  if (label.toLowerCase() === 'passcode') return isProsePasswordValue(hasDelim, rawVal);
  return false;
}

function luhnOk(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

function matchAllSpans(re, text, keep = () => true) {
  const out = [];
  re.lastIndex = 0;
  for (const m of text.matchAll(re)) if (keep(m)) out.push([m.index, m.index + m[0].length]);
  return out;
}

// Where a JSON list ends: at its own closing bracket, past any nested list or object, reading only outside a quoted string. A string closes at the same kind of
// quote at the same level of escaping. One with no end (a stray apostrophe in prose), or a very long one, is not
// treated as a string, so the list then ends at the first bracket or brace of any kind.
const CORE_LIST_TOKEN_RE = /(\\*)(["'])|[\[\]{}]/g;
const CORE_LIST_STRING_MAX = 10000;
function jsonListEnd(text, from) {
  const re = new RegExp(CORE_LIST_TOKEN_RE);
  let quote = '';
  let level = 0;
  let opened = 0;
  let firstBracket = -1;
  let depth = 0;
  re.lastIndex = from;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (quote && m.index - opened > CORE_LIST_STRING_MAX) break;
    if (!m[2]) {
      if (quote) {
        if (firstBracket < 0) firstBracket = m.index;
      } else if (m[0] === '[' || m[0] === '{') {
        depth += 1;
      } else if (depth) {
        depth -= 1;
      } else {
        return m.index;
      }
    } else if (!quote) {
      quote = m[2];
      level = m[1].length;
      opened = m.index;
      firstBracket = -1;
    } else if (m[2] === quote && m[1].length % (2 * (level + 1)) === level) {
      quote = '';
    }
  }
  return quote && firstBracket >= 0 ? firstBracket : text.length;
}

function jsonListSpans(keyRe, itemRe, text) {
  const out = [];
  const re = new RegExp(keyRe);
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const end = jsonListEnd(text, re.lastIndex);
    if (itemRe.test(text.slice(re.lastIndex - 1, end))) out.push([m.index, end]);
    re.lastIndex = end;
  }
  return out;
}

// Every pattern below needs one of these words, so text without them is not searched.
const CORE_TFN_WORD_RE = /tfn|tax/i;
const CORE_MEDICARE_WORD_RE = /medicare/i;

const isAsciiLetter = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isAsciiDigit = (c) => c >= 48 && c <= 57;
// A regex word character (\w without the u flag), for the \b checks the old patterns made.
const isWordCode = (c) => isAsciiLetter(c) || isAsciiDigit(c) || c === 95;
const isWordBoundaryBefore = (text, i) => i === 0 || !isWordCode(text.charCodeAt(i - 1));

// Same matches as the old URL-password pattern: for each "://user:password@" tail, the scheme starts at the first
// letter of the scheme-character run before "://" that has a word boundary before it.
function urlPasswordMatches(text) {
  const out = [];
  let floor = 0;
  const re = CORE_URL_PASSWORD_TAIL_RE;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const k = m.index;
    let r = k;
    while (r > floor) {
      const c = text.charCodeAt(r - 1);
      if (isAsciiLetter(c) || isAsciiDigit(c) || c === 43 || c === 46 || c === 45) r -= 1; // letters, digits, + . -
      else break;
    }
    let p = -1;
    for (let i = r; i < k; i += 1) {
      if (isAsciiLetter(text.charCodeAt(i)) && isWordBoundaryBefore(text, i)) { p = i; break; }
    }
    if (p < 0) { re.lastIndex = k + 1; continue; }
    const end = k + m[0].length;
    out.push({ index: p, 0: text.slice(p, end), 1: m[1] });
    floor = end;
  }
  return out;
}

// Same matches as the old "name = value" pattern. The name must end at the end of its run of name characters (only a
// quote, space, ":" or "=" may follow it), so each run is checked once: the secret word must end the run, and the name
// starts at the first letter with a word boundary before it from which "letter, letters-or-digits, _ or -" segments
// lead up to the secret word.
function assignMatches(text) {
  const out = [];
  const runRe = CORE_ASSIGN_NAME_RUN_RE;
  runRe.lastIndex = 0;
  let run;
  while ((run = runRe.exec(text)) !== null) {
    const r = run.index;
    const e = r + run[0].length;
    if (!CORE_ASSIGN_WORD_END_RE.test(text.slice(Math.max(r, e - CORE_ASSIGN_WORD_MAX), e))) continue;
    // Where the secret word could start (it must end the run).
    const wordStarts = [];
    for (let q = Math.max(r, e - CORE_ASSIGN_WORD_MAX); q < e; q += 1) {
      if (CORE_ASSIGN_WORD_RE.test(text.slice(q, e))) wordStarts.push(q);
    }
    if (!wordStarts.length) continue;
    const tailRe = CORE_ASSIGN_TAIL_RE;
    tailRe.lastIndex = e;
    const tail = tailRe.exec(text);
    if (!tail) continue;
    // For each word start q, segments can run back to just after the last "_" or "-" (before q - 1) that is not
    // followed by a letter.
    const reach = wordStarts.map((q) => {
      const sepBefore = q > r && (text[q - 1] === '_' || text[q - 1] === '-');
      let lastBad = r - 1;
      if (sepBefore) {
        for (let i = q - 2; i >= r; i -= 1) {
          const c = text[i];
          if ((c === '_' || c === '-') && !isAsciiLetter(text.charCodeAt(i + 1))) { lastBad = i; break; }
        }
      }
      return { q, sepBefore, lastBad };
    });
    let p = -1;
    for (let i = r; i < e && p < 0; i += 1) {
      if (!isAsciiLetter(text.charCodeAt(i)) || !isWordBoundaryBefore(text, i)) continue;
      if (reach.some(({ q, sepBefore, lastBad }) => i === q || (i < q && sepBefore && i > lastBad))) p = i;
    }
    if (p < 0) continue;
    const end = e + tail[0].length;
    out.push({ index: p, 0: text.slice(p, end), 1: text.slice(p, e), 2: tail[1] });
    runRe.lastIndex = end;
  }
  return out;
}

function pemSpans(text, [begin, endRe]) {
  const out = [];
  let searchedFrom = -1;
  let nextEnd = null; // the first END line at or after searchedFrom, or null when there is none
  begin.lastIndex = 0;
  let m;
  while ((m = begin.exec(text)) !== null) {
    const bodyStart = m.index + m[0].length;
    if (searchedFrom < 0 || bodyStart < searchedFrom || (nextEnd && nextEnd.index < bodyStart)) {
      endRe.lastIndex = bodyStart;
      const e = endRe.exec(text);
      nextEnd = e ? { index: e.index, length: e[0].length } : null;
      searchedFrom = bodyStart;
    }
    const end = nextEnd ? nextEnd.index + nextEnd.length : bodyStart;
    out.push([m.index, end]);
    begin.lastIndex = end;
  }
  return out;
}

function matchSpans(matches, keep) {
  const out = [];
  for (const m of matches) if (keep(m)) out.push([m.index, m.index + m[0].length]);
  return out;
}

function passcodePinSpans(text) {
  const out = [];
  CORE_PASSCODE_PIN_RE.lastIndex = 0;
  for (const m of text.matchAll(CORE_PASSCODE_PIN_RE)) {
    // A value inside escaped JSON text (\"4821\") is read as the plain quoted value ("4821").
    const rawVal = m[5].startsWith('\\"') ? `"${m[5].slice(2, -2)}"` : m[5];
    if (!isPasscodePinValue(m[1], Boolean(m[2] || m[3] || m[4]), rawVal)) continue;
    let start = m.index;
    if (start > 0 && (text[start - 1] === '_' || text[start - 1] === '-')) {
      const windowStart = Math.max(0, start - 132);
      const pm = CORE_PASSCODE_PIN_PREFIX_RE.exec(text.slice(windowStart, start));
      if (pm) start = windowStart + pm.index;
    }
    out.push([start, m.index + m[0].length]);
  }
  return out;
}

/** Spans of core (non-patient) content: { reason: [[start, end], ...] }. Patient names and numbers are handled by the tiers. */
export function findCoreSpans(text, knownOnly = false) {
  const out = {};
  if (typeof text !== 'string' || !text) return out;
  const add = (reason, spans) => { if (spans.length) pushAll((out[reason] ??= []), spans); };
  add(CORE_REASONS.secret, [
    ...(knownOnly ? CORE_KEY_BLOCKS.slice(0, 1) : CORE_KEY_BLOCKS).flatMap((kind) => pemSpans(text, kind)),
    ...matchAllSpans(CORE_PROVIDER_TOKEN_RE, text),
    ...(knownOnly || !CORE_LONG_RUN_RE.test(text) ? [] : matchAllSpans(CORE_VENDOR_KEY_RE, text)),
    ...(knownOnly ? [] : matchAllSpans(CORE_KEY_HEADER_RE, text, isKeyHeaderValue)),
    ...matchAllSpans(CORE_JWT_RE, text),
    ...matchAllSpans(CORE_BEARER_RE, text, m => isSecretValue(m[1], 16)),
    ...matchAllSpans(CORE_AUTH_BEARER_RE, text, m => isSecretValue(m[1], 8)),
    ...matchSpans(urlPasswordMatches(text), m => isSecretValue(m[1], 3)),
    ...matchSpans(assignMatches(text), m => !CORE_NOT_SECRET_NAME_RE.test(m[1]) && isSecretValue(unquote(unescapeJsonQuoted(m[2])), 8)),
    ...matchAllSpans(CORE_PROSE_PASSWORD_RE, text, m => isProsePasswordValue(Boolean(m[1]), m[2])),
    ...passcodePinSpans(text),
    ...matchAllSpans(CORE_CLI_SECRET_RE, text, m => { const v = unquote(m[1]); return !v.startsWith('-') && isSecretValue(v, 6); }),
  ]);
  add(CORE_REASONS.card, matchAllSpans(CORE_CARD_RE, text, m => luhnOk(m[0].replace(/\D/g, ''))));
  add(CORE_REASONS.bank, [...matchAllSpans(CORE_BSB_RE, text), ...matchAllSpans(CORE_ACCOUNT_RE, text), ...matchAllSpans(CORE_IBAN_RE, text)]);
  if (CORE_TFN_WORD_RE.test(text)) {
    add(CORE_REASONS.tfn, [...matchAllSpans(CORE_TFN_RE, text), ...matchAllSpans(CORE_TFN_JSON_RE, text),
      ...jsonListSpans(CORE_TFN_JSON_LIST_RE, CORE_TFN_ITEM_RE, text)]);
  }
  if (CORE_MEDICARE_WORD_RE.test(text)) {
    add(CORE_REASONS.medicare, [...matchAllSpans(CORE_MEDICARE_RE, text), ...matchAllSpans(CORE_MEDICARE_JSON_RE, text),
      ...jsonListSpans(CORE_MEDICARE_JSON_LIST_RE, CORE_MEDICARE_ITEM_RE, text)]);
  }
  add(CORE_REASONS.passport, matchAllSpans(CORE_PASSPORT_RE, text));
  return out;
}

// Object keys whose string value is itself a secret ({ password: "..." }, { api_key: "..." }).
const SECRET_KEY_RE = /^(?:[A-Za-z0-9]+[_-])*(?:password|pass[_-]?phrase|passcode|pin|passwd|secret|client[_-]?secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|bearer|authorization)$/i;

/** Plain words for a list of filter reasons, for refusal messages. */
export function describeFilterReasons(reasons = []) {
  const words = {
    secret: 'a secret (password, key or token)',
    medicare_and_name: 'a Medicare number next to a name',
    card_number: 'a card number',
    bank_account: 'a bank account number',
    tax_file_number: 'a tax file number',
    medicare_number: 'a Medicare number',
    passport_number: 'a passport number',
  };
  const parts = [];
  let patient = false;
  for (const r of reasons) {
    if (words[r]) parts.push(words[r]);
    else patient = true;
  }
  if (patient) parts.unshift('a UMRN/MRN number next to a likely patient name');
  return [...new Set(parts)].join(', ') || 'protected details';
}

/** True when any reason is a core non-patient reason (a secret, card, bank or ID number). */
export function hasCoreNonPatientReason(reasons = []) {
  return reasons.some(r => CORE_NON_PATIENT_REASONS.has(r));
}

// --- paperclip_write tier -------------------------------------------------------------------------------
// Owner's decision (10 Dec 2026): a UMRN/MRN number on its own may be written to the Paperclip task ledger,
// but a UMRN/MRN number near a likely person name may not. Name detection here is deliberately broad (it only
// guards writes). Mirrors _PAPERCLIP_* in ./patient_filter.py.
export const PAPERCLIP_WRITE_TIER = 'paperclip_write';
const PAPERCLIP_REASON = 'paperclip_umrn_and_name';
// A Medicare number next to a likely person name (30 Dec 2026). Every route, Colab included, holds it.
export const MEDICARE_NAME_REASON = 'medicare_and_name';
const PAPERCLIP_PROXIMITY_CHARS = 200;

// Case-insensitive literal as character classes, so the capitalised word after it stays case-sensitive.
const ci = (word) => [...word].map((c) => (/[A-Za-z]/.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
const ciPhrase = (phrase) => phrase.split(/\s+/).map(ci).join('\\s+');

// A capitalised word that is not itself an identifier or DOB label ("Re: UMRN 1234567" is not a name).
const PP_NOT_ID = `(?!(?:${['UMRN', 'MRN', 'URN', 'DOB'].map(ci).join('|')})\\b)`;
const PP_CAP_WORD = `${PP_NOT_ID}[A-Z][a-zA-Z'’-]+`;
const PP_TITLES = ['Mr', 'Mrs', 'Ms', 'Miss', 'Mx', 'Master', 'Patient', 'Pt', 'Client', 'Consumer', 'Re'];
const PP_LABELS = [
  'Surname', 'Given name', 'Given', 'First name', 'Last name', 'Family name', 'Full name', 'Patient name', 'Name',
];
const PP_WORD = "(?<![A-Za-z'’-])[A-Z][a-z'’-]{1,24}(?:[A-Z][a-z'’-]{1,24})?(?![A-Za-z])";

const PAPERCLIP_NAME_PATTERNS = [
  // b. title or role word, then a capitalised word
  new RegExp(`\\b(?:${PP_TITLES.map(ci).join('|')})\\b(?:\\s*[.:]\\s*|\\s+)${PP_CAP_WORD}`, 'g'),
  // c. SURNAME, Given
  new RegExp(`\\b${PP_NOT_ID}[A-Z]{2,}\\s*,\\s*[A-Z][a-z'’-]+`, 'g'),
  // d. name labels followed by a capitalised or ALL-CAPS word
  new RegExp(`\\b(?:${PP_LABELS.map(ciPhrase).join('|')})\\b(?:\\s*[:#-]+\\s*|\\s+)${PP_CAP_WORD}`, 'g'),
  // d (DOB-adjacent). a capitalised word directly before DOB: see capWordBeforeDobSpans below.
];
// d (DOB-adjacent), read without re-scanning (B3 ReDoS fix). Same matches as the old pattern
// /\b${PP_CAP_WORD}(?:\s*[,(]\s*|\s+)(?:DOB|D\.O\.B\.?)(?![A-Za-z])/g, which re-read a long run such as
// "Ab'Ab'Ab'..." from every capital. The word must run to the end of its run of word characters (only a space, comma or
// bracket may follow it), so the DOB after the run is checked once and the word starts at the first capital in the run
// that has a word boundary before it and is not an identifier label.
const PP_WORD_CHAR_RUN_RE = /[a-zA-Z'’-]+/g;
const PP_NOT_ID_AT_RE = new RegExp(PP_NOT_ID, 'y');
const PP_DOB_TAIL_RE = new RegExp(`(?:\\s*[,(]\\s*|\\s+)(?:${ci('DOB')}|D\\.O\\.B\\.?)(?![A-Za-z])`, 'y');
function capWordBeforeDobSpans(text) {
  // Every DOB tail starts with one of these two spellings.
  if (!/dob|D\.O\.B/i.test(text)) return [];
  const spans = [];
  const runRe = PP_WORD_CHAR_RUN_RE;
  runRe.lastIndex = 0;
  let run;
  while ((run = runRe.exec(text)) !== null) {
    const r = run.index;
    const e = r + run[0].length;
    if (e - r < 2) continue;
    PP_DOB_TAIL_RE.lastIndex = e;
    const tail = PP_DOB_TAIL_RE.exec(text);
    if (!tail) continue;
    let p = -1;
    for (let i = r; i <= e - 2; i += 1) {
      const c = text.charCodeAt(i);
      if (c < 65 || c > 90 || !isWordBoundaryBefore(text, i)) continue;
      PP_NOT_ID_AT_RE.lastIndex = i;
      if (!PP_NOT_ID_AT_RE.test(text)) continue;
      p = i;
      break;
    }
    if (p < 0) continue;
    const end = e + tail[0].length;
    spans.push([p, end]);
    runRe.lastIndex = end;
  }
  return spans;
}
const PAPERCLIP_CAP_RUN_RE = new RegExp(
  `${PP_WORD}(?:(?:[ \\t\\u00a0]+|[ \\t\\u00a0]*,[ \\t\\u00a0]+)${PP_WORD})+`,
  'g',
);
const PAPERCLIP_WORD_RE = new RegExp(PP_WORD, 'g');
// f. two or more consecutive ALL-CAPS words (hospital labels such as "JANE CITIZEN MRN 123456"); identifier words
// (UMRN, MRN, URN, DOB) never belong to the run.
const PP_CAPS_WORD = `(?<![A-Za-z'’-])${PP_NOT_ID}[A-Z][A-Z'’-]{1,23}(?![A-Za-z])`;
const PAPERCLIP_CAPS_RUN_RE = new RegExp(
  `${PP_CAPS_WORD}(?:(?:[ \\t\\u00a0]+|[ \\t\\u00a0]*,[ \\t\\u00a0]+)${PP_CAPS_WORD})+`,
  'g',
);
const PAPERCLIP_CAPS_WORD_RE = new RegExp(PP_CAPS_WORD, 'g');

const PAPERCLIP_NAME_STOPLIST = new Set(
  (
    // hospital / health-system words
    'Royal Perth Hospital Number ID Fiona Stanley Charles Gairdner Sir Graylands Bentley Armadale Rockingham Joondalup ' +
    'Fremantle Midland Health Service Services Mental Emergency Department Ward Clinic Unit Team Community ' +
    'East North South West Metropolitan Western Australia Australian WA Kalamunda Peel Osborne Park Swan ' +
    'Kimberley Pilbara Goldfields Wheatbelt Bunbury Albany Geraldton Kalgoorlie Broome Hospitals Centre ' +
    'Center Program Programme Inpatient Outpatient Acute Adult Older Child Adolescent Youth Forensic ' +
    'Rehabilitation Consultation Liaison Triage Crisis Intake Access Care Medical Nursing Allied Pharmacy ' +
    // months and weekdays
    'January February March April May June July August September October November December ' +
    'Jan Feb Mar Apr Jun Jul Aug Sep Sept Oct Nov Dec ' +
    'Monday Tuesday Wednesday Thursday Friday Saturday Sunday Mon Tue Tues Wed Thu Thur Thurs Fri Sat Sun ' +
    // document words
    'Discharge Summary Referral Letter Review Plan Assessment Report Admission Medication Chart Form Note ' +
    'Notes Subject Dear Regards Kind Thanks Thank Hello Hi Email Mail Attachment Appointment Follow Up ' +
    'Handover Audit Import Script Roster Meeting Minutes Agenda Update Request Query Status Result Results ' +
    'Policy Procedure Guideline Guidelines Protocol Template Draft Final Version Page Section Table Figure ' +
    'Voluntary Involuntary Locum Shift Weekday Weekend Bed Flow Newsletter Forum Session Academic ' +
    // sentence starters and roles
    'The This That These Those There Here Please Patient Patients Doctor Dr Nurse Consultant Registrar ' +
    'Psychiatrist Clinician Staff Manager Admin Reception See Check Ask Add Fix Run Send Call Also Next ' +
    'Last First New Old All Our Your My We You And But Or For With From Not No Yes If When Then Is Are ' +
    // tech and task-ledger words
    'Paperclip Supabase Railway Cloudflare GitHub Notion Hermes Claude Codex Task Tasks Issue Issues ' +
    // Josh's own tools, agents and product words: never a person's name (Josh, 30 Dec 2026: specific, not sensitive)
    'Code Colab Pro Worker Hub Daily Switchboard Telegram Cloud Local Bot Copilot PsychSift Docling Zotero Gateway Desktop CLI Edge Estate Proxy Sidecar Runner Pipeline Library Server Portal Broker Notary Sweeper Watchdog Vault Drive Gmail Docs Sheets Wrangler Workers Fly Nous Ollama MiniMax Perplexity Firecrawl Composio Todoist Wispr Plaud Obsidian ' +
    'Project Projects Gemini Grok OpenClaw Supermemory Crosswalk Antigravity Cursor Anthropic OpenAI ' +
    'Google Microsoft Outlook Windows Linux Python Node JavaScript TypeScript JSON API MCP Hook Guard ' +
    'Filter Agent Agents Ledger Todo Backlog Progress Done Blocked Open Closed High Medium Low Critical ' +
    'Urgent Priority Bug Feature Test Tests Build Deploy Release Branch Commit Merge Pull Config Setup ' +
    // clinical and tech abbreviations (matched lower-cased, so they also cover ALL-CAPS runs)
    'ED ICU CCU HDU MH MHS EMHS NMHS SMHS WACHS CAHS RPH FSH SCGH KEMH PCH GP NFR NOK MDT ECG MRI CT BP HR IV IM PO PRN BD TDS QID MANE NOCTE STAT TODO FYI ASAP TBC TBA NA OK PDF CSV SQL URL ID IDS UI CI PR PRS'
  )
    .split(/\s+/)
    .map((w) => w.toLowerCase()),
);

// Near-miss views for the Paperclip write tier (PR 278): filenames ("Citizen_Jane_A1234567.pdf"), letter-hyphen-letter
// joins and zero-width characters hide a name from the word patterns. Each view keeps a map back to the original
// offsets, so spans (and any redaction built on them) always point at the original text.
const PAPERCLIP_ZERO_WIDTH_RE = /[​-‏‪-‮⁠﻿]/;
// A complete canonical UUID (8-4-4-4-12 hex), e.g. a Paperclip task id. Its hyphens are kept as they are in the
// letter-hyphen view, so the UUID keeps its shape and the UMRN pattern's UUID exemption still sees it. Only the
// hyphens of the exact token are kept; anything else (a truncated or longer id) is rewritten as before.
const PAPERCLIP_UUID_TOKEN_RE = /\b[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\b/g;
function uuidHyphenIndexes(text) {
  const keep = new Set();
  PAPERCLIP_UUID_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = PAPERCLIP_UUID_TOKEN_RE.exec(text)) !== null) {
    for (const offset of [8, 13, 18, 23]) keep.add(m.index + offset);
  }
  return keep;
}
// The shortest hospital number has six digits, so a text with fewer needs no closer look.
const SIX_DIGITS_RE = /[0-9\uff10-\uff19](?:[^0-9\uff10-\uff19]*[0-9\uff10-\uff19]){5}/;
const JOINED_WORDS_RE = /[_\u200B-\u200F\u202A-\u202E\u2060\uFEFF]|[A-Za-z]-[A-Za-z]/;
function paperclipViews(text, knownOnly = false) {
  const views = [{ text, map: null }];
  const joined = JOINED_WORDS_RE.test(text); // most text has nothing to rewrite
  const hyphens = joined ? uuidHyphenIndexes(text) : null;
  // Same length as the original, so positions need no map until zero-width characters are taken out.
  const spaced = joined
    ? text.replace(/_|(?<=[A-Za-z])-(?=[A-Za-z])/g, (ch, at) => (ch === '-' && hyphens.has(at) ? ch : ' '))
    : text;
  let stripped;
  if (PAPERCLIP_ZERO_WIDTH_RE.test(text)) {
    const map = new Uint32Array(spaced.length);
    let kept = 0;
    for (let i = 0; i < spaced.length; i += 1) {
      if (spaced.charCodeAt(i) >= 0x200b && PAPERCLIP_ZERO_WIDTH_RE.test(spaced[i])) continue;
      map[kept++] = i;
    }
    stripped = { text: spaced.replace(new RegExp(PAPERCLIP_ZERO_WIDTH_RE.source, 'g'), ''), map: map.subarray(0, kept) };
    views.push(stripped);
  } else if (spaced !== text) {
    views.push({ text: spaced, map: null });
  }
  // Zero-width characters can also stand in for a space ("Jane\u200BCitizen"); this view keeps the original length.
  if (/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/.test(text)) {
    views.push({ text: text.replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, ' '), map: null });
  }
  const web = knownOnly ? null : webTextView(text);
  if (web) views.push(web);
  // When both stripping rules are identical, share the map but keep both
  // views. The decoded flag still controls how dose spans are projected.
  const hidden = knownOnly ? null :
    stripped && spaced === text && !/[\0\u00ad]/.test(text) && !webTextView(stripped.text)
      ? { ...stripped, decoded: true } : hiddenTextView(text);
  if (hidden) views.push(hidden);
  if (!knownOnly && views.some((view) => ACCENT_RE.test(view.text))) pushAll(views, views.map(plainLetterView));
  return views;
}

// The name patterns begin a name with A-Z, so "Élodie Müller" was no name to them. This view swaps each accented Latin
// letter for its plain one. The views without it stay, so it only ever adds names.
const ACCENT_RE = /[\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u024f\u0300-\u036f\u1e00-\u1eff]/;
const ACCENTS_RE = new RegExp(ACCENT_RE.source, 'g');
const PLAIN_LETTERS = { \u00c6: 'A', \u00e6: 'a', \u00d0: 'D', \u00f0: 'd', \u00d8: 'O', \u00f8: 'o', \u00de: 'T', \u00fe: 't', \u00df: 's', \u0110: 'D', \u0111: 'd', \u0126: 'H', \u0127: 'h', \u0131: 'i', \u0141: 'L', \u0142: 'l', \u0152: 'O', \u0153: 'o', \u0166: 'T', \u0167: 't', \u014a: 'N', \u014b: 'n', \u0189: 'D' };
const plainLetter = (ch) => {
  const base = ch.normalize('NFD')[0];
  return base < '\u0080' ? base : (PLAIN_LETTERS[ch] ?? ch);
};
function plainLetterView({ text, map, ends = null, decoded = false }) {
  const plain = text.replace(ACCENTS_RE, plainLetter); // same length
  if (!/[\u0300-\u036f]/.test(plain)) return { text: plain, map, ends, decoded };
  // Accents typed as separate marks: leave the mark out, and let a mask over the letter cover it.
  const start = (i) => (map ? map[i] : i);
  const end = (i) => (ends ? ends[i] : start(i) + 1);
  const out = { text: '', map: [], ends: [], decoded };
  const chars = [];
  for (let i = 0; i < plain.length; i += 1) {
    if (/[\u0300-\u036f]/.test(plain[i]) && chars.length) {
      out.ends[chars.length - 1] = end(i);
      continue;
    }
    chars.push(plain[i]);
    out.map.push(start(i));
    out.ends.push(end(i));
  }
  out.text = chars.join('');
  return out;
}
// In web text and text with hidden characters ("decoded" views) a dose after the number can only be read in the view
// ("5&nbsp;000 units", "5<b>-10</b> mg"). So medicines and doses are taken out of a span there, and the third value says so.
function mapViewSpans(spans, { text, map, ends, decoded = false }, originalLength) {
  if (!map) return spans;
  const place = ([s, e]) => [map[s] ?? originalLength, e > 0 ? (ends ? ends[e - 1] : (map[e - 1] ?? originalLength - 1) + 1) ?? originalLength : 0];
  if (!decoded) return spans.map(place);
  return withoutDoses(text, withoutMedicines(text, spans)).map((span) => [...place(span), true]);
}

// --- Ways a hospital number is typed, and where it stops (23 Dec 2026) ---------------------------------------
// The rule is unchanged: a UMRN/MRN beside a likely name is hidden, either one alone passes. The two patterns in
// sensitive-patterns.json miss some spellings of the number. This block adds those, and stops them before a dose typed
// straight after. It only ever adds: what the two patterns take in is left exactly as it was. Mirrored in patient_filter.py.
const ID_DOSE_AT_RE = new RegExp(ID_DOSE, 'iy');
const ID_RANGE_AT_RE = new RegExp(`(\\d+)(?:[.,]\\d{1,3})?${ID_WS}{0,2}(?:[\\u2010-\\u2015\\u2212-]|to)${ID_WS}{0,2}(\\d+)`, 'iy');
// "5-10 mg" is a dose; "4567 - 5 mg" is the end of the number and then a dose.
function isDoseAt(text, at) {
  ID_DOSE_AT_RE.lastIndex = at;
  if (!ID_DOSE_AT_RE.test(text)) return false;
  ID_RANGE_AT_RE.lastIndex = at;
  const range = ID_RANGE_AT_RE.exec(text);
  return !range || Number(range[1]) < Number(range[2]);
}
const ID_TAIL = `(?![0-9A-Za-z_])(?:(?=${ID_JOIN}${ID_DOSE})|(?!${ID_GAP}{0,3}\\d|[./]\\d|-[0-9A-Fa-f]{4}))`;
// A capital letter and seven digits, split anywhere people split them. Only these groupings count, so a quarter and
// year ("Q4 2026-27") or a date is not read as a number.
const ID_SPLIT_BARE_RE = new RegExp(
  '(?<![0-9A-Za-z_])(?<![0-9A-Za-z]-)(?:[A-Z](?:' +
    [[3, 4], [4, 3], [2, 5], [5, 2], [1, 3, 3], [3, 3, 1], [2, 2, 3], [2, 3, 2], [3, 2, 2]]
      // "B1 200 000" is a sum of money. "K 4 135 101" (a gap after the letter, then 1-3-3) is a row of results, so it is not listed.
      .map((g) => (g[0] === 1 ? `(?!\\d${ID_JOIN}\\d{3}${ID_JOIN}000)` : '') + g.map((n) => `\\d{${n}}`).join(ID_JOIN)).join('|') +
    // A year after the break ("M123/2026") is a case or file reference, and "T1059.004" is a security code, not a number.
    '|\\d{3}(?:[./]|[ \\t]{0,3}\\r?\\n[ \\t]{0,3})(?!(?:19|20)\\d\\d)\\d{4}|\\d{4}[ \\t]{0,3}\\r?\\n[ \\t]{0,3}\\d{3}|\\d{2}\\.\\d{2}\\.\\d{3})' +
    // Tabs round a year are table columns (sex, year of birth, height).
    `|[A-Z](?!\\t{1,3}(?:19|20)\\d\\d\\t)${ID_JOIN}(?:\\d{7}|\\d{3}${ID_JOIN}\\d{4}|\\d{4}${ID_JOIN}\\d{3}))${ID_TAIL}`,
  'gi',
);
// The same for a labelled number, with the other ways people write the label ("UMRN=", "hosp no:", "MRN was").
// A form feed is the edge of a table cell (see identifierSpans): the label can stand in the cell before its number.
const LABEL_WS = ID_WS.replace('[', '[\\f');
const ID_SPLIT_LABELLED_RE = new RegExp(
  '\\b(?:UMRN|MRN|URN|hosp(?:ital)?\\.?[ \\t_\\u00a0]{0,3}(?:number|num|no|id)\\b(?!\\D{0,8}(?:(?:0\\d\\)?[ -]?)?\\d{4}[ -]\\d{4}|1[38]00[ -]\\d{3}[ -]\\d{3})\\b))' +
    `(?:\\\\?["'])?${LABEL_WS}{0,5}(?:(?:number|num|no\\.?|#)${LABEL_WS}{0,5})?(?:\\.${LABEL_WS}{0,5})?(?:(?:is|was)${LABEL_WS}{1,5})?` +
    `(?:[:=#\\u2010-\\u2015\\u2212-]${LABEL_WS}{0,5}){0,2}(?:\\\\?["']|[(\\[])?(?:[A-Z]${ID_GAP}{0,3})?` +
    `(?!(?:19|20)\\d{2}${ID_JOIN}\\d{1,2}${ID_JOIN}\\d{1,2}(?!\\d))(?!\\d{1,2}${ID_JOIN}\\d{1,2}${ID_JOIN}(?:19|20)\\d{2}(?!\\d))` +
    `(?:\\d(?:${ID_GAP}{0,3}\\d){5,7}|\\d{3}[./]\\d{4}|\\d{4}[./]\\d{3})(?![0-9A-Za-z_])`,
  'gi',
);
// A label in one table cell can stand before a dose in the next ("Hosp No" | "200-200-400 mg"). Only a run whose LAST
// figure carries the unit counts, so "1234567" | "5 mg" and "1234-567-5 mg" are still a number and then a dose.
// Only medicine units: "123-4567 Day 3", "1234-567 NG tube" and "803-435 unit record" are hospital numbers.
const CELL_JOIN = `${ID_SPACE}{0,2}[/\\u2010-\\u2015\\u2212-]${ID_SPACE}{0,2}`;
const CELL_DOSE_RE = new RegExp(
  `^[^0-9A-Za-z]{0,8}(?:(?:\\d{1,3}(?:${CELL_JOIN}\\d{1,3}){2}|\\d{1,4}(?:/\\d{1,3}){2}|\\d{1,5}${CELL_JOIN}\\d{1,5})(?:\\.\\d{1,3})?${ID_SPACE}{0,2}` +
    '(?:(?:mg|mcg|micrograms?|milligrams?|grams?|[\\u00b5\\u03bc\\u039cu]g|mls?|mmol)(?![A-Za-z])|%)' +
    `|(?:\\d{1,4}0${CELL_JOIN}\\d{1,4}0|(?:\\d{2,3}${ID_SPACE}?000|\\d{2}0{5,6})(?:${ID_SPACE}{0,2}(?:to|or|[\\u2010-\\u2015\\u2212-])${ID_SPACE}{0,2}\\d{1,3}${ID_SPACE}?000)?)` +
    `${ID_SPACE}{0,2}(?:units|iu)(?![A-Za-z]))`,
  'i',
);
function isDoseInNextCell(text, [start, end]) {
  // Look inside the run only: searching back through a long text for every number made big notes slow.
  const edge = text.slice(start, end).lastIndexOf('\f');
  return edge >= 0 && CELL_DOSE_RE.test(text.slice(start + edge + 1, start + edge + 80));
}
// Where the number really ends. A dose, a count or a time after it must stay readable, but the number is never cut short:
// seven digits must be left before anything is trimmed. Six in one unbroken run are also enough when a space and an
// amount follow ("MRN 123456 5 mg"), since the "5" can only belong to the medicine. When in doubt the whole run is hidden.
const ID_AMOUNT = `\\d{1,4}(?:\\.\\d{1,3})?${ID_GAP}{0,2}(?:mg|mcg|micrograms?|milligrams?|ml)(?![A-Za-z])`;
const ID_AMOUNT_AT_RE = new RegExp(`(?:\\d{1,4}(?:\\.\\d{1,3})?${ID_GAP}{0,2}(?:[\\u2010-\\u2015\\u2212-]|to)${ID_GAP}{0,2})?${ID_AMOUNT}`, 'iy');
const ID_MEDICINE_RE = new RegExp(`^[A-Z]${ID_SPACE}+\\d+${ID_SPACE}+${ID_AMOUNT}`, 'i');
const ID_COUNT_LABEL_AT_RE = new RegExp(`\\d{1,4}${ID_WS}{0,2}[A-Za-z]+${ID_WS}{1,3}\\d`, 'y'); // "8 Day 3": the word belongs to the 3
function trimIdentifierSpan(text, [start, end], labelled) {
  const groups = [...text.slice(start, end).matchAll(/\d+/g)].map((m) => [start + m.index, start + m.index + m[0].length]);
  if (groups.length < 2) return [start, end];
  const matchesAt = (re, at) => {
    re.lastIndex = at;
    return re.test(text);
  };
  let digits = 0;
  for (let i = 0; i < groups.length - 1; i += 1) {
    digits += groups[i][1] - groups[i][0];
    const next = groups[i + 1][0];
    if (digits < 6 || !isDoseAt(text, next)) continue;
    const amount = matchesAt(ID_AMOUNT_AT_RE, next);
    if (digits === 6 && !(i === 0 && amount && /\s/.test(text[groups[i][1]]))) continue;
    if (!amount && matchesAt(ID_COUNT_LABEL_AT_RE, next)) continue;
    return [start, groups[i][1]];
  }
  // "vitamin D 1000 500 mg": a lone letter, a strength and an amount, all with plain spaces, is a medicine.
  if (!labelled && groups.length === 2 && ID_MEDICINE_RE.test(text.slice(start, end + 20))) return null;
  return [start, end];
}
const CELL_TAG_RE = /<\/?t[dh](?![A-Za-z0-9])/i;
function identifierSpans(c, view, original = view.text) {
  const { map } = view;
  // A name may run over table cells ("<td>Jane</td><td>Citizen</td>"), a number may not: the next cell can be a dose.
  const text = view.decoded && CELL_TAG_RE.test(original) ? view.text.replaceAll('\t', '\f') : view.text;
  if (c.knownOnly) return { bare: findSpans(c.umrnRe, text), labelled: c.labelledUmrnRe ? findSpans(c.labelledUmrnRe, text) : [] };
  // A view may have turned the hyphen of an invoice or part number into a space ("INV-M1670-032"); it is still one id.
  const split = findSpans(ID_SPLIT_BARE_RE, text).filter(([st]) => {
    if (!/[A-Z]/.test(text[st])) return false; // capitals only; the flag is there for the dose units ("5 MG")
    const at = map ? map[st] : st;
    return !(original[at - 1] === '-' && /[0-9A-Za-z]/.test(original[at - 2] ?? ''));
  });
  const trimAll = (spans, labelled) => spans.map((sp) => trimIdentifierSpan(text, sp, labelled)).filter(Boolean);
  const known = c.labelledUmrnRe ? findSpans(c.labelledUmrnRe, text) : [];
  return {
    bare: [...findSpans(c.umrnRe, text), ...trimAll(split, false)],
    labelled: [...(view.decoded ? known.filter((sp) => !isDoseInNextCell(text, sp)) : known), ...trimAll(findSpans(ID_SPLIT_LABELLED_RE, text).filter((sp) => !isDoseInNextCell(text, sp)), true)],
  };
}

// Web text hides a name or number from the patterns: "Jane&nbsp;Citizen", "G&#49;234567", "Jane%20Citizen", tags around
// the words, full-width digits. This view reads it the way a person would, keeping both ends of every character so a
// mask covers the whole code.
const WEB_TOKEN_RE =
  /&(?:#\d{1,7}|#[xX][0-9A-Fa-f]{1,6}|[A-Za-z]{2,8});|%[cC]2%[aA]0|%[0-7][0-9A-Fa-f]|<\/?[A-Za-z][^<>]{0,300}>|[\uff01-\uff5e]|\+/g;
const WEB_NAMED = { nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '-', mdash: '-', minus: '-', hyphen: '-', shy: '', zwnj: '', zwj: '' };
const WEB_INLINE_TAG_RE = /^<\/?(?:a|abbr|b|bdi|bdo|big|code|em|font|i|ins|kbd|mark|s|small|span|strong|sub|sup|tt|u|wbr)(?![A-Za-z0-9])/i;
const WEB_CELL_TAG_RE = /^<\/?t[dh](?![A-Za-z0-9])/i;
const WEB_ACCENT_RE = /^([A-Za-z])(?:acute|grave|uml|circ|tilde|cedil|ring|caron|slash)$/;
function decodeWebToken(token, text, at) {
  const first = token[0];
  if (first === '<') return WEB_INLINE_TAG_RE.test(token) ? '' : WEB_CELL_TAG_RE.test(token) ? '\t' : '\n';
  if (first === '+') {
    // A plus is a space only inside a web address or form text ("name=Jane+Citizen").
    return text.slice(Math.max(0, at - 60), at).includes('=') && isAsciiLetter(text.charCodeAt(at - 1)) && isAsciiLetter(text.charCodeAt(at + 1)) ? ' ' : null;
  }
  if (first === '%') return token.length > 3 ? ' ' : String.fromCharCode(parseInt(token.slice(1), 16));
  if (first !== '&') return String.fromCharCode(token.charCodeAt(0) - 0xfee0);
  const body = token.slice(1, -1);
  // An accented letter's web name (&Eacute;) is read as the plain letter.
  if (body[0] !== '#') return (Object.hasOwn(WEB_NAMED, body.toLowerCase()) ? WEB_NAMED[body.toLowerCase()] : null) ?? WEB_ACCENT_RE.exec(body)?.[1] ?? null;
  const code = /^#x/i.test(body) ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
  if (!(code > 0 && code < 0xffff) || (code >= 0xd800 && code <= 0xdfff)) return null;
  const ch = String.fromCharCode(code);
  return PAPERCLIP_ZERO_WIDTH_RE.test(ch) || code === 0xad ? '' : ch;
}
function webTextView(text) {
  if (!/[&%<\uff01-\uff5e]/.test(text) && !(text.includes('+') && text.includes('='))) return null;
  const chars = [];
  const map = [];
  const ends = [];
  const add = (str, from, to) => {
    for (const ch of str) {
      chars.push(ch === '_' ? ' ' : ch);
      map.push(from);
      ends.push(to);
    }
  };
  let changed = false;
  let cursor = 0;
  const copy = (to) => {
    for (; cursor < to; cursor += 1) {
      chars.push(text[cursor] === '_' ? ' ' : text[cursor]);
      map.push(cursor);
      ends.push(cursor + 1);
    }
  };
  WEB_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = WEB_TOKEN_RE.exec(text)) !== null) {
    const plain = decodeWebToken(m[0], text, m.index);
    if (plain === null) continue;
    copy(m.index);
    add(plain, m.index, m.index + m[0].length);
    cursor = m.index + m[0].length;
    changed = true;
  }
  if (!changed) return null;
  copy(text.length);
  return { text: chars.join(''), map, ends, decoded: true };
}

// Characters that don't show split a name or number too: soft hyphens, zero-width characters, and the empty bytes left
// when two-byte text (UTF-16) is read one byte at a time. This view takes them out first, then reads the rest as web text.
const HIDDEN_CHAR_RE = /[\0\u00ad\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/;
function hiddenTextView(text) {
  if (!HIDDEN_CHAR_RE.test(text)) return null;
  const chars = [];
  const at = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code === 0 || code === 0xad || code >= 0x200b) && HIDDEN_CHAR_RE.test(text[i])) continue;
    chars.push(text[i]);
    at.push(i);
  }
  const plain = chars.join('');
  const web = webTextView(plain);
  if (!web) return { text: plain.replaceAll('_', ' '), map: at, decoded: true };
  return { text: web.text, map: web.map.map((i) => at[i]), ends: web.ends.map((i) => at[i - 1] + 1), decoded: true };
}

// Lower-case names after a mail or record label ("Fwd: Re: jane citizen", "From: jane citizen <...>").
const PP_LOWER_WORD = "[a-z][a-z\u00df-\u00ff'’-]{1,24}";
// Later words may carry Latin accents or a capital ("patient: jane García"), so the label rule matches what the
// older store_send patterns caught (josh, 19 Dec 2026 core filter). The first word stays lower-case.
const PP_LATER_WORD = "[a-zA-Z\u00c0-\u00ff][a-z\u00df-\u00ff'’-]{1,24}";
// The hyphen in the software term is not a record label separator. Keep scanning the remaining text.
const PAPERCLIP_LOWER_LABEL_RE = new RegExp(
  `\\b(?!client-side rendering(?:[ \\t]|$))(?:${['Re', 'Fwd', 'Fw', 'From', 'To', 'Dear', 'Attn', 'Patient', 'Pt', 'Client', 'Name', 'Patient name', 'Surname'].map(ciPhrase).join('|')})\\s*[:#-]+[ \\t]*(${PP_LOWER_WORD}(?:[ \\t]+${PP_LATER_WORD}){1,2})(?![A-Za-z\\u00c0-\\u00ff])`,
  'g',
);
function paperclipLowerLabelSpans(text) {
  const spans = [];
  PAPERCLIP_LOWER_LABEL_RE.lastIndex = 0;
  let m;
  while ((m = PAPERCLIP_LOWER_LABEL_RE.exec(text)) !== null) {
    const words = m[1].split(/[ \t]+/);
    // Only two leading words that are neither stoplisted nor identifier labels count as a name.
    const lead = words.slice(0, 2);
    if (lead.every((w) => !isPaperclipStopword(w) && !/^(?:u?mrn|urn|dob)$/i.test(w))) {
      const start = m.index + m[0].length - m[1].length;
      spans.push([start, start + m[1].length]);
    }
  }
  return spans;
}

// Josh's product words (30 Dec 2026). A field labelled as a name ("Surname: Code") still counts them as a name.
const PRODUCT_NAME_WORDS = new Set('Code Colab Pro Worker Hub Daily Switchboard Telegram Cloud Local Bot Copilot PsychSift Docling Zotero Gateway Desktop CLI Edge Estate Proxy Sidecar Runner Pipeline Library Server Portal Broker Notary Sweeper Watchdog Vault Drive Gmail Docs Sheets Wrangler Workers Fly Nous Ollama MiniMax Perplexity Firecrawl Composio Todoist Wispr Plaud Obsidian'.toLowerCase().split(' '));
const LABELLED_NAME_START_RE = /^[\s"'(]*(?:patient(?:[ _-]?name)?|surname|family[ _-]?name|last[ _-]?name|given[ _-]?names?|first[ _-]?name|full[ _-]?name|name)[ \t]*[:=]/i;
function isPaperclipStopword(word) {
  const w = word.toLowerCase().replace(/['’]s?$/, '');
  // Plurals of stoplisted words ("Drafts", "Reviews") are stoplisted too.
  return PAPERCLIP_NAME_STOPLIST.has(w) || (w.length > 3 && w.endsWith('s') && PAPERCLIP_NAME_STOPLIST.has(w.slice(0, -1)));
}

// A medicine beside a patient number is not a name, so it is cut from the masked part ("Jane Citizen A1234567 Lithium Carbonate"). Blocking is unchanged.
// Endings are ones that people's names do not have; add a word only if it cannot be a surname.
const MEDICINE_WORDS = new Set(
  (
    'Lithium Sodium Potassium Magnesium Calcium Ferrous Vitamin Folic Paracetamol Melatonin Metformin Thiamine Clonidine Benztropine Benzatropine Naltrexone ' +
    'Carbonate Valproate Decanoate Palmitate Pamoate Embonate Acetate Hydrochloride Sulfate Sulphate Phosphate Citrate Tartrate Maleate Mesilate Succinate Fumarate Bromide Chloride ' +
    'Seroquel Efexor Epilim Invega Risperdal Zyprexa Clopixol Fluanxol Quilonum Haldol Lithicarb Tegretol Lamictal Valium Ativan Serenace Largactil Modecate Abilify'
  )
    .toLowerCase()
    .split(' '),
);
const MEDICINE_ENDING_RE = /^[a-z]{2,}(?:(?:z|ti|n)apine|zepine|(?:per|as)idone|peridol|prazole|azepam|azolam|xetine|triptyline|ipramine|alopram|faxine|thixol|phenazine|promazine|gabalin|trigine|phenidate|amfetamine|amphetamine|zodone|barbital|barbitone|morphine|norphine|codone|(?:i|xa)cillin|mycin|vastatin|nystatin|sartan|gliptin|gliflozin|glutide|pezil|stigmine|naloxone|profen|codeine|setron|semide|thiazide)$/;
function isMedicineWord(word) {
  const w = word.toLowerCase();
  return MEDICINE_WORDS.has(w) || MEDICINE_ENDING_RE.test(w);
}
// These words can also be surnames ("Jane Im"), so they count only in place: a product word straight after a medicine
// ("Epilim Chrono"), a unit after a short figure ("450 MG"), a route or frequency after a figure and unit ("5 mg IM", but not "5 mg Im Jane").
const PRODUCT_WORD_RE = /^(?:chrono|consta|maintena|sustenna|trinza|hafyera|relprevv|acuphase|depot|xr)$/i;
const DOSE_UNIT_WORD_RE = /^(?:mg|mcg|ml|iu)$/i;
const DOSE_ROUTE_WORD_RE = /^(?:im|iv|po|sc|sl|pr|prn|bd|tds|qid|nocte|mane|stat)$/i;
const SHORT_FIGURE_BEFORE_RE = /(?:^|[^A-Za-z0-9-])\d{1,4}(?:[ ,]\d{3})?(?:\.\d+)?[ \t]*$/;
const DOSE_BEFORE_RE = /(?:^|[^A-Za-z0-9-])\d{1,4}(?:[ ,]\d{3})?(?:\.\d+)?[ \t]*(?:mg|mcg|micrograms?|ug|ng|g|ml|mmol|units?|iu)[ \t]+(?:(?:im|iv|po|sc|sl|pr|prn|bd|tds|qid|nocte|mane|stat)[ \t]+)*$/i;
function medicineFlags(text, offset, words) {
  const flags = [];
  words.forEach((m, i) => {
    const before = () => text.slice(Math.max(0, offset + m.index - 40), offset + m.index);
    flags.push(
      isMedicineWord(m[0]) ||
        (PRODUCT_WORD_RE.test(m[0]) && i > 0 && flags[i - 1]) ||
        (DOSE_UNIT_WORD_RE.test(m[0]) && SHORT_FIGURE_BEFORE_RE.test(before())) ||
        (DOSE_ROUTE_WORD_RE.test(m[0]) && !/^[A-Z][a-z]/.test(m[0]) && DOSE_BEFORE_RE.test(before())),
    );
  });
  return flags;
}
function withoutMedicines(text, spans) {
  const out = [];
  for (const [start, end, done] of spans) {
    if (done) {
      out.push([start, end, done]);
      continue;
    }
    const part = text.slice(start, end);
    // Medicine names, units and routes all require consecutive letters.
    // Avoid materialising tens of thousands of isolated initials.
    if (!/[A-Za-z\u00c0-\u024f]{2}/.test(part)) {
      out.push([start, end]);
      continue;
    }
    const words = [...part.matchAll(/[A-Za-z\u00c0-\u024f][A-Za-z\u00c0-\u024f'’]*/g)];
    const medicine = medicineFlags(text, start, words);
    if (!medicine.includes(true)) {
      out.push([start, end]);
      continue;
    }
    // Every other word of the span stays masked, whatever it is ("Jane May Lithium" masks "Jane May").
    for (let i = 0; i < words.length; i += 1) {
      if (medicine[i]) continue;
      const first = i;
      while (i + 1 < words.length && !medicine[i + 1]) i += 1;
      const run = words.slice(first, i + 1);
      if (first === 0 && run.every((m) => READ_LABEL_WORDS.has(m[0].toLowerCase()) && !/^to$/i.test(m[0]))) continue; // only "Re:"; To is also a surname
      out.push([
        first === 0 ? start : start + words[first].index,
        i === words.length - 1 ? end : start + words[i].index + words[i][0].length,
      ]);
    }
  }
  return out;
}

// A number straight after an identifier that is really a dose ("MRN 1234567 5 mg") is cut from the masked part, as
// long as at least five digits of the identifier stay masked. It changes only what is masked, never whether text is blocked.
const DOSE_AFTER_RE = /^(?:[ ,]000)?(?:[.,]\d+)?[ \t\u00a0]*(?:mg|mcg|micrograms?|[\u00b5\u03bc]g|ug|nanograms?|ng|k?g|grams?|ml|mmol|mega[ ]?units?|million|units?|iu|x[ ]?\d+(?:\.\d+)?[ ]?m?c?g)(?![A-Za-z])/i;
const DOSE_TAIL_RE = /[ \t\u00a0]+(?:[-\u2013][ \t\u00a0]+)?\d{1,4}(?:[ ,]000)?$/;
// "123456 7 500 units" could be 7 500 units or the end of the number and 500 units. Mask it all, so that
// part of a figure never stands as if it were the dose.
const UNITS_REST_RE = /^[ ,\u00a0]\d{3}[ \t\u00a0]*(?:units?|iu)(?![A-Za-z])/i;
const UNCLEAR_TAIL_RE = /(?:^|\D)\d{1,3}[ \t\u00a0]+(?!000)\d{3}$/;
// What the filter could still leave was part of a dose: "MRN 1234567 5-10 mg" lost only the "5", and "-10 mg" stood as if it
// were the dose. The last figure of a masked part may belong to a dose once five digits stand before it. If the text then
// carries that figure on (2.5, 1/2, 5-10 mg, 5 to 10 mg), nobody can say where the number ends, so the whole dose is masked.
const CUT_WS = '(?:[ \\t\\r\\n\\u00a0\\u2000-\\u200d\\u202f\\u2060\\u3000\\ufeff]|&nbsp;){0,4}';
const CUT_UNIT = '(?:(?:m?c?gs?|kgs?|[\\u00b5\\u03bc\\u039c]gs?|ug|ng|(?:micro|milli|nano)?grams?|m?ls?|m?mol|mega ?units?|million|units?|iu|tab(?:let)?s?|cap(?:sule)?s?|puffs?|drops?|sprays?|patch(?:es)?|amp(?:oule)?s?|vials?|sachets?|doses?)(?![A-Za-z])|%)';
const CUT_ONE_WORD = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|half|quarter)(?![A-Za-z])';
// A figure in words is taken to its end: "twenty five", "one hundred and twenty".
const CUT_MORE_WORDS = `(?:(?:[ \\t\\u00a0-]{1,3}(?:and[ \\t\\u00a0]{1,3})?)${CUT_ONE_WORD})*`;
const CUT_WORD = `(?:${CUT_ONE_WORD}${CUT_MORE_WORDS})`;
const CUT_BRACKET = `[([{]${CUT_WS}(?:(?:max(?:imum)?\\.?|up|to|or)(?![A-Za-z])${CUT_WS}){0,2}(?:\\d+(?:[.,/]\\d+)?|${CUT_WORD})(?:${CUT_WS}(?:[-\\u2013]|to)${CUT_WS}\\d+(?:[.,/]\\d+)?)?(?:${CUT_WS}${CUT_UNIT})?${CUT_WS}[)\\]}]`;
const CUT_RATIO = `(?:${CUT_WS}(?::|in)${CUT_WS}\\d{1,3}[ ,]?000(?!\\d)(?:${CUT_WS}\\d+(?:[.,]\\d+)?(?=${CUT_WS}(?:[-\\u2013]|to|or|${CUT_UNIT})))?)`;
const CUT_REST = `(?:${CUT_RATIO}|[ ,'\\u2019\\u00a0]\\d{3}(?!\\d)|[|^]\\d+|[\\u00b2\\u00b3\\u00b9\\u2070-\\u2079]+|${CUT_WS}(?:hundred|thousand|million)(?![A-Za-z])${CUT_MORE_WORDS}|${CUT_WS}${CUT_BRACKET}|[ \\u00a0]?[.,/:\\u00b7\\u2044]\\d+|${CUT_WS}(?:[\\u00bc-\\u00be\\u2150-\\u215e]|\\d+[/\\u2044]\\d+|&frac(?:12|14|34);))*`;
const CUT_FIGURE = '(?:\\d+|[.,\\u00b7]\\d+|[\\u00bc-\\u00be\\u2150-\\u215e]|' + CUT_WORD + ')';
const CUT_JOIN = `(?:(?:[-/+&~>x*._\\u00b1\\u00d7\\u2010-\\u2015\\u2026\\u2192\\u2212\\u2044]{1,3}|&(?:[nm]dash|rarr|amp|#821[12]|#x201[34]);|(?:,${CUT_WS})?(?:(?:to|or|and|vs|versus|then|up|down|by|of|plus|until|till|through|going|point|dot|decimal|possibly|maybe|perhaps|even|about|around|approx(?:imately)?|a(?=${CUT_WS}(?:max|half|quarter))|max(?:imum)?|increas(?:e|ed|ing)|reduc(?:e|ed|ing)|decreas(?:e|ed|ing)|titrat(?:e|ed|ing))(?![A-Za-z])${CUT_WS}){1,5}|[,;](?=${CUT_WS}${CUT_FIGURE}${CUT_REST}${CUT_WS}(?:[-,;/x+\\u00d7\\u2013]|to|or|and|then|${CUT_UNIT})))${CUT_WS}){1,3}`;
const CUT_DOSE_RE = new RegExp(`^\\d*${CUT_REST}(?:(?:${CUT_WS}${CUT_UNIT})?${CUT_WS}${CUT_JOIN}${CUT_FIGURE}${CUT_REST})*`, 'i');
const CUT_GROUP_RE = /^[ ,\u00a0](?!000)\d{3}(?!\d)/;
const CUT_UNIT_RE = new RegExp(`^${CUT_WS}${CUT_UNIT}(?: ?/ ?(?:\\d{1,3} ?)?(?:kgs?|m2|m\\u00b2|ml|l|h|hr|hour|day|d|min|dose|tab)(?![A-Za-z0-9])){0,2}`, 'i');
// "MRN 123 456 7, 10 mg" and "| 123 456 7|10 mg": here the last figure is the end of the number, and the dose stands apart.
const APART_RE = new RegExp(`^(?:${CUT_WS};|\\||${CUT_WS},(?=[ \\t\\r\\n\\u00a0])${CUT_WS}\\d+(?:[.,]\\d+)?${CUT_WS}${CUT_UNIT})`, 'i');
const LAST_FIGURE_RE = /(?:^|\D)(\d+)$/;
// How much of `after`, the text straight after a masked number, is the rest of a dose ("-10 mg", " mg", ".5 mg"); 0 if none.
export function restOfDose(after, size = 120) {
  const part = after.slice(0, size);
  const cut = CUT_DOSE_RE.exec(part)[0].length;
  const unit = CUT_UNIT_RE.exec(part.slice(cut));
  if (cut + (unit?.[0].length ?? 0) > size - 60 && size < after.length) return restOfDose(after, size * 4);
  // Without a unit at its end, only what is tied to the masked figure counts: " mg x 2", "/2", "e3".
  const first = CUT_UNIT_RE.exec(part);
  if (!unit && first) return Math.max(cut, first[0].length);
  return unit ? cut + unit[0].length : /^(?:[./\u00b7\u2044]\d|[\u00bc-\u00be\u2150-\u215e])/.test(part) ? cut : 0;
}
function pastCutDose(text, start, end, taken = 0, size = 120) {
  const value = text.slice(start, end);
  const last = LAST_FIGURE_RE.exec(value);
  if (!last) return end;
  const from = end + taken; // taken: a part of the dose that is masked already
  const after = text.slice(from, from + size);
  const before = value.slice(0, value.length - last[1].length).replace(/\D/g, '').length;
  const whole = before < 5;
  // "123456 78 500 mg": more likely two groups of the number and then the dose.
  if (!taken && CUT_GROUP_RE.test(after) && last[1].length > 1 && (before < 7 || last[1].length > 3)) return end;
  if (before < 7 && APART_RE.test(after) && !/\d{5}\D*$/.test(value.slice(0, value.length - last[1].length))) return from;
  // The figure is needed for the number itself, so it is no dose. Only "1234567.5 mg" is still unclear.
  const cut = whole ? (/^[.\u00b7]\d+/.exec(after)?.[0] ?? '') : CUT_DOSE_RE.exec(after)[0];
  if (!cut) return from;
  const unit = CUT_UNIT_RE.exec(after.slice(cut.length));
  // Near the end of the part looked at, read on: a figure must not be cut in half there.
  if (cut.length + (unit?.[0].length ?? 0) > size - 60 && from + size < text.length) return pastCutDose(text, start, end, taken, size * 4);
  return whole && !unit ? from : from + cut.length + (unit ? unit[0].length : 0);
}
// cutDoses leaves part of a dose as before 23 Dec 2026, so that what was refused then is still refused.
function withoutDoses(text, spans, cutDoses = false) {
  const pastDose = cutDoses ? (_text, _start, end, taken = 0) => end + taken : pastCutDose;
  return spans.map(([start, end, done]) => {
    if (done) return [start, end];
    const after = text.slice(end, end + 40);
    const value = text.slice(start, end);
    const tail = DOSE_AFTER_RE.test(after) && !UNCLEAR_TAIL_RE.test(value) ? DOSE_TAIL_RE.exec(value) : null;
    if (tail && value.slice(0, tail.index).replace(/\D/g, '').length >= 5) return [start, pastDose(text, start, start + tail.index)];
    const rest = /(?:^|\D)\d{1,3}$/.test(value) ? UNITS_REST_RE.exec(after) : null;
    return [start, pastDose(text, start, end, rest ? rest[0].length : 0)];
  });
}

function paperclipNameSpans(text) {
  const spans = [];
  for (const rx of PAPERCLIP_NAME_PATTERNS) pushAll(spans, findSpans(rx, text));
  pushAll(spans, capWordBeforeDobSpans(text));
  for (const [start, end] of findSpans(PAPERCLIP_CAP_RUN_RE, text)) {
    // e. two or more capitalised words, not all stoplisted
    const words = text.slice(start, end).match(PAPERCLIP_WORD_RE) || [];
    if (words.some((w) => !isPaperclipStopword(w))) {
      spans.push([start, end]);
    }
  }
  for (const [start, end] of findSpans(PAPERCLIP_CAPS_RUN_RE, text)) {
    // f. two or more ALL-CAPS words, not all stoplisted
    const words = text.slice(start, end).match(PAPERCLIP_CAPS_WORD_RE) || [];
    if (words.some((w) => !isPaperclipStopword(w))) {
      spans.push([start, end]);
    }
  }
  return spans;
}

// A labelled UMRN/MRN/URN directly after two name-like words ("jane citizen umrn a1234567", "J. Citizen UMRN A1234567",
// "jane citizen | mrn: 1234567" from an object's sibling fields) is a name next to a hospital number whatever the case,
// so it stays blocked on the Paperclip and store_send routes (review fix, JOSA-953 c). Stoplisted words never count, and
// the pair must open the text or follow a separator.
const NB_WORD = "[A-Za-z\u00c0-\u024f][A-Za-z\u00c0-\u024f'’-]{1,24}";
const NB_SP = '[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u3000]';
const NAME_BEFORE_LABEL_RE = new RegExp(`[\\n|,;:(\\[]${NB_SP}*(?:([A-Za-z])\\.${NB_SP}*(${NB_WORD})|(${NB_WORD})${NB_SP}+(${NB_WORD}))${NB_SP}*[,;|:(/."'>-]*${NB_SP}*$`);
function labelledUmrnAfterNameSpans(text, labelledSpans) {
  const out = [];
  for (const [st, en] of labelledSpans) {
    // The pair must open the text or follow a separator, so "word word UMRN 1234567" mid-sentence is not a name.
    const from = Math.max(0, st - 60);
    const m = NAME_BEFORE_LABEL_RE.exec((from === 0 ? '\n' : '\u0001') + text.slice(from, st));
    if (!m) continue;
    const words = m[1] ? [m[2]] : [m[3], m[4]];
    // Two words count as a name when both start in the same case ("jane citizen", "Jane Citizen"); a mixed pair such
    // as "Ticket mentions" is ordinary prose.
    if (!m[1] && /[A-Z]/.test(m[3][0]) !== /[A-Z]/.test(m[4][0])) continue;
    if (words.every((w) => !isPaperclipStopword(w) && !/^(?:u?mrn|urn|dob)$/i.test(w))) out.push([st, en]);
  }
  return out;
}

const READ_LABEL_WORDS = new Set(
  [...PP_TITLES, ...PP_LABELS.flatMap((l) => l.split(' ')), 'Fwd', 'Fw', 'From', 'To', 'Attn'].map((w) => w.toLowerCase()),
);

// Broad name spans for the read tier: the Paperclip patterns, minus spans whose only words (after title and label
// words) are stoplisted, so "RE: Voluntary referral, UMRN A1234567" (no name) still shows its UMRN.
function readWideNameSpans(text, { broad, lower }) {
  const out = [];
  for (const [start, end] of [...broad, ...lower]) {
    const span = text.slice(start, end);
    const labelled = LABELLED_NAME_START_RE.test(span);
    const words = (span.match(/[A-Za-z][A-Za-z'’-]*/g) || []).filter((w) => !READ_LABEL_WORDS.has(w.toLowerCase()));
    if (words.some((w) => (!isPaperclipStopword(w) || (labelled && PRODUCT_NAME_WORDS.has(w.toLowerCase()))) && !/^(?:u?mrn|urn|dob)$/i.test(w))) out.push([start, end]);
  }
  return out;
}

function normalizeTier(tier) {
  if (tier === 'read') return 'read';
  // 'paperclip' is an older alias for the same tier (PR 278); both mean the Paperclip write filter.
  if (tier === PAPERCLIP_WRITE_TIER || tier === 'paperclip') return PAPERCLIP_WRITE_TIER;
  return 'store_send';
}

function resolveSwitchState(switchName) {
  // The secret check (outbound_secret_filter) is a hard line: it is always on and no switch or caller turns it off.
  return { patient: switchName ? isFilterEnabled(switchName) : true, secret: true };
}

function evaluateText(text, tier, spec, { switchName, switchState } = {}) {
  const normalizedTier = normalizeTier(tier);
  const resolvedSpec = isValidPatientSpec(spec) ? spec : loadPatientSpec();
  const c = compileSpec(resolvedSpec);
  const reasons = [];
  const spans = [];

  if (typeof text !== 'string' || !text) {
    return {
      blocked: false,
      tier: normalizedTier,
      reasons,
      spans,
      s1aCalibrated: c.s1aCalibrated,
      degraded: Boolean(resolvedSpec.degraded),
    };
  }

  // Optional switchName lets callers gate patient-detail checks via the switch file while keeping defaults unchanged.
  // switchState.secret is ignored: secrets, card, bank and ID numbers are always checked (hard line).
  const state = switchState ?? resolveSwitchState(switchName);
  const patientCheckEnabled = state.patient !== false;
  // Josh, 19 Dec 2026 13:51 AWST: 'store_send' is the core filter unless HARDSTOPS_STRICT=1 (then the older store_send patterns).
  const legacyStoreSend = normalizedTier === 'store_send' && coreFilterStrict();
  const coreTier = normalizedTier !== 'read';
  // Reuse only within this evaluation. Identifier offsets depend on the original
  // view and its decoding map. Name patterns depend only on the resulting text.
  let views = null;
  let nameCache;
  function namesFor(value) {
    const cache = nameCache ??= new Map();
    if (!cache.has(value)) cache.set(value, {
      broad: paperclipNameSpans(value),
      lower: paperclipLowerLabelSpans(value),
    });
    return cache.get(value);
  }
  function scanViews() {
    return views ??= paperclipViews(text, c.knownOnly).map(view => ({
      ...view, ids: identifierSpans(c, view, text),
    }));
  }
  const mayHoldNumber = SIX_DIGITS_RE.test(text);
  if (patientCheckEnabled && mayHoldNumber && (normalizedTier === PAPERCLIP_WRITE_TIER || (normalizedTier === 'store_send' && !legacyStoreSend))) {
    // A bare identifier is allowed; an identifier with digits near a likely person name is not. This also covers
    // everything the read tier blocks, so it never allows what the read tier would refuse.
    const prox = [];
    for (const view of scanViews()) {
      const vt = view.text;
      const ids = view.ids;
      const umrnSpans = [...ids.bare, ...ids.labelled];
      if (!umrnSpans.length) continue;
      // Next to a broad (unlabelled) name guess, a bare id that starts with a lower-case hex letter (a-f) is skipped:
      // a short commit or object id such as "d6628497" near two capitalised words is not a UMRN. Next to a labelled
      // patient name any id still counts (josh, 19 Dec 2026 core filter).
      const broadUmrns = [
        ...ids.bare.filter(([st]) => !/[a-f]/.test(vt[st])),
        ...ids.labelled,
      ];
      const readNames = findSpans(c.patientNameRe, vt);
      const { broad, lower } = namesFor(vt);
      pushAll(prox, mapViewSpans([
        ...findProximitySpans(umrnSpans, readNames, c.proximityChars),
        ...findProximitySpans(broadUmrns, broad, PAPERCLIP_PROXIMITY_CHARS),
        ...findProximitySpans(umrnSpans, lower, PAPERCLIP_PROXIMITY_CHARS),
        ...labelledUmrnAfterNameSpans(vt, ids.labelled),
      ], view, text.length));
    }
    if (prox.length) {
      reasons.push(PAPERCLIP_REASON);
      pushAll(spans, withoutMedicines(text, prox));
    }
  }

  // store_send keeps inheriting the read-tier name+UMRN check in both modes, so the shared filter never allows what main blocked.
  const runRead = patientCheckEnabled && mayHoldNumber && (normalizedTier === 'read' || (normalizedTier === 'store_send' && c.inheritsReadTier));
  if (runRead) {
    // The views come first: web text can hold a number the raw text does not show.
    const viewIds = scanViews().map(view => view.ids);
    const umrnSpans = [...viewIds[0].bare, ...viewIds[0].labelled];
    const found = c.knownOnly ? viewIds.slice(0, 1) : viewIds;
    if (found.some((ids) => ids.bare.length || ids.labelled.length)) {
      if (!c.requireBothInReadTier) {
        reasons.push('read_umrn_and_name');
        found.forEach((ids, i) => pushAll(spans, mapViewSpans([...ids.bare, ...ids.labelled], views[i], text.length)));
      } else {
        const nameSpans = findSpans(c.patientNameRe, text);
        // Owner's rule (10 Dec 2026): a UMRN/MRN next to a likely patient name is masked, labelled or not. The
        // labelled-name pattern misses a plain "Jane Citizen A1234567" mail subject, so the Paperclip tier's broad
        // name detection is used too (same 200-char window), over its normalised views. A bare letter+7-digit id
        // counts only with an upper-case start (lower-case hex such as a short git commit id is not a UMRN); a
        // labelled UMRN/MRN/URN counts in any case. A bare UMRN with no likely name nearby still shows.
        const prox = [...findProximitySpans(umrnSpans, nameSpans, c.proximityChars)];
        for (const [i, view] of views.entries()) {
          const vt = view.text;
          const viewUmrns = [
            ...viewIds[i].bare.filter(([st]) => /[A-Z]/.test(vt[st])),
            ...viewIds[i].labelled,
          ];
          if (!viewUmrns.length) continue;
          pushAll(prox, mapViewSpans(findProximitySpans(viewUmrns, readWideNameSpans(vt, namesFor(vt)), PAPERCLIP_PROXIMITY_CHARS), view, text.length));
        }
        if (prox.length) {
          reasons.push('read_umrn_and_name');
          pushAll(spans, withoutMedicines(text, prox));
        }
      }
    }
  }

  const notices = [];
  const noticeSpans = [];
  if (coreTier) {
    for (const [reason, found] of Object.entries(findCoreSpans(text, c.knownOnly))) {
      if (NOTICE_REASONS.has(reason)) {
        notices.push(reason);
        pushAll(noticeSpans, found);
        // A Medicare number beside a likely person name identifies a patient, so it blocks like a UMRN beside a name.
        if (reason === CORE_REASONS.medicare && patientCheckEnabled) {
          const { broad, lower } = namesFor(text);
          const names = [...findSpans(c.patientNameRe, text), ...readWideNameSpans(text, { broad, lower })];
          const near = findProximitySpans(found, names, PAPERCLIP_PROXIMITY_CHARS);
          if (near.length) {
            reasons.push(MEDICARE_NAME_REASON);
            pushAll(spans, near);
          }
        }
        reasons.push(reason);
        continue;
      }
      reasons.push(reason);
      pushAll(spans, found);
    }
  }

  if (patientCheckEnabled && legacyStoreSend) {
    for (const pat of c.patterns) {
      if (pat.keywordRe && !pat.keywordRe.test(text)) continue;
      const found = findSpans(pat.re, text);
      if (found.length) {
        reasons.push(pat.id);
        pushAll(spans, found);
      }
    }
    for (const rule of c.cooccurrenceRules) {
      const aSpans = findSpans(rule.aRe, text);
      if (!aSpans.length) continue;
      const bSpans = findSpans(rule.bRe, text);
      const prox = findProximitySpans(aSpans, bSpans, rule.proximityChars);
      if (prox.length) {
        reasons.push(rule.id);
        pushAll(spans, prox);
      }
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  return {
    blocked: uniqueReasons.length > 0,
    tier: normalizedTier,
    reasons: uniqueReasons,
    notices: [...new Set(notices)],
    noticeSpans,
    // maskNotices masks these two apart, so a dose after a lone number still shows; everywhere else they are one list.
    patientSpans: noticeSpans.length ? withoutDoses(text, spans, c.cutDoses) : undefined,
    spans: withoutDoses(text, [...spans, ...noticeSpans], c.cutDoses),
    s1aCalibrated: c.s1aCalibrated,
    degraded: Boolean(resolvedSpec.degraded),
  };
}

export function checkPatientData(text, { tier = 'store_send', spec, sourcePath, switchName, switchState } = {}) {
  const resolvedSpec = isValidPatientSpec(spec) ? spec : loadPatientSpec();
  const normalizedTier = normalizeTier(tier);
  const fixture = normalizedTier !== 'paperclip_write' && isSyntheticFixturePath(sourcePath, resolvedSpec);
  const res = evaluateText(fixture ? '' : text, normalizedTier, resolvedSpec, { switchName, switchState });
  return {
    blocked: res.blocked,
    tier: res.tier,
    reasons: res.reasons,
    notices: res.notices || [],
    s1aCalibrated: res.s1aCalibrated,
    degraded: res.degraded,
  };
}

function mergeSpans(spans) {
  if (!spans.length) return [];
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur[0] <= prev[1]) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push(cur.slice());
    }
  }
  return merged;
}

export function redactPatientData(
  text,
  { tier = 'store_send', spec, replacement = '[PATIENT_REDACTED]', switchName, switchState, maskNotices = false } = {},
) {
  if (typeof text !== 'string' || !text) {
    return { text: typeof text === 'string' ? text : '', redacted: false, reasons: [] };
  }
  const res = evaluateText(text, tier, spec, { switchName, switchState });
  // maskNotices (30 Dec 2026): a route that masks and passes (cloud mail) still hides a card, bank, tax file, passport
  // or Medicare number on its own.
  const spans = maskNotices && res.patientSpans ? [...res.patientSpans, ...res.noticeSpans] : res.spans;
  if (!spans.length) {
    return { text, redacted: false, reasons: [] };
  }
  const merged = mergeSpans(spans);
  let out = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    out += text.slice(cursor, start) + replacement;
    cursor = end;
  }
  out += text.slice(cursor);
  return { text: out, redacted: true, reasons: res.reasons };
}

// Whole-number fields (`{ mrn: 1234567 }`) are read as text so a numeric UMRN/MRN cannot skip the check.
function asLeafText(value) {
  if (typeof value === 'string') return value;
  if ((typeof value === 'number' && Number.isInteger(value)) || typeof value === 'bigint') return String(value);
  return null;
}

// Everything under a too-deep value as plain text, walked with an explicit stack (no recursion). Every leaf is read.
function deepLeafText(value, info = {}) {
  const parts = [];
  let size = 0;
  const stack = [value];
  const seenObjects = new Set();
  info.complete = true;
  while (stack.length) {
    const v = stack.pop();
    if (v === null || v === undefined) continue;
    const leaf = asLeafText(v);
    if (typeof v === 'string' || leaf !== null) {
      const t = typeof v === 'string' ? v : leaf;
      if (t) { parts.push(t); size += t.length; }
      continue;
    }
    if (typeof v !== 'object' || seenObjects.has(v)) continue;
    seenObjects.add(v);
    const entries = Array.isArray(v) ? v.map((x) => ['', x]) : Object.entries(v);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [k, x] = entries[i];
      if (k && (typeof x === 'string' || asLeafText(x) !== null)) stack.push(`${k}: ${typeof x === 'string' ? x : asLeafText(x)}`);
      else stack.push(x);
    }
  }
  return parts.join('\n');
}

function collectStrings(value, leaves, siblingGroups, seen, depth = 0, keyPath = [], meta = null) {
  if (value === null || value === undefined) return;
  if (depth > 64) {
    // Read what lies deeper as one text leaf instead of stopping (no stack overflow, nothing skipped).
    const deepText = deepLeafText(value);
    if (deepText) leaves.push(deepText);
    if (meta) meta.depthExceeded = true;
    return;
  }
  if (asLeafText(value) !== null) value = asLeafText(value);
  if (typeof value === 'string') {
    if (value) {
      const parentKey = keyPath.length ? keyPath[keyPath.length - 1] : '';
      leaves.push(formatClinicalLeaf(keyPath, parentKey, value));
    }
    return;
  }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    const parentKey = keyPath.length ? keyPath[keyPath.length - 1] : '';
    const directStrings = [];
    for (const rawItem of value) {
      const item = asLeafText(rawItem) ?? rawItem;
      if (typeof item === 'string' && item) {
        const formatted = formatClinicalLeaf(keyPath, parentKey, item);
        leaves.push(formatted);
        directStrings.push(formatted);
      } else {
        collectStrings(item, leaves, siblingGroups, seen, depth + 1, keyPath, meta);
      }
    }
    if (directStrings.length > 1) siblingGroups.push(directStrings);
    return;
  }

  const directStrings = [];
  for (const [k, rawV] of Object.entries(value)) {
    const nextPath = [...keyPath, k];
    const v = asLeafText(rawV) ?? rawV;
    if (typeof v === 'string' && v) {
      const formatted = formatClinicalLeaf(nextPath, k, v);
      leaves.push(formatted);
      directStrings.push(formatted);
    } else {
      collectStrings(v, leaves, siblingGroups, seen, depth + 1, nextPath, meta);
    }
  }
  if (directStrings.length > 1) siblingGroups.push(directStrings);
}

function* chunkProjection(parts) {
  let buf = '';
  for (const part of parts) {
    const seg = buf ? ` | ${part}` : part;
    if (buf.length + seg.length > CHUNK_SIZE && buf.length > 0) {
      yield buf;
      const tail = buf.slice(Math.max(0, buf.length - CHUNK_OVERLAP));
      buf = tail + ` | ${part}`;
    } else {
      buf += seg;
    }
    while (buf.length > CHUNK_SIZE) {
      yield buf.slice(0, CHUNK_SIZE);
      buf = buf.slice(CHUNK_SIZE - CHUNK_OVERLAP);
    }
  }
  if (buf) yield buf;
}

export function checkObjectPatientData(value, { tier = 'store_send', spec, sourcePath, switchName, switchState } = {}) {
  const normalizedTier = normalizeTier(tier);
  const resolvedSpec = isValidPatientSpec(spec) ? spec : loadPatientSpec();
  const c = compileSpec(resolvedSpec);
  const reasons = new Set();
  const state = switchState ?? resolveSwitchState(switchName);

  if (typeof value === 'string' || (normalizedTier !== 'paperclip_write' && isSyntheticFixturePath(sourcePath, resolvedSpec))) {
    return checkPatientData(typeof value === 'string' ? value : '', { tier: normalizedTier, spec: resolvedSpec, sourcePath, switchName, switchState: state });
  }

  const leaves = [];
  const siblingGroups = [];
  const notices = new Set();
  const meta = { depthExceeded: false };
  collectStrings(value, leaves, siblingGroups, new Set(), 0, [], meta);
  // Josh, 30 Dec 2026: deep nesting alone never blocks. collectStrings hands anything past depth 64 over as text, so it
  // is still read in full and only real patient details or secrets in it block.

  // Reasons are a set for this call. Repeated, identically formatted
  // leaves add no new reasons. Keep every occurrence in both projections.
  const seenLeaves = new Set();
  for (const leaf of leaves) {
    if (seenLeaves.has(leaf)) continue;
    if (seenLeaves.size < 1024) seenLeaves.add(leaf);
    const res = evaluateText(leaf, normalizedTier, resolvedSpec, { switchState: state });
    for (const r of res.reasons) reasons.add(r);
    for (const r of res.notices) notices.add(r);
  }
  for (const group of siblingGroups) {
    for (const chunk of chunkProjection(group)) {
      const res = evaluateText(chunk, normalizedTier, resolvedSpec, { switchState: state });
      for (const r of res.reasons) reasons.add(r);
      for (const r of res.notices) notices.add(r);
    }
  }
  if (leaves.length > 1) {
    for (const chunk of chunkProjection(leaves)) {
      const res = evaluateText(chunk, normalizedTier, resolvedSpec, { switchState: state });
      for (const r of res.reasons) reasons.add(r);
      for (const r of res.notices) notices.add(r);
    }
  }

  const list = [...reasons];
  return {
    blocked: list.length > 0,
    tier: normalizedTier,
    reasons: list,
    notices: [...notices],
    s1aCalibrated: c.s1aCalibrated,
    degraded: Boolean(resolvedSpec.degraded),
  };
}

// --- One shared write rule, with masking (Josh, 11 Dec 2026) --------------------------------------------------
// "Block out the patient details only, with minimal restriction." Every guarded write (Paperclip, memory, Notion,
// Crosswalk, GitHub, mail drafts and sends outside WA Health, any other tool) uses this one rule: a UMRN/MRN number
// near a likely person name. A bare number or a name on its own passes unchanged. Where the host can rewrite the
// tool call (Claude Code `updatedInput`), only the matched name and number are replaced and the rest of the write
// goes through; hosts that can only allow or deny refuse instead. Mirrors redact_object_patient_data in patient_filter.py.
export const PATIENT_WRITE_TIER = PAPERCLIP_WRITE_TIER;
// The core filter by name: the same verdict every route gets (Josh, 19 Dec 2026 13:51 AWST).
export const CORE_FILTER_TIER = PAPERCLIP_WRITE_TIER;
export function checkCoreContent(text) {
  return checkPatientData(text, { tier: CORE_FILTER_TIER });
}
export function checkObjectCoreContent(value, { spec } = {}) {
  return checkObjectPatientData(value, { tier: CORE_FILTER_TIER, spec });
}
export const PATIENT_MASK = '[patient details removed]';
const IDENTIFIER_KEY_RE = /^(?:u?mrn|urn|umrn_?(?:no|number)|mrn_?(?:no|number))$/i;
// Five or more digits in such a field, with the separators a person types; the second is the spelling known before.
const KEYED_NUMBER_RE = /\d(?:[ \t\u00a0\u2000-\u200a\u202f\u2010-\u2015\u2212./-]{0,3}\d){4,}/;
const KEYED_NUMBER_KNOWN_RE = /\d(?:[ \t\u00a0\u2000-\u200a\u202f\u2010-\u2013-]?\d){4,}/;
// Medicare fields and labelled Medicare numbers in text. When a record is masked across fields because a name and a
// Medicare number sit apart, the Medicare number is masked too, not only the name (30 Dec 2026 review).
const MEDICARE_FIELD_KEY_RE = /^medicare(?:[ _-]?(?:card|number|num|no|id))*$/i;
const MEDICARE_FIELD_NUMBER_RE = /\d(?:[ \t\u00a0\u2000-\u200a\u202f.\u2010-\u2015\u2212/-]{0,2}\d){8,10}/;
const MEDICARE_TEXT_NUMBER_RE = withMedicareLast(/(\bmedicare\b[^\d\n]{0,24})(\d(?:[ \t\u00a0\u2000-\u200a\u202f.\u2010-\u2015\u2212/-]{0,2}\d){9}LAST|\d(?:[ \t\u00a0\u2000-\u200a\u202f.\u2010-\u2015\u2212/-]{0,2}\d){8})(?!\d)/gi);
const maskMedicareInText = (s, replacement) => s.replace(MEDICARE_TEXT_NUMBER_RE, () => replacement);
// Fields that hold a person's name outright (`patient_name`, `name`, `full_name`, `patient`).
const NAME_KEY_RE = /^(?:(?:patient|person|client|full|given|first|last|family|sur)[-_ ]?name|name|patient|surname)$/i;

function mapStrings(value, fn, key = '', depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return fn(value, key);
  if (asLeafText(value) !== null && (IDENTIFIER_KEY_RE.test(key) || MEDICARE_FIELD_KEY_RE.test(key))) {
    // A number that comes back unchanged keeps its own type.
    const text = asLeafText(value);
    const out = fn(text, key);
    return out === text ? value : out;
  }
  if (depth > 64) {
    // Too deep to rewrite field by field. Unchanged when its text holds nothing to mask; otherwise the deep part is
    // replaced by its masked text, so the write still goes through. Depth alone never refuses.
    if (typeof value !== 'object') return value;
    const info = {};
    const deepText = deepLeafText(value, info);
    const masked = deepText ? fn(deepText, key) : deepText;
    if (masked === deepText) return value;
    // The scan stopped before the last leaf: never hand back a cut-short copy as if it were the whole part.
    return info.complete ? masked : PATIENT_MASK;
  }
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn, key, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = mapStrings(v, fn, k, depth + 1);
    return out;
  }
  return value;
}

// maskNotices on a structured write: a lone number masks in place; a field whose value is a number only by its label
// ({ medicareNumber: 2123456781 }, { tfn: "123 456 782" }) is masked whole, string or number, so the label is kept in view.
function maskNoticeLeaves(value, maskOne, labelledHasNotice, replacement, key = '', keyPath = [], depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    const text = String(value);
    if (typeof value === 'string') {
      const masked = maskOne(text);
      if (masked !== text) return masked;
    }
    if (key && labelledHasNotice(formatClinicalLeaf([...keyPath, key], key, text))) return replacement;
    return value;
  }
  if (depth > 64) return mapStrings(value, (s) => maskOne(s), key, depth);
  if (Array.isArray(value)) return value.map((item) => maskNoticeLeaves(item, maskOne, labelledHasNotice, replacement, key, keyPath, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    const path = key ? [...keyPath, key] : keyPath;
    for (const [k, v] of Object.entries(value)) out[k] = maskNoticeLeaves(v, maskOne, labelledHasNotice, replacement, k, path, depth + 1);
    return out;
  }
  return value;
}

// True when a name and a Medicare number still sit together once every field that holds both by itself is set aside.
function medicareAndNameApart(value, opts) {
  const rest = mapStrings(value, (s) => (checkPatientData(s, opts).reasons.includes(MEDICARE_NAME_REASON) ? '' : s));
  return checkObjectPatientData(rest, opts).reasons.includes(MEDICARE_NAME_REASON);
}

// What redactPatientData would mask.
function patientSpans(text, tier, spec) {
  const res = evaluateText(text, tier, spec);
  return res.blocked ? res.spans : [];
}

function maskIdentifiers(text, c, replacement, found = []) {
  const spans = [];
  for (const view of c.knownOnly ? [{ text }] : [{ text }, webTextView(text), hiddenTextView(text)]) {
    if (!view) continue;
    const ids = identifierSpans(c, view, text);
    pushAll(spans, mapViewSpans([...ids.bare, ...ids.labelled], view, text.length));
  }
  if (!spans.length && !found.length) return text;
  let out = '';
  let cursor = 0;
  for (const [start, end] of mergeSpans([...found, ...withoutDoses(text, spans, c.cutDoses)])) {
    out += text.slice(cursor, start) + replacement;
    cursor = end;
  }
  return out + text.slice(cursor);
}

/**
 * Mask patient details in a tool input. Returns { value, changed, blocked, reasons }:
 * - changed=false, blocked=false: nothing matched; use the input as it is.
 * - changed=true, blocked=false: `value` is the input with the name and number masked; send that instead.
 * - blocked=true: masking could not clear it; refuse the call.
 */
export function redactObjectPatientData(value, { tier = PATIENT_WRITE_TIER, spec, replacement = PATIENT_MASK, maskCore = false, maskNotices = false, switchName, switchState } = {}) {
  const state = switchState ?? resolveSwitchState(switchName);
  const first = checkObjectPatientData(value, { tier, spec, switchState: state });
  if (!first.blocked) return { value, changed: false, blocked: false, reasons: [] };
  // maskNotices (only the cloud mail route asks for it) hides a lone card, bank, tax file, passport or Medicare number
  // first and passes the rest; a patient still found is masked below in what is left. A secret is refused as before.
  let work = value;
  // A name in one field and a Medicare number in another: hiding the number must not make the name look harmless.
  const apart = first.reasons.includes(MEDICARE_NAME_REASON) && medicareAndNameApart(value, { tier, spec, switchState: state });
  if (maskNotices && first.notices.length && (maskCore || !first.reasons.includes(CORE_REASONS.secret))) {
    const maskOne = (s) => redactPatientData(s, { tier, spec, replacement, switchState: state, maskNotices: true }).text;
    work = maskNoticeLeaves(value, maskOne, (labelled) => checkPatientData(labelled, { tier, spec, switchState: state }).notices.length > 0, replacement);
    if (!apart && !checkObjectPatientData(work, { tier, spec, switchState: state }).blocked) return { value: work, changed: true, blocked: false, reasons: first.reasons };
  }
  // Only a UMRN/MRN next to a name is masked; a secret, card, bank or ID number is refused (19 Dec 2026 core filter).
  // maskCore (internal routes, Josh 19 Dec 2026 20:10 AWST: mask and pass) masks those too; the default still refuses.
  // A Medicare number that sits beside a name is a patient detail, so it is masked with the name rather than refused.
  const refusable = first.reasons.filter((r) => !(r === CORE_REASONS.medicare && first.reasons.includes(MEDICARE_NAME_REASON)) && !(maskNotices && NOTICE_REASONS.has(r)));
  if (!maskCore && hasCoreNonPatientReason(refusable)) return { value, changed: false, blocked: true, reasons: first.reasons };
  const resolvedSpec = isValidPatientSpec(spec) ? spec : loadPatientSpec();
  const known = maskObjectFields(work, tier, knownSpellingsSpec(resolvedSpec), replacement, state, apart, maskNotices);
  // Refused before the newer spellings were read: still refused.
  if (known.blocked) return { value, changed: false, blocked: true, reasons: first.reasons };
  const { out, blocked } = maskObjectFields(work, tier, resolvedSpec, replacement, state, known.acrossFields, maskNotices);
  return { value: blocked ? value : keepHidden(out, known.out, replacement), changed: !blocked, blocked, reasons: first.reasons };
}

// A field that would show anything the earlier result hid is masked whole. Example: a umrn field hidden whole because of a
// long dose, which no longer looks like a number once that dose is masked.
function keepHidden(now, earlier, replacement, depth = 0) {
  if (depth > 64 || now === earlier) return now;
  if (typeof earlier === 'string') {
    if (typeof now !== 'string') return earlier;
    const left = earlier.split(replacement).join('');
    let at = 0;
    for (const char of now.split(replacement).join('')) {
      at = left.indexOf(char, at) + char.length;
      if (at < char.length) return replacement;
    }
    return now;
  }
  if (Array.isArray(now)) return now.map((item, i) => keepHidden(item, earlier[i], replacement, depth + 1));
  if (now && typeof now === 'object') {
    return Object.fromEntries(Object.entries(now).map(([k, v]) => [k, keepHidden(v, earlier[k], replacement, depth + 1)]));
  }
  return now;
}

// { out, blocked, acrossFields }. `acrossFields` (in and out): the numbers and name fields were masked in every field.
function maskObjectFields(value, tier, spec, replacement, switchState, acrossFields = false, maskNotices = false) {
  const c = compileSpec(spec);
  // Pass 1: mask the matched name and number inside each text field.
  let out = mapStrings(value, (s) => redactPatientData(s, { tier, spec, replacement, switchState, maskNotices }).text);
  let { blocked } = checkObjectPatientData(out, { tier, spec, switchState });
  const across = blocked || acrossFields;
  const maskBoth = (s) => maskIdentifiers(maskIdentifiers(s, c, replacement, patientSpans(s, tier, spec)), c, replacement);
  if (across) {
    // Pass 2: the name and number sit in different fields (title and body, or `name` and `umrn` keys): mask the
    // numbers, and any field that holds the name outright. A name left in free text with no number beside it is
    // allowed by the shared rule (a name alone passes).
    // A field masked whole is judged on what it first held, not on what pass 1 left of it. The known-only run keeps the
    // older judgement, so that it refuses exactly what was refused before.
    out = mapStrings(c.knownOnly ? out : value, (s, key) => (IDENTIFIER_KEY_RE.test(key) && (c.knownOnly ? KEYED_NUMBER_KNOWN_RE : KEYED_NUMBER_RE).test(s)) || (NAME_KEY_RE.test(key) && s.trim())
      || (MEDICARE_FIELD_KEY_RE.test(key) && MEDICARE_FIELD_NUMBER_RE.test(s))
      ? replacement
      : c.knownOnly
        ? maskIdentifiers(maskMedicareInText(s, replacement), c, replacement)
        // Numbers are looked for in the original text too: masking a name first can take the number's own letter with it.
        : maskBoth(maskMedicareInText(s, replacement)));
    ({ blocked } = checkObjectPatientData(out, { tier, spec, switchState }));
  }
  return { out, blocked, acrossFields: across };
}

// --- Colab tier (Josh, 23 Dec 2026, "Hold patient-named docs") ------------------------------------------------
// Specific, not sensitive. A Colab call is held back only when it names a patient: a labelled UMRN/MRN/URN beside a
// person's name (same line or the line next to it), or an unlabelled UMRN-style number beside a name on a patient line
// ("Patient:", "Name:"). A number with no name, a name more than a line from the number, a staff or author name, unknown
// phi_flags and a known example number in a template or form all pass. The core filter's other refusals (secrets,
// card/bank, TFN/Medicare/passport) stay. Used only for Colab calls; every other route keeps the core filter above.
// Mirrors _colab_patient_named / _colab_privacy_deny in hooks-src/supermemory_hook.py (tests/regression/colab-tier.mjs).
export const COLAB_NAME_REASONS = new Set(['paperclip_umrn_and_name', 'read_umrn_and_name']);
const COLAB_LABELLED_ID_RE = /(?<![A-Za-z0-9])(?:patient[ _-]?)?(?:u?mrn|urn)(?:[ _-]?(?:no\.?|num(?:ber)?|#))?(?![A-Za-z])[ \t]*["']?[ \t]*[:=#-]?[ \t]*["']?[ \t]*([A-Za-z]?\d(?:[ -]?\d){4,9})(?!\d)/gi;
const COLAB_BARE_ID_RE = /(?<![A-Za-z0-9])([A-Z]?\d{7,8})(?![A-Za-z0-9])/g;
const COLAB_PATIENT_LINE_SRC = String.raw`(?:^|[^A-Za-z])(?:patient(?:[ _-]?(?:full[ _-]?)?name)?|pt|name|full[ _-]?name|surname|given[ _-]?names?|client(?:[ _-]?name)?)["']?[ \t]*[:=][ \t]*["']?[ \t]*`;
const COLAB_PATIENT_LINE_RE = new RegExp(COLAB_PATIENT_LINE_SRC, 'gi');
const COLAB_PATIENT_LINE_TEST_RE = new RegExp(COLAB_PATIENT_LINE_SRC, 'i');
const COLAB_NAME_TOKEN = String.raw`(?:[A-Z][a-z]+(?:['\u2019-][A-Z]?[a-z]+)?|[A-Z]{2,}(?:['\u2019-][A-Z]+)?)`;
const COLAB_NAME_RE = new RegExp(
  String.raw`(?<![A-Za-z])${COLAB_NAME_TOKEN},[ \t]*${COLAB_NAME_TOKEN}(?![A-Za-z])` +
  String.raw`|(?<![A-Za-z])${COLAB_NAME_TOKEN}(?:[ \t]+${COLAB_NAME_TOKEN}){1,3}(?![A-Za-z])`, 'g');
const COLAB_NAME_TOKEN_RE = new RegExp(COLAB_NAME_TOKEN, 'g');
const COLAB_ONE_NAME_RE = new RegExp(String.raw`${COLAB_NAME_TOKEN}(?:,?[ \t]+${COLAB_NAME_TOKEN}){0,3}`, 'y');
const COLAB_ANY_CASE_NAME_RE = /[A-Za-z][A-Za-z'\u2019-]+(?:,?[ \t]+[A-Za-z][A-Za-z'\u2019-]+){0,3}/y;
const COLAB_NOT_NAME_WORDS = new Set([
  'patient', 'patients', 'name', 'names', 'surname', 'given', 'umrn', 'mrn', 'urn', 'dob', 'date', 'pt', 'client',
  'ward', 'hospital', 'health', 'mental', 'service', 'services', 'clinic', 'centre', 'center', 'unit', 'department',
  'wa', 'north', 'south', 'east', 'west', 'metropolitan', 'royal', 'campus', 'team', 'emergency', 'community',
  'policy', 'procedure', 'guideline', 'guidelines', 'sop', 'form', 'template', 'version', 'page', 'section', 'table',
  'example', 'sample', 'test', 'note', 'notes', 'review', 'reviewed', 'author', 'approved', 'prepared', 'contact',
  'number', 'no', 'id', 'record', 'records', 'medical', 'admission', 'discharge', 'referral', 'print', 'import',
  'true', 'false', 'none', 'null', 'the', 'and', 'for', 'of', 'see', 'check', 'total', 'gpu', 'cpu', 'run',
]);
const COLAB_STAFF_BEFORE_RE = /(?:\b(?:dr|doctor|prof|professor|a\/prof|assoc|author|authors|by|prepared|reviewed|approved|endorsed|written|signed|contact|owner|consultant|registrar|psychiatrist|clinician|nurse|rn|cns|cnc|pharmacist|manager|director|coordinator|sponsor|custodian|staff|lead|chair|presenter|supervisor)\b\.?[:,]?[ \t]*(?:dr\.?[ \t]+|prof\.?[ \t]+)?)$/i;
const COLAB_TEMPLATE_RE = /\be\.?g\.?(?![a-z])|\bfor example\b|\bexample\b|\bsample\b|\btemplate\b|\bplaceholder\b|\bformat\b|\bdummy\b|\bspecimen\b|_{3,}|\[[^\]\n]*(?:name|surname|umrn|mrn|urn)[^\]\n]*\]|<[^>\n]*(?:name|surname|umrn|mrn|urn)[^>\n]*>/i;
// Python str.splitlines() boundaries.
const COLAB_LINE_BREAK_RE = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;

const colabWord = (w) => w.toLowerCase().replace(/^['\u2019-]+|['\u2019-]+$/g, '');

function colabSplitLines(s) {
  if (s === '') return [''];
  const parts = s.split(COLAB_LINE_BREAK_RE);
  if (parts.length > 1 && parts.at(-1) === '') parts.pop();
  return parts;
}

// Flatten call arguments into text lines in order. A field reads as "key: value", so sibling fields such as
// patient_name and umrn sit on neighbouring lines, as they would on a form.
function colabLines(value, out, depth = 0, key = '') {
  if (depth > 32 || out.length > 20000) return;
  if (Array.isArray(value)) {
    for (const v of value) colabLines(v, out, depth + 1, key);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) colabLines(v, out, depth + 1, String(k));
    return;
  }
  if (typeof value === 'number' || typeof value === 'bigint') value = String(value);
  if (typeof value !== 'string') return;
  colabSplitLines(value).forEach((line, i) => out.push(key && i === 0 ? `${key}: ${line}` : line));
}

function colabIsExampleNumber(num) {
  const digits = String(num).replace(/\D/g, '');
  if (digits.length < 5) return false;
  if (new Set(digits).size === 1) return true;
  return '0123456789'.includes(digits) || '1234567890'.includes(digits);
}

// Person names on a line: two to four capitalised name words in a row (label words such as Patient, UMRN or Ward are not
// name words). A staff or author name (a title or role just before it, such as "Dr", "Author:" or "Reviewed by") is left out.
function colabNames(line) {
  const found = [];
  // Memoize staff-role peel end positions along the line so repeated "By By By..." stays strictly O(N).
  const staffPeelCache = new Map();
  const patientAtLabelEndCache = new Map();
  const resolveStaffPrefixEnd = (startPos) => {
    const visited = [];
    let labelEnd = startPos;
    while (labelEnd > 0) {
      if (staffPeelCache.has(labelEnd)) {
        labelEnd = staffPeelCache.get(labelEnd);
        break;
      }
      visited.push(labelEnd);
      let trimmed = labelEnd;
      while (trimmed > 0 && !/\w/.test(line[trimmed - 1])) trimmed -= 1;
      const pStart = Math.max(0, trimmed - 80);
      const rawPrefix = line.slice(pStart, trimmed);
      const prefix = pStart > 0 && /\w/.test(line[pStart - 1]) ? rawPrefix.replace(/^\w+/, '') : rawPrefix;
      const pTrim = rawPrefix.length - prefix.length;
      const prevStaff = COLAB_STAFF_BEFORE_RE.exec(prefix);
      if (!prevStaff) {
        break;
      }
      const nextEnd = pStart + pTrim + prevStaff.index;
      if (nextEnd >= trimmed) {
        break;
      }
      labelEnd = nextEnd;
    }
    for (const v of visited) staffPeelCache.set(v, labelEnd);
    return labelEnd;
  };
  for (const m of line.matchAll(COLAB_NAME_RE)) {
    const toks = [...m[0].matchAll(COLAB_NAME_TOKEN_RE)].map((t) => [t[0], m.index + t.index, m.index + t.index + t[0].length]);
    let run = [];
    for (const tok of [...toks, null]) {
      if (tok !== null && !COLAB_NOT_NAME_WORDS.has(colabWord(tok[0]))) {
        run.push(tok);
        continue;
      }
      if (run.length >= 2) {
        const s = run[0][1];
        const e = run.at(-1)[2];
        let roleEnd = s;
        while (roleEnd > 0 && (line[roleEnd - 1] === ' ' || line[roleEnd - 1] === '\t')) roleEnd -= 1;
        const hadSpace = roleEnd < s;
        const beforeStart = Math.max(0, roleEnd - 80);
        const rawBefore = line.slice(beforeStart, roleEnd);
        let before = beforeStart > 0 && /\w/.test(line[beforeStart - 1])
          ? rawBefore.replace(/^\w+/, '')
          : rawBefore;
        const trimOffset = rawBefore.length - before.length;
        if (hadSpace) before += ' ';
        const staffMatch = COLAB_STAFF_BEFORE_RE.exec(before);
        let patientPrecedes = false;
        if (staffMatch) {
          const labelEnd = resolveStaffPrefixEnd(beforeStart + trimOffset + staffMatch.index);
          const cachedPatient = patientAtLabelEndCache.get(labelEnd);
          if (cachedPatient !== undefined) {
            patientPrecedes = cachedPatient;
          } else {
            // Allow horizontal padding, intervening non-word punctuation (e.g. "(", "-", "["), and repeated/spaced ":" / "=" delimiters.
            let kwEnd = labelEnd;
            let delim = '';
            while (kwEnd > 0 && !/\w/.test(line[kwEnd - 1])) {
              if (!delim && (line[kwEnd - 1] === ':' || line[kwEnd - 1] === '=')) delim = line[kwEnd - 1];
              kwEnd -= 1;
            }
            if (delim) {
              const kwStart = Math.max(0, kwEnd - 40);
              const kwSlice = kwStart > 0 && /\w/.test(line[kwStart - 1])
                ? line.slice(kwStart, kwEnd).replace(/^\w+/, '')
                : line.slice(kwStart, kwEnd);
              patientPrecedes = COLAB_PATIENT_LINE_TEST_RE.test(`${kwSlice}${delim} `);
            } else {
              const labelStart = Math.max(0, labelEnd - 40);
              const labelLookback = labelStart > 0 && /\w/.test(line[labelStart - 1])
                ? line.slice(labelStart, labelEnd).replace(/^\w+/, '')
                : line.slice(labelStart, labelEnd);
              patientPrecedes = COLAB_PATIENT_LINE_TEST_RE.test(labelLookback);
            }
            patientAtLabelEndCache.set(labelEnd, patientPrecedes);
          }
        }
        if (!(staffMatch && !patientPrecedes)) found.push([s, e]);
      }
      run = [];
    }
  }
  return found;
}

// Names that follow a patient label on this line ("Patient: Jane Testcase", "name: TESTCASE, Jane"). With anyCase (used
// only beside a labelled UMRN/MRN/URN) a lower-case name after the label counts too.
function colabPatientLineNames(line, anyCase = false) {
  const out = [];
  const nameRe = anyCase ? COLAB_ANY_CASE_NAME_RE : COLAB_ONE_NAME_RE;
  for (const m of line.matchAll(COLAB_PATIENT_LINE_RE)) {
    nameRe.lastIndex = m.index + m[0].length;
    const nm = nameRe.exec(line);
    if (!nm) continue;
    // The name stops at the first label word ("Jane Testcase UMRN" -> "Jane Testcase").
    let end = nm.index;
    for (const w of nm[0].matchAll(/[^ \t,]+/g)) {
      if (COLAB_NOT_NAME_WORDS.has(colabWord(w[0]))) break;
      end = nm.index + w.index + w[0].length;
    }
    if (end > nm.index) out.push([nm.index, end]);
  }
  return out;
}

/** A short reason (line number only, never the name or number) when the arguments name a patient under the Colab tier, else null. */
export function colabPatientNamed(value) {
  const lines = [];
  colabLines(value, lines);
  const anyNamesCache = new Map();
  const anyNames = (idx) => {
    if (idx < 0 || idx >= lines.length) return [];
    let found = anyNamesCache.get(idx);
    if (found === undefined) {
      found = [...colabNames(lines[idx]), ...colabPatientLineNames(lines[idx], true)];
      anyNamesCache.set(idx, found);
    }
    return found;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const window = lines.slice(Math.max(0, i - 1), i + 2);
    const isTemplate = window.some((w) => COLAB_TEMPLATE_RE.test(w));
    // 1. A labelled UMRN/MRN/URN with a person's name on the same line or the line either side.
    let adjFound;
    for (const m of line.matchAll(COLAB_LABELLED_ID_RE)) {
      if (isTemplate && colabIsExampleNumber(m[1])) continue;
      const same = anyNames(i).filter((n) => !(n[0] <= m.index && m.index < n[1]));
      if (same.length) return `a labelled patient number next to a name (line ${i + 1})`;
      adjFound ??= anyNames(i - 1).length > 0 || anyNames(i + 1).length > 0;
      if (adjFound) return `a labelled patient number next to a name (line ${i + 1})`;
    }
    anyNamesCache.delete(i - 1);
    // 2. An unlabelled UMRN-style number on a patient line that also carries the name.
    const pNames = colabPatientLineNames(line);
    if (pNames.length) {
      for (const m of line.matchAll(COLAB_BARE_ID_RE)) {
        if (isTemplate && colabIsExampleNumber(m[1])) continue;
        if (pNames.some((n) => n[0] <= m.index && m.index < n[1])) continue;
        return `a patient line with a name and a UMRN-style number (line ${i + 1})`;
      }
    }
  }
  return null;
}

/**
 * The Colab check (Josh, 23 Dec 2026). Returns null when the call may go, else { kind, reasons, message }:
 * kind 'core' for a secret, card/bank or ID number (refused as before), kind 'held' for a call that names a patient.
 * HARDSTOPS_STRICT=1 keeps the older store_send boundary unchanged.
 */
export function colabPrivacyDecision(value, { strict = coreFilterStrict(), spec } = {}) {
  const phi = checkObjectPatientData(value, { tier: strict ? 'store_send' : PATIENT_WRITE_TIER, spec });
  const reasons = strict ? [...phi.reasons] : phi.reasons.filter((r) => !COLAB_NAME_REASONS.has(r));
  if (reasons.length) {
    return { kind: 'core', reasons, message: `found ${describeFilterReasons(reasons)} in this Colab call (${reasons.join(', ')}).` };
  }
  if (strict) return null;
  const held = colabPatientNamed(value);
  return held
    ? { kind: 'held', reasons: ['colab_patient_named'], message: `held back because it names a patient (${held}). If this is a false alarm, Josh can release it.` }
    : null;
}
