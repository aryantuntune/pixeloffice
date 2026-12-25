-- Optional office layouts. Apply with the same database and search path as
-- PixelOffice. This file is independent of the user bootstrap and its fixtures.
-- No occupants, presence, addresses, reviewer identities or traces are stored.

CREATE TABLE IF NOT EXISTS office_layout_drafts (
  id              text COLLATE "C" PRIMARY KEY,
  name            text NOT NULL,
  draft_revision  bigint NOT NULL CHECK (draft_revision > 0),
  document        json NOT NULL
);

CREATE TABLE IF NOT EXISTS office_layout_publications (
  revision        bigint PRIMARY KEY CHECK (revision > 0),
  id              text COLLATE "C" NOT NULL REFERENCES office_layout_drafts (id),
  name            text NOT NULL,
  draft_revision  bigint NOT NULL CHECK (draft_revision > 0),
  document        json NOT NULL
);
CREATE INDEX IF NOT EXISTS office_layout_history
  ON office_layout_publications (id, revision DESC);

CREATE TABLE IF NOT EXISTS office_layout_active (
  singleton       boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision        bigint NOT NULL REFERENCES office_layout_publications (revision)
);

-- A compact retry receipt survives rotation of the larger publication document.
CREATE TABLE IF NOT EXISTS office_layout_receipts (
  operation_id    text COLLATE "C" PRIMARY KEY,
  id              text COLLATE "C" NOT NULL REFERENCES office_layout_drafts (id),
  draft_revision  bigint NOT NULL CHECK (draft_revision > 0),
  base_revision   bigint NOT NULL CHECK (base_revision > 0),
  revision        bigint UNIQUE NOT NULL CHECK (revision = base_revision + 1)
);

-- One random token per process that may still be serving this layout. No
-- expiry. Release only after a verified drain or explicit offline cleanup.
CREATE TABLE IF NOT EXISTS office_layout_processes (
  token uuid PRIMARY KEY
);
