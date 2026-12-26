// Unwired exclusive-at-initialization registration, not a process lease or
// live admission authority. Only actual bound storage can reserve the real
// layout owner; the structural connection is an internal fixture seam.
import { parseBuilding, type BuildingJSON, type PublishedLayout } from "@pixeloffice/shared";
import type { StrictLayoutReservation } from "../../maps/layout-repository";
import { LAYOUT_TRANSACTION_LOCK, type StrictLayoutQueries } from "../../maps/postgres-layout-store";
import { OfficeAuthorityUnavailable } from "./office-authority.repository";
import {
  createRegistrationObservation, exactRegistryRows, inspectRegistry, registryBooleanReceipt, sameRegistry,
  type ObservedOwnRegistration, type RegistrationObservation, type RegistryIdentity,
} from "./office-registration-observation.internal";

export interface StrictOfficeRegistration {
  /** Immutable load/seed receipt; this owner cannot admit a room yet. */
  readonly snapshot: PublishedLayout;
  readonly state: StrictLayoutReservation["phase"];
  readonly witness: ObservedOwnRegistration;
  stop(): void;
  /** Private reservation proves never-exposed; no public drain boolean. */
  releaseNeverExposed(): Promise<void>;
}

export interface StrictRegistrationConnection {
  readonly schema: string;
  readonly namespace: string;
  current(): boolean;
  /** An optional later managed claim must stop before explicit removal.
   * It alone knows about outstanding subject work and uncertain outcomes. */
  retire?(): void;
  canRelease?(): boolean;
  /** Exact original DB identity before/after work, synchronous dispatch
   * guard, and positive acknowledgement only after confirmed COMMIT. */
  run<T>(readOnly: boolean, current: () => boolean, work: (db: StrictLayoutQueries) => Promise<T>): Promise<T>;
}
const unavailable = () => new OfficeAuthorityUnavailable();

