// Type declarations for the vendored light-filter.mjs. Both .mjs files here are the released ones, unchanged.

export declare const NUMBER_HIDDEN: string;

export interface LightHit {
  kind: "number" | "medicare" | "secret";
  path: string[];
  kept: boolean;
}

export declare function lightFilter<T>(value: T, options?: { openJson?: boolean }): { value: T; changed: boolean; hits: LightHit[] };
export declare function lightText(text: string): string;
export declare function lightCheck(value: unknown): { blocked: boolean; tier: "light"; reasons: string[]; s1aCalibrated: true; degraded: false };
