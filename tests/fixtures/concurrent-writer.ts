// Child process for tests/concurrency.test.ts: opens the shared database the
// way the server does and saves N notes with a short pause between them, like
// an agent saving a burst of lessons at the end of a task.
import { closeDb, initDb } from "../../src/db/client.js";
import { rememberNote } from "../../src/lib/remember.js";

const [dbPath, label, countRaw] = process.argv.slice(2);
const db = initDb(dbPath);
const pause = new Int32Array(new SharedArrayBuffer(4));
let failures = 0;
for (let i = 0; i < Number(countRaw); i += 1) {
  try {
    const r = rememberNote(db, process.cwd(), {
      repo: "github.com/acme/concurrency",
      note: `Writer ${label} lesson ${i}: module ${label}${i} needs flag ${i * 7919} enabled.`,
      infer: false,
    });
    if (r.status === "rejected") failures += 1;
  } catch (error) {
    failures += 1;
    console.error(error instanceof Error ? error.message : String(error));
  }
  Atomics.wait(pause, 0, 0, 5 + Math.floor(Math.random() * 20));
}
closeDb();
process.stdout.write(JSON.stringify({ failures }));
