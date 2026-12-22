import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bridgeEvidence, coreFailures, inPool, runProgram, type ScenarioRunner } from "../verification/program.js";
import type { CliName } from "../types.js";
import { requiredGates } from "../verification/matrix.js";

test("campaign promotion refuses fixture sources and incomplete or inexact evidence", () => {
  const report = { source: "pi", target: "codex", platform: "darwin", mode: "bootstrap", sourceVersion: "0.87.1", targetVersion: "0.159.0",
    tier: "scripted", terminal: "interactive", status: "pass", sourceProof: "installed-capture", observedAt: "2026-10-06T00:00:00Z",
    artifacts: ["terminal.log"], gates: Object.fromEntries(requiredGates("bootstrap").map(gate => [gate, true])) };
  assert(bridgeEvidence(report));
  assert.equal(bridgeEvidence({ ...report, sourceProof: "canonical-fixture" }), undefined);
  assert.equal(bridgeEvidence({ ...report, targetVersion: "unknown" }), undefined);
  assert.throws(() => bridgeEvidence({ ...report, gates: { lineage: true } }), /every required gate/);
});

test("CI requires every selected hub direction and mode, even when peripheral bridges pass", () => {
  const evidence = [] as Parameters<typeof coreFailures>[0];
  assert.equal(coreFailures(evidence, ["codex"], ["claude-code", "pi"]).length, 4);
  for (const [source, target] of [["codex", "claude-code"], ["claude-code", "codex"]] as const) for (const mode of ["native-import", "bootstrap"] as const) {
    evidence.push({ source, target, mode, status: "pass" } as typeof evidence[number]);
  }
  assert.deepEqual(coreFailures(evidence, ["codex"], ["claude-code", "pi"]), []);
  evidence.push({ source: "codex", target: "claude-code", mode: "bootstrap", status: "fail" } as typeof evidence[number]);
  assert.deepEqual(coreFailures(evidence, ["codex"], ["claude-code", "pi"]), ["codex->claude-code/bootstrap"]);
});

test("the pool caps tasks in flight and returns results in input order", async () => {
  let active = 0, peak = 0;
  const results = await inPool([5, 1, 4, 2, 3], 2, async (delay, index) => {
    active++; peak = Math.max(peak, active);
    await new Promise(done => setTimeout(done, delay));
    active--;
    return index;
  });
  assert.deepEqual(results, [0, 1, 2, 3, 4]);
  assert.equal(peak, 2);
  let started = 0;
  await assert.rejects(inPool([1, 2, 3, 4], 1, async item => { started++; if (item === 2) throw Error("boom"); }), /boom/);
  assert.equal(started, 2, "no new task starts after one fails");
});

async function scriptedCampaign(concurrency: number, never: CliName[] = [], seedFails: CliName[] = []) {
  const output = await mkdtemp(join(tmpdir(), "threadhop-program-"));
  const calls: string[] = [];
  let active = 0, peak = 0;
  const runScenario: ScenarioRunner = async options => {
    active++; peak = Math.max(peak, active);
    const label = `${options.source}->${options.target}/${options.mode}`;
    calls.push(`${options.sourceFile ? "route" : "seed"} ${label}`);
    // Cells finish out of plan order, as real CLIs do.
    await new Promise(done => setTimeout(done, (label.length * 7) % 5));
    const directory = await mkdtemp(join(output, "cell-"));
    const captured = !never.includes(options.target) && !(seedFails.includes(options.target) && !options.sourceFile);
    if (captured) await writeFile(join(directory, "source-snapshot.json"), "{}");
    active--;
    return { source: options.source, target: options.target, mode: options.mode, status: captured ? "pass" : "fail", artifacts: [join(directory, "terminal.log")] };
  };
  const result = await runProgram({ cledger: "unused", output, hub: "codex", only: ["claude-code", "pi", "goose"], concurrency, runScenario });
  const routes = result.observations.map(report => `${report.source}->${report.target}/${report.mode}:${report.status}`);
  const persisted = JSON.parse(await readFile(join(output, "observations.json"), "utf8")) as Record<string, unknown>[];
  return { routes, persisted: persisted.map(report => `${report.source}->${report.target}/${report.mode}:${report.status}`), calls, peak };
}

test("concurrent cells keep the sequential plan order and seed every source first", async () => {
  const sequential = await scriptedCampaign(1), concurrent = await scriptedCampaign(3);
  assert.equal(sequential.peak, 1);
  assert.equal(concurrent.peak, 3);
  assert.deepEqual(concurrent.routes, sequential.routes);
  assert.deepEqual(concurrent.persisted, concurrent.routes);
  const lastSeed = concurrent.calls.map(call => call.startsWith("seed")).lastIndexOf(true), firstRoute = concurrent.calls.findIndex(call => call.startsWith("route"));
  assert(lastSeed < firstRoute, "routes need every seeded snapshot");
});

test("a source whose seed failed uses the snapshot a route into it captured, else stays blocked", async () => {
  const { routes } = await scriptedCampaign(3, ["goose"], ["pi"]);
  assert(routes.includes("pi->codex/native-import:pass"), "pi was captured by codex->pi");
  assert(routes.includes("goose->codex/bootstrap:blocked"));
  assert.deepEqual(routes.filter(route => route.startsWith("codex->pi/")),
    ["codex->pi/native-import:fail", "codex->pi/bootstrap:fail", "codex->pi/native-import:pass", "codex->pi/bootstrap:pass"]);
});
