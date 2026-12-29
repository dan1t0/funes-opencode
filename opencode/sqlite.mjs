// The one SQLite door both runtimes share: OpenCode runs on Bun (`bun:sqlite`), a shell script may
// reach it with Node (`node:sqlite`), and the query shape is the same either way.
//
//   const db = await openDb(path)
//   db.all("SELECT id FROM session_v2 WHERE time_updated > ?", [since])
//   db.close()
//
// The database is opened read-write, not read-only: a WAL database whose `-shm` has not been
// created yet cannot be opened read-only at all. OpenCode's store is only ever read from — the
// converter's one writer is the seq state's own database, which `run` exists for.

import { existsSync } from "node:fs";

let Database;
let bun;

if (process.versions.bun) {
  ({ Database } = await import("bun:sqlite"));
  bun = true;
} else {
  ({ DatabaseSync: Database } = await import("node:sqlite"));
}

export class Db {
  #db;

  constructor(path) {
    // A missing store is an error to name, not a database to create: an open that creates would
    // answer every sweep with nothing, forever.
    if (!existsSync(path)) throw new Error(`no OpenCode database at ${path}`);
    this.#db = new Database(path);
  }

  /** Every row of `sql` as an object, in the order the query returns them. */
  all(sql, params = []) {
    const stmt = bun ? this.#db.query(sql) : this.#db.prepare(sql);
    return stmt.all(...params);
  }

  /** A statement with no rows: `BEGIN`, `COMMIT`. */
  exec(sql) {
    if (bun) this.#db.exec(sql);
    else this.#db.exec(sql);
  }

  /** A statement that writes: `INSERT`, `UPDATE`. */
  run(sql, params = []) {
    const stmt = bun ? this.#db.query(sql) : this.#db.prepare(sql);
    return stmt.run(...params);
  }

  close() {
    this.#db.close();
  }
}

/** The database at `path`, or a thrown error naming it. */
export async function openDb(path) {
  return new Db(path);
}