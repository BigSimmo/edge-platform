// Type declarations for the vendored cloud-entry.mjs, the way into the filter. All three .mjs files here are the released ones, unchanged.

export declare const NUMBER_HIDDEN: string;

export interface LightHit {
  kind: "number" | "medicare" | "secret";
  path: string[];
  kept: boolean;
}

export declare function lightFilter<T>(value: T, options?: { openJson?: boolean }): { value: T; changed: boolean; hits: LightHit[] };
export declare function lightText(text: string): string;
export declare function lightCheck(value: unknown): { blocked: boolean; tier: "light"; reasons: string[]; s1aCalibrated: true; degraded: false };
/** Public share links only: always checked, whatever the off switch says. */
export declare const lightCheckAlways: typeof lightCheck;
/** The off switch: patient and Medicare numbers pass while isOff() is true. Passwords and keys stay hidden. */
export declare function useSwitch(isOff: () => boolean): void;
