// Child process for tests/pending-proposals.test.ts: repeatedly submits one
// candidate from separate connections to exercise concurrent idempotency.
import { closeDb, initDb } from "../../src/db/client.js";
import { submitPendingProposal } from "../../src/lib/proposals.js";

const [dbPath, repo, note, sourceClient, iterationsRaw] = process.argv.slice(2);
const db = initDb(dbPath);
const pause = new Int32Array(new SharedArrayBuffer(4));
let failures = 0;
const ids = new Set<string>();
const statuses: string[] = [];

for (let i = 0; i < Number(iterationsRaw); i += 1) {
  try {
    const result = submitPendingProposal(
      db,
      { note, type: "convention", tags: ["concurrency"] },
      { repo, sourceClient },
    );
    if (result.status === "rejected") {
      failures += 1;
      console.error(result.message);
    } else {
      ids.add(result.proposal.id);
      statuses.push(result.status);
    }
  } catch (error) {
    failures += 1;
    console.error(error instanceof Error ? error.message : String(error));
  }
  Atomics.wait(pause, 0, 0, 5 + Math.floor(Math.random() * 20));
}

closeDb();
process.stdout.write(JSON.stringify({ failures, ids: [...ids], statuses }));
