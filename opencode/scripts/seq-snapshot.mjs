#!/usr/bin/env node
// A consistent snapshot of the seq state, for the stash `setup remove` leaves for the next add:
// a detached worker may be writing, and the primary file alone can carry a torn commit.
// VACUUM INTO writes the committed state, whole, as SQLite rebuilds it.
//
//   seq-snapshot.mjs <state/seq.sqlite> <stash/seq.sqlite>

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { Db } from "../sqlite.mjs";

const [src, dest] = process.argv.slice(2);
if (!src || !dest) {
  console.error("usage: seq-snapshot.mjs <state/seq.sqlite> <stash/seq.sqlite>");
  process.exit(2);
}
mkdirSync(dirname(dest), { recursive: true });
const db = new Db(src);
// A worker converting at this moment: the read waits for its transaction instead of failing into
// the removal's warning, and a few retries cover what the wait does not.
db.exec("PRAGMA busy_timeout = 10000");
const ATTEMPTS = 5;
for (let attempt = 1; ; attempt++) {
  try {
    db.exec(`VACUUM INTO '${dest.replaceAll("'", "''")}'`);
    break;
  } catch (error) {
    if (attempt >= ATTEMPTS) {
      db.close();
      throw error;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}
db.close();