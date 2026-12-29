-- Keep the use marker even when the notary withdraws the original approval.
CREATE TABLE IF NOT EXISTS approval_claims (
  approval_id TEXT PRIMARY KEY NOT NULL,
  expires_at_us INTEGER NOT NULL
);
