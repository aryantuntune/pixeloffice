-- PixelOffice bootstrap for a fresh install. Database.migrate serializes
-- application boot. Docker runs this once during cluster initialization.
-- Existing user relations are deliberately untouched. Use the reviewed
-- users:schema command during maintenance to transition an older installation.
--
-- Identity and the current trusted invitation address only. No attendance,
-- activity logs, location history, chat or persisted presence.
DO $bootstrap$
BEGIN
  IF pg_catalog.to_regclass(pg_catalog.format('%I.users', pg_catalog.current_schema())) IS NULL THEN
    CREATE TABLE users (
      id                   text PRIMARY KEY,
      email                text,
      display_name         text NOT NULL,
      avatar_id            text NOT NULL,
      department           text NOT NULL,
      role                 text NOT NULL DEFAULT 'member',
      created_at           timestamptz NOT NULL DEFAULT now(),
      updated_at           timestamptz NOT NULL DEFAULT now(),
      invitation_revision  bigint
    );
    CREATE INDEX users_invitation_email_idx ON users (email) WHERE email IS NOT NULL;
    CREATE SEQUENCE users_invitation_revision_seq AS bigint NO CYCLE CACHE 1
      OWNED BY users.invitation_revision;
    CREATE INDEX users_department_idx ON users (department);
  END IF;
END
$bootstrap$;
