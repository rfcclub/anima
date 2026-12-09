import type { Database } from "bun:sqlite";

/**
 * Schema versioning for the SQLite memory stores (`PRAGMA user_version`).
 *
 * Migrations run inside a single transaction: a failure rolls back every
 * statement and leaves the recorded version untouched, so the store either
 * migrates completely or not at all. Only the "already present" case is
 * absorbed (see `addColumnIfMissing`); a locked, full or corrupt database
 * surfaces its error to the caller instead of silently keeping a half schema.
 *
 * A database written by a newer binary carries a higher `user_version`; the
 * older binary refuses it instead of reading columns it does not know.
 */

/** The database was written by a newer version of the store. */
export class DatabaseSchemaTooNewError extends Error {
  constructor(
    readonly dbPath: string,
    readonly found: number,
    readonly supported: number,
  ) {
    super(`database schema version ${found} at ${dbPath} is newer than supported ${supported}`);
    this.name = "DatabaseSchemaTooNewError";
  }
}

/** The version recorded in the database (0 for a pre-versioning database). */
export function readSchemaVersion(db: Database): number {
  const row = db.query("PRAGMA user_version").get() as { user_version?: number } | null;
  return row?.user_version ?? 0;
}

function writeSchemaVersion(db: Database, version: number): void {
  if (!Number.isInteger(version) || version < 0) throw new Error(`invalid schema version: ${version}`);
  db.exec(`PRAGMA user_version=${version}`);
}

function assertSchemaVersion(db: Database, dbPath: string, supported: number): void {
  const found = readSchemaVersion(db);
  if (found > supported) throw new DatabaseSchemaTooNewError(dbPath, found, supported);
}

export interface MigrationOptions {
  /** Only used in error messages. */
  dbPath: string;
  /** Version the database is at once `migrate` completes. */
  version: number;
  /** Bring the schema up to `version`. Must be idempotent: legacy databases report version 0. */
  migrate: (db: Database) => void;
}

/**
 * Run `migrate` and record `version`, both in one write transaction. A throwing
 * migration rolls back and leaves the previous version in place.
 *
 * The transaction is taken with `BEGIN IMMEDIATE`, so the write reservation is
 * acquired *before* the version is read. Two processes starting at the same
 * moment therefore cannot both read version 0, both run DDL, and have the
 * second one stamp an older version over the newer schema: the loser either
 * waits for the winner's commit and then sees its version, or times out with
 * `SQLITE_BUSY` and migrates nothing.
 */
export function applyMigrations(db: Database, options: MigrationOptions): void {
  // Read-only fast path for the common case: an already current database needs
  // no write reservation. The authoritative check is repeated under the lock.
  if (assertSchemaVersionOrZero(db, options) === options.version) return;
  db.transaction(() => {
    assertSchemaVersion(db, options.dbPath, options.version);
    if (readSchemaVersion(db) === options.version) return;
    options.migrate(db);
    writeSchemaVersion(db, options.version);
  }).immediate();
}

/** Version under the same "too new" guard, without requiring the write lock. */
function assertSchemaVersionOrZero(db: Database, options: MigrationOptions): number {
  const found = readSchemaVersion(db);
  if (found > options.version) throw new DatabaseSchemaTooNewError(options.dbPath, found, options.version);
  return found;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  const rows = db.query(`PRAGMA table_info(${identifier(table)})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

/**
 * Add a column when it is missing. The presence check replaces the
 * "run the ALTER and swallow every error" idiom: an `ALTER TABLE` that fails
 * for any other reason (locked database, no space left) throws.
 *
 * @returns true when the column was added by this call.
 */
export function addColumnIfMissing(
  db: Database,
  table: string,
  column: string,
  definition: string,
): boolean {
  if (hasColumn(db, table, column)) return false;
  db.exec(`ALTER TABLE ${identifier(table)} ADD COLUMN ${identifier(column)} ${definition}`);
  return true;
}

/** Table and column names are code constants; reject anything that is not one. */
function identifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`invalid SQL identifier: ${name}`);
  return name;
}
