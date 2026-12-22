import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_CATALOG } from "../cli-catalog.js";
import { targets } from "../targets/index.js";
import { type CliName, parseCliName } from "../types.js";
import { runInstalledScenario } from "./campaign.js";
import { HUBS, validateEvidence, type BridgeEvidence, type BridgeMode } from "./matrix.js";
import { buildReport } from "./report.js";

/** Smoke observations remain separate from genuine installed-source bridges. */
export function bridgeEvidence(report: Record<string, unknown>): BridgeEvidence | undefined {
  if (report.sourceProof !== "installed-capture" || !["darwin", "linux"].includes(String(report.platform))) return;
  if (![report.sourceVersion, report.targetVersion].every(v => typeof v === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(v))) return;
  const evidence = report as unknown as BridgeEvidence;
  validateEvidence(evidence);
  return evidence;
}

/** Exploratory peripheral failures must not hide regressions between the hubs. */
export function coreFailures(evidence: BridgeEvidence[], hubs: readonly CliName[], roster: readonly CliName[]): string[] {
  const expected = new Set<string>();
  for (const hub of hubs) for (const other of roster) {
    if (hub === other || !HUBS.some(cli => cli === other)) continue;
    for (const [source, target] of [[hub, other], [other, hub]]) for (const mode of ["native-import", "bootstrap"]) expected.add(`${source}->${target}/${mode}`);
  }
  return [...expected].filter(key => {
    const matching = evidence.filter(run => `${run.source}->${run.target}/${run.mode}` === key);
    return matching.length === 0 || matching.at(-1)!.status !== "pass";
  });
}

/** Runs at most `limit` tasks at once and returns their results in input order. */
export async function inPool<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0, failed = false;
  // After one task throws, the other lanes finish what they hold but start nothing new.
  const lane = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try { results[index] = await task(items[index]!, index); } catch (error) { failed = true; throw error; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  return results;
}

export type ScenarioRunner = (options: Parameters<typeof runInstalledScenario>[0]) => Promise<Record<string, any>>;

