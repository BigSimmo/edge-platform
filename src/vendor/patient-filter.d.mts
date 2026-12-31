// Type declarations for vendored BigSimmo/ai-rules patient-filter.mjs
// Source: BigSimmo/ai-rules c13cbf1474f35dfd31f590b651d4c09d9272fc27 (PR 1005)

export interface PatientFilterPolicySpec {
  schema_version?: string;
  synthetic_fixture_path_regex?: string;
  s1a_umrn_slot: Record<string, unknown>;
  read_tier: Record<string, unknown>;
  store_send_tier: Record<string, unknown>;
}

export interface CanonicalPatientCheckResult {
  blocked: boolean;
  tier: "read" | "paperclip_write" | "store_send";
  reasons: string[];
  s1aCalibrated: boolean;
  degraded: boolean;
}

export declare const CORE_REASONS: Readonly<{
  secret: "secret";
  card: "card_number";
  bank: "bank_account";
  tfn: "tax_file_number";
  medicare: "medicare_number";
  passport: "passport_number";
}>;

export declare const CORE_FILTER_TIER: "paperclip_write";
export declare const PAPERCLIP_WRITE_TIER: "paperclip_write";
export declare const PATIENT_WRITE_TIER: "paperclip_write";

export declare function hasCoreNonPatientReason(reasons?: readonly string[]): boolean;

export declare function checkPatientData(
  text: string,
  options?: { tier?: "read" | "paperclip_write" | "paperclip" | "store_send"; spec?: PatientFilterPolicySpec; sourcePath?: string },
): CanonicalPatientCheckResult;

export declare function checkObjectPatientData(
  value: unknown,
  options?: { tier?: "read" | "paperclip_write" | "paperclip" | "store_send"; spec?: PatientFilterPolicySpec; sourcePath?: string },
): CanonicalPatientCheckResult;

export declare function checkObjectCoreContent(
  value: unknown,
  options?: { spec?: PatientFilterPolicySpec },
): CanonicalPatientCheckResult;
