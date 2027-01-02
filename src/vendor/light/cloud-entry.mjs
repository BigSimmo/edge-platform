// The filter inside the three Cloudflare programs: the same filter, with Josh's off switch allowed (PATIENT_FILTER = off).
import * as light from './light-filter.mjs';
export { MEDICARE_HIDDEN, NUMBER_HIDDEN, SECRET_HIDDEN, useSwitch } from './light-filter.mjs';
export const lightFilter = (value, options) => light.lightFilter(value, { ...options, mayBeOff: true });
export const lightText = (text, options) => light.lightText(text, { ...options, mayBeOff: true });
/** Public share links: always checked, whatever the switch says. */
export const lightCheckAlways = (value, options) => light.lightCheck(value, { ...options, mayBeOff: false });
export const lightCheck = (value, options) => light.lightCheck(value, { ...options, mayBeOff: true });
