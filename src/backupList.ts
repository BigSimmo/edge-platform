/**
 * Backups the hub can't see for itself, because the copies are on Josh's PC or in Google Drive. Each job checks in after
 * a run it has verified. One that has never checked in isn't set up yet, so it is never reported as missed.
 */
export const REPORTED_BACKUPS: Readonly<Record<string, { name: string; maxAgeHours: number }>> = {
  // Nightly, with room for one night when the PC is off.
  "backup-mail": { name: "Mail", maxAgeHours: 50 },
  "backup-paperclip-drive": { name: "Paperclip copy in Google Drive", maxAgeHours: 50 },
  // Weekly, with a day and a half of room.
  "backup-openclaw": { name: "OpenClaw", maxAgeHours: 204 },
  "backup-hermes-fixes": { name: "Hermes safety fixes", maxAgeHours: 204 },
};

/** The age limit for a reported backup's check-in, or null for any other check-in. */
export const reportedBackupLimitMs = (agent: string): number | null =>
  Object.hasOwn(REPORTED_BACKUPS, agent) ? REPORTED_BACKUPS[agent].maxAgeHours * 3_600_000 : null;
