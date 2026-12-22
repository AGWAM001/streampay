import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { StreamStore } from "../store.js";
import {
  ReplayEngine,
  SqliteReplaySource,
  formatReplayDryRunJson,
  formatReplayDryRunReport,
} from "./engine.js";

const USAGE = `Usage: npm run replay:dry-run -- --from <ledger> --to <ledger> [options]

Previews an event replay (#890): runs the decode/upcast/apply pipeline
against a shadow copy of the projection and prints the resulting diff
(created/updated/cancelled streams, balance changes, skipped/duplicate/
error events). The live store, replay checkpoints and outbox are not
modified; there is no execute mode here — a real replay is ReplayEngine.run.

Options:
  --db <path>          SQLite database (default: $DATABASE_PATH or ./data/streampay.sqlite)
  --job <name>         Checkpoint job to mirror (default: default)
  --contract <id>      Contract id for the event envelope (default: $CONTRACT_ID)
  --from <ledger>      First ledger of the range (required)
  --to <ledger>        Last ledger of the range, inclusive (required)
  --range-size <n>     Ledgers per replay range (default: 1000)
  --max-detail <n>     Max detail entries per report section (default: 100; counts stay exact)
  --ignore-checkpoint  Preview the whole range even where the job checkpoint would skip it
  --from-scratch       Preview against an empty shadow (rebuild-from-scratch)
  --no-redact          Do not redact addresses (default: redact, like the read paths)
  --json               Machine-readable JSON report (default: text)
  -h, --help           Show this help

Exit code is 1 when the report contains error entries (e.g. an upcaster
version mismatch), 2 on bad arguments, 0 otherwise.
`;

export interface CliIo {
  out: (s: string) => void;
  err: (s: string) => void;
}

function parseNonNegativeInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${flag} must be a non-negative integer`);
  return n;
}

/** Parses argv, runs the dry-run, returns a process exit code. Exported for tests. */
export async function runDryRunCli(
  argv: string[],
  io: CliIo = { out: console.log, err: console.error },
  deps: { env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        db: { type: "string" },
        job: { type: "string" },
        contract: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        "range-size": { type: "string" },
        "max-detail": { type: "string" },
        "ignore-checkpoint": { type: "boolean", default: false },
        "from-scratch": { type: "boolean", default: false },
        "no-redact": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
    }));
  } catch (err) {
    io.err(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    io.out(USAGE);
    return 0;
  }

  const env = deps.env ?? process.env;
  let fromLedger: number | undefined;
  let toLedger: number | undefined;
  let rangeSize: number | undefined;
  let maxDetail: number | undefined;
  try {
    fromLedger = parseNonNegativeInt(values.from, "--from");
    toLedger = parseNonNegativeInt(values.to, "--to");
    rangeSize = parseNonNegativeInt(values["range-size"], "--range-size");
    maxDetail = parseNonNegativeInt(values["max-detail"], "--max-detail");
    if (rangeSize !== undefined && rangeSize < 1) throw new Error("--range-size must be a positive integer");
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 2;
  }
  if (fromLedger === undefined || toLedger === undefined) {
    io.err("--from and --to are required\n\n" + USAGE);
    return 2;
  }
  const contractId = values.contract ?? env.CONTRACT_ID;
  if (!contractId) {
    io.err("--contract (or $CONTRACT_ID) is required");
    return 2;
  }

  const dbPath = values.db ?? env.DATABASE_PATH ?? "./data/streampay.sqlite";
  const store = new StreamStore(dbPath);
  try {
    const engine = new ReplayEngine(store, new SqliteReplaySource(store.db));
    const report = await engine.dryRun({
      job: values.job ?? "default",
      contractId,
      fromLedger,
      toLedger,
      rangeSize,
      maxDetail,
      ignoreCheckpoint: values["ignore-checkpoint"],
      emptyShadow: values["from-scratch"],
      redact: !values["no-redact"],
    });
    io.out(values.json ? formatReplayDryRunJson(report) : formatReplayDryRunReport(report));
    return report.counts.errors > 0 ? 1 : 0;
  } finally {
    store.close();
  }
}

// Run only when invoked directly (not when imported by tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDryRunCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
