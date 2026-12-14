// Child process for tests/proposals-review.test.ts: waits for a shared
// wall-clock start so concurrent approve/reject attempts hit the database
// together from separate connections.
import { closeDb, initDb } from "../../src/db/client.js";
import {
  approvePendingProposal,
  rejectPendingProposal,
} from "../../src/lib/proposals.js";

const [dbPath, repo, id, action, workspace, startRaw] = process.argv.slice(2);
const db = initDb(dbPath);
const wait = new Int32Array(new SharedArrayBuffer(4));
const start = Number(startRaw);
while (Date.now() < start) {
  Atomics.wait(wait, 0, 0, Math.max(1, Math.min(10, start - Date.now())));
}
const result =
  action === "approve"
    ? approvePendingProposal(db, repo, id, workspace)
    : rejectPendingProposal(db, repo, id);
closeDb();
process.stdout.write(JSON.stringify(result));