export async function runProgram(options: { cledger: string; output: string; runtimeDirectory?: string; hub?: CliName; only?: CliName[]; timeoutMs?: number;
  sourceSnapshots?: Partial<Record<CliName, string>>; concurrency?: number; runScenario?: ScenarioRunner }) {
  await mkdir(options.output, { recursive: true });
  if (options.runtimeDirectory) {
    const manifest = JSON.parse(await readFile(join(options.runtimeDirectory, "runtimes.json"), "utf8"));
    for (const runtime of manifest.runtimes) process.env[`THREADHOP_VERIFY_${String(runtime.cli).toUpperCase().replaceAll("-", "_")}_BINARY`] = runtime.path;
  }
  const concurrency = options.concurrency ?? 1, runScenario = options.runScenario ?? runInstalledScenario;
  const snapshots = new Map<CliName, string>();
  for (const [cli, path] of Object.entries(options.sourceSnapshots ?? {})) {
    const name = parseCliName(cli);
    if (!name || !path || snapshots.has(name)) throw Error(`Invalid or duplicate configured source snapshot: ${cli}`);
    const snapshot = JSON.parse(await readFile(path, "utf8"));
    if (snapshot.proof !== "installed-capture" || snapshot.summary.source !== name) throw Error(`Source snapshot does not establish ${name} installed capture`);
    snapshots.set(name, resolve(path));
  }
  // Each cell is an isolated worker process (own root, HOME and provider port), so
  // cells may run side by side. Results are kept in plan order, not finish order,
  // so the files and coreFailures read the same whatever the concurrency.
  const cells: { order: number; report: Record<string, unknown>; qualified?: BridgeEvidence }[] = [];
  const ordered = () => [...cells].sort((a, b) => a.order - b.order);
  let writing: Promise<void> = Promise.resolve();
  const persist = () => {
    const next = writing.then(async () => {
      const list = ordered(), evidence = list.flatMap(cell => cell.qualified ? [cell.qualified] : []);
      await writeFile(join(options.output, "observations.json"), JSON.stringify(list.map(cell => cell.report), null, 2) + "\n");
      await writeFile(join(options.output, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
      await writeFile(join(options.output, "matrix.json"), JSON.stringify(buildReport(evidence), null, 2) + "\n");
    });
    writing = next.catch(() => {});
    return next;
  };
  /** Runs one cell and returns the source snapshot it captured for its target, if any. */
  const run = async (order: number, source: CliName, target: CliName, mode: BridgeMode, sourceFile?: string) => {
    const binary = process.env[`THREADHOP_VERIFY_${target.toUpperCase().replaceAll("-", "_")}_BINARY`];
    const label = `${source} → ${target} (${mode}, ${sourceFile ? "installed source" : "target smoke"})`, started = Date.now();
    process.stderr.write(`Verifying ${label}\n`);
    const report = await runScenario({ source, target, mode, cledger: options.cledger, outputDirectory: options.output,
      timeoutMs: options.timeoutMs ?? 45_000, ...(binary ? { binary } : {}), ...(sourceFile ? { sourceFile } : {}),
      ...((process.env.THREADHOP_AIDER_PYTHON ?? process.env.THREADHOP_VERIFY_AIDER_BINARY) ? { aiderPython: (process.env.THREADHOP_AIDER_PYTHON ?? process.env.THREADHOP_VERIFY_AIDER_BINARY)! } : {}) });
    const qualified = bridgeEvidence(report);
    cells.push({ order, report, ...(qualified ? { qualified } : {}) });
    // Snapshot discovery is confined to this run's artifacts, never newest-session heuristics.
    const directory = report.artifacts?.length ? dirname(report.artifacts[0]) : undefined;
    const snapshot = directory && (await readdir(directory)).includes("source-snapshot.json") ? join(directory, "source-snapshot.json") : undefined;
    process.stderr.write(`[${report.status}] ${label} ${((Date.now() - started) / 1000).toFixed(0)}s: ${report.reason || "all gates passed"}\n`);
    await persist();
    return snapshot;
  };
  const roster = options.only ?? CLI_CATALOG.map(cli => cli.id);
  const hubs = options.hub ? [options.hub] : [...HUBS];
  // Seed one actual captured stream per source, including hubs. Prefer native
  // import so original visible markers exist in scrollback rather than only a tool.
  const seeds = [...new Set([...roster, ...hubs])].filter(target => !snapshots.has(target));
  await inPool(seeds, concurrency, async (target, index) => {
    const source = target === "codex" ? "claude-code" : "codex";
    const mode = targets[target].supportsNativeImport === false ? "bootstrap" : "native-import";
    const snapshot = await run(2 * index, source, target, mode) ?? (mode === "native-import" ? await run(2 * index + 1, source, target, "bootstrap") : undefined);
    if (snapshot) snapshots.set(target, snapshot);
  });
  const routes: { order: number; source: CliName; target: CliName; mode: BridgeMode }[] = [], visited = new Set<string>();
  for (const hub of hubs) for (const other of roster) for (const [source, target] of [[hub, other], [other, hub]] as [CliName, CliName][]) {
    if (source === target) continue;
    for (const mode of ["native-import", "bootstrap"] as const) {
      const key = `${source}->${target}/${mode}`; if (visited.has(key)) continue; visited.add(key);
      routes.push({ order: 2 * seeds.length + routes.length, source, target, mode });
    }
  }
  // Routes from a source whose seed failed wait until every other route has run:
  // a route into that CLI may capture the snapshot they need.
  const ready = routes.filter(route => snapshots.has(route.source)), late = routes.filter(route => !snapshots.has(route.source));
  const found = await inPool(ready, concurrency, route => run(route.order, route.source, route.target, route.mode, snapshots.get(route.source)));
  ready.forEach((route, index) => { if (found[index] && !snapshots.has(route.target)) snapshots.set(route.target, found[index]!); });
  await inPool(late, concurrency, async route => {
    const sourceFile = snapshots.get(route.source);
    if (sourceFile) return void await run(route.order, route.source, route.target, route.mode, sourceFile);
    cells.push({ order: route.order, report: { source: route.source, target: route.target, mode: route.mode, platform: process.platform, status: "blocked", reason: "No automatically captured installed source snapshot", sourceProof: "unavailable" } });
    await persist();
  });
  const list = ordered();
  return { observations: list.map(cell => cell.report), evidence: list.flatMap(cell => cell.qualified ? [cell.qualified] : []) };
}

async function main() {
  const args = process.argv.slice(2), values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (!["--cledger", "--output", "--runtime-dir", "--hub", "--only", "--timeout-ms", "--sources", "--require-core", "--concurrency"].includes(args[i]!) || !args[i + 1]) throw Error(`Invalid option ${args[i]}`);
    values.set(args[i]!, args[i + 1]!);
  }
  const cledger = values.get("--cledger") ?? process.env.THREADHOP_VERIFY_CLEDGER;
  if (!cledger || !values.get("--output")) throw Error("Usage: program.js --cledger PATH --output DIRECTORY [--runtime-dir DIRECTORY] [--hub CLI] [--only CLI,...] [--concurrency N]");
  const parse = (value: string): CliName => { const cli = parseCliName(value); if (!cli) throw Error(`Unknown CLI ${value}`); return cli; };
  const hub = values.has("--hub") ? parse(values.get("--hub")!) : undefined;
  if (hub && !HUBS.some(id => id === hub)) throw Error("--hub must select Claude, Codex or OpenCode");
  const timeoutMs = Number(values.get("--timeout-ms") ?? 45000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 180000) throw Error("Invalid timeout");
  const concurrency = Number(values.get("--concurrency") ?? 1);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw Error("--concurrency must be an integer from 1 to 16");
  if (values.has("--require-core") && !["true", "false"].includes(values.get("--require-core")!)) throw Error("--require-core must be true or false");
  const result = await runProgram({ cledger: resolve(cledger), output: resolve(values.get("--output")!), timeoutMs, concurrency,
    ...(hub ? { hub } : {}), ...(values.has("--only") ? { only: values.get("--only")!.split(",").map(parse) } : {}),
    ...(values.has("--sources") ? { sourceSnapshots: JSON.parse(await readFile(values.get("--sources")!, "utf8")) } : {}),
    ...(values.has("--runtime-dir") ? { runtimeDirectory: resolve(values.get("--runtime-dir")!) } : {}) });
  // Keep peripheral observations exploratory, with an explicit CI hub contract.
  if (!result.evidence.some(run => run.status === "pass")) process.exitCode = 1;
  if (values.get("--require-core") === "true") {
    const failures = coreFailures(result.evidence, hub ? [hub] : HUBS, values.has("--only") ? values.get("--only")!.split(",").map(parse) : CLI_CATALOG.map(cli => cli.id));
    if (failures.length) { process.stderr.write(`Core bridge regressions or missing evidence: ${failures.join(", ")}\n`); process.exitCode = 1; }
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { process.stderr.write(String(error) + "\n"); process.exitCode = 1; });