function freezeSnapshot(snapshot: PublishedLayout): PublishedLayout {
  const copy = structuredClone(snapshot);
  function freeze(value: unknown) {
    if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  freeze(copy);
  return copy;
}

/** New READ COMMITTED snapshot after the separate cooperative lock. */
async function lockRegistry(db: StrictLayoutQueries, connection: StrictRegistrationConnection,
  table: string, guard: () => void, pinned?: RegistryIdentity): Promise<RegistryIdentity> {
  guard();
  const locked = await db.query("SELECT pg_catalog.pg_try_advisory_xact_lock($1) AS locked", [LAYOUT_TRANSACTION_LOCK]);
  guard();
  if (locked.rowCount !== 1 || !registryBooleanReceipt(locked, "locked")) throw unavailable();
  const before = await inspectRegistry(db, table, connection.namespace, connection.schema, true);
  guard();
  if (!before || (pinned && !sameRegistry(before, pinned))) throw unavailable();
  // Startup/release mutate this exact relation. A short write-conflicting
  // relation lock also excludes ordinary writers and index creation until
  // this one transaction ends. Never wait behind unexpected DDL.
  const held = await db.query("LOCK TABLE ONLY " + table + " IN SHARE ROW EXCLUSIVE MODE NOWAIT");
  guard();
  if (exactRegistryRows(held, "LOCK").length !== 0) throw unavailable();
  const after = await inspectRegistry(db, table, connection.namespace, connection.schema, true);
  guard();
  if (!after || !sameRegistry(before, after) || (pinned && !sameRegistry(after, pinned))) throw unavailable();
  return after;
}

async function reattest(db: StrictLayoutQueries, connection: StrictRegistrationConnection, table: string,
  receipt: RegistryIdentity, guard: () => void): Promise<void> {
  const final = await inspectRegistry(db, table, connection.namespace, connection.schema, true);
  guard();
  if (!final || !sameRegistry(receipt, final)) throw unavailable();
}

function confirmedHandle(connection: StrictRegistrationConnection, local: StrictLayoutReservation,
  table: string, receipt: RegistryIdentity, snapshot: PublishedLayout): StrictOfficeRegistration {
  const observed = createRegistrationObservation({
    schema: connection.schema, namespace: connection.namespace, current: connection.current,
    readOnly: work => connection.run(true, local.locallyOwned, work),
  }, local, receipt);
  let observing: Promise<RegistrationObservation> | undefined;
  const witness: ObservedOwnRegistration = Object.freeze({
    locallyOwned: observed.locallyOwned,
    close() { observed.close(); connection.retire?.(); },
    observe(): Promise<RegistrationObservation> {
      if (!observed.locallyOwned()) return Promise.resolve("lost");
      if (observing) return Promise.resolve("busy");
      const attempt = observing = observed.observe();
      const settled = () => { if (observing === attempt) observing = undefined; };
      void attempt.then(settled, settled);
      return attempt;
    },
  });
  let releasing: Promise<void> | undefined;
  const stop = () => { local.stop(); witness.close(); };
  function releaseNeverExposed(): Promise<void> {
    if (releasing) return releasing;
    if (connection.canRelease && !connection.canRelease()) return Promise.reject(unavailable());
    if (!local.beginRelease()) return Promise.reject(unavailable());
    witness.close();
    const pendingObservation = observing;
    const guard = () => { if (!connection.current() || !local.removing()) throw unavailable(); };
    // Reserve synchronously; no second removal, even following uncertainty.
    releasing = Promise.resolve().then(async () => {
      try {
        // The prior observation is bounded. Close before settling it. Hidden
        // timed-out driver work is discarded; any remaining lock refuses.
        await pendingObservation;
        await connection.run(false, local.removing, async db => {
          await lockRegistry(db, connection, table, guard, receipt);
          guard(); await local.remove(db); guard();
          // Other current registrants cannot authorize or obstruct exact
          // ownership removal; preserve every unrelated row.
          await reattest(db, connection, table, receipt, guard);
        });
        local.released();
      } catch {
        local.fail(); throw unavailable();
      }
    });
    return releasing;
  }
  return Object.freeze({ snapshot, get state() { return local.phase; }, witness, stop, releaseNeverExposed });
}

export async function initializeStrictRegistration(connection: StrictRegistrationConnection, local: StrictLayoutReservation,
  seed: BuildingJSON): Promise<StrictOfficeRegistration> {
  try {
    // Finish every fallible parse/clone/handle construction BEFORE COMMIT.
    const parsedSeed = parseBuilding(seed, { rejectUnknownFields: true });
    // Normalize only the expected, already bounded/validated seed to its
    // JSON storage representation (e.g. a legal -0 becomes +0). Compare
    // the raw database readback exactly; never normalize away stored drift.
    const canonicalSeed = parseBuilding(JSON.parse(JSON.stringify(parsedSeed)), { rejectUnknownFields: true });
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(connection.schema) || connection.schema.startsWith("pg_") ||
        connection.schema === "public" || connection.schema === "information_schema") throw unavailable();
    const table = '"' + connection.schema + '".office_layout_processes';
    const guard = () => { if (!connection.current() || !local.starting()) throw unavailable(); };
    guard();
    const result = await connection.run(false, local.starting, async db => {
      const receipt = await lockRegistry(db, connection, table, guard);
      // A prior token (even a possible orphan) prevents every seed and
      // registration mutation. No automatic removal or repair.
      const empty = await db.query("SELECT NOT EXISTS (SELECT 1 FROM ONLY " + table + " LIMIT 1) AS empty");
      guard();
      if (empty.rowCount !== 1 || !registryBooleanReceipt(empty, "empty")) throw unavailable();
      const snapshot = freezeSnapshot(await local.initial(db, canonicalSeed));
      guard(); await local.insert(db); guard();
      if (!await local.readSole(db)) throw unavailable();
      guard(); await reattest(db, connection, table, receipt, guard);
      return confirmedHandle(connection, local, table, receipt, snapshot);
    });
    // Exact COMMIT ack only. Stop after dispatch means stopping ownership,
    // never active admission. This synchronous path has no I/O or parsing.
    if (!connection.current()) local.stop();
    local.confirm();
    return result;
  } catch {
    // Missing/late/unknown receipt may have committed: preserve possible
    // orphan for explicit verified offline recovery; never auto-delete.
    local.fail(); throw unavailable();
  }
}
