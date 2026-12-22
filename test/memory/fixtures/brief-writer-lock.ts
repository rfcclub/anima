#!/usr/bin/env bun
/**
 * Hold a brief write lock on a SQLite database, then release it.
 *
 * Simulates the external harness that shares an agent's dedicated backend: it
 * takes the write lock, says so on stdout, and commits after `holdMs` so the
 * other writer has to wait instead of failing with SQLITE_BUSY.
 */
import { Database } from "bun:sqlite";

const dbPath = process.argv[2];
const holdMs = Number(process.argv[3] ?? 300);

const db = new Database(dbPath);
db.exec("PRAGMA busy_timeout=5000");
db.exec("BEGIN IMMEDIATE");
console.log("locked");

// Keep the lock while the other writer tries to write.
await Bun.sleep(holdMs);
db.exec("COMMIT");
db.close();
