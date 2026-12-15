import { checkResults } from "./results.mjs";
import { runAcceptance } from "./acceptance.mjs";
import { createPool } from "./pool.mjs";

const result = await runAcceptance(createPool, { probeWrite: true, evidenceDisabled: true });
checkResults(result);
console.log(JSON.stringify(result));
