-- Explicit enterprise-only migration after office-authority.sql. One reviewed
-- persistent office schema, never run automatically on startup. No legacy
-- Redis grants are copied. Old-revision grants cannot be used after offboard.
CREATE TABLE office_calendar_grants (
  -- Cross-table binding is checked under the authority lock in every operation.
  -- A foreign key introduces RI triggers prohibited by the exact authority
  -- schema attestation; do not weaken that prior contract.
  subject text PRIMARY KEY CHECK (char_length(subject) BETWEEN 1 AND 686),
  authority_revision bigint NOT NULL CHECK (authority_revision > 0),
  state_version text NOT NULL CHECK (state_version ~ '^[A-Za-z0-9_-]{43}$'),
  intent_id text CHECK (intent_id ~ '^[A-Za-z0-9_-]{43}$'),
  intent_owner text CHECK (intent_owner ~ '^[A-Za-z0-9_-]{43}$'),
  intent_expires_ms bigint CHECK (intent_expires_ms > 0),
  grant_version text CHECK (grant_version ~ '^[A-Za-z0-9_-]{43}$'),
  grant_ciphertext text CHECK (octet_length(grant_ciphertext) BETWEEN 40 AND 32768),
  CHECK ((intent_id IS NULL AND intent_owner IS NULL AND intent_expires_ms IS NULL)
      OR (intent_id IS NOT NULL AND intent_owner IS NOT NULL AND intent_expires_ms IS NOT NULL)),
  CHECK ((grant_version IS NULL) = (grant_ciphertext IS NULL))
);
-- The grant row is the only connection index. No separately mutable set.
CREATE INDEX office_calendar_connected_subjects
  ON office_calendar_grants (subject COLLATE "C") WHERE grant_version IS NOT NULL;
