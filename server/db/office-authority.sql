-- Explicit, separately reviewed enterprise-only migration. Run once in a
-- transaction in the verified office schema. It does not alter existing users.
-- Keep the current authority row, including disabled subjects; never reset the
-- sequence while tokens signed under the same office key may still exist.
CREATE TABLE office_subject_authority (
  subject text PRIMARY KEY CHECK (char_length(subject) BETWEEN 1 AND 686),
  enabled boolean NOT NULL,
  revision bigint NOT NULL UNIQUE CHECK (revision > 0)
);
CREATE SEQUENCE office_authority_revision_seq AS bigint NO CYCLE CACHE 1
  OWNED BY office_subject_authority.revision;
