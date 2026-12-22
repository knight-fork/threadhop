import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_CATALOG } from "../cli-catalog.js";
import { parseCliName, type CliName } from "../types.js";
import { isolatedEnvironment, runProcess } from "./process.js";
import type { BridgeMode } from "./matrix.js";
import { validateLocalModel, validateInferenceProvider, type LocalModelConfig } from "./local-model.js";
import type { WorkerOptions } from "./worker.js";

const pluginDependencies = new Map<string, Promise<string | undefined>>();

/**
 * OpenCode installs `@opencode-ai/plugin` into its config directory the first time
 * it starts with a plugin. In a fresh profile that embedded install can hang with
 * its registry sockets open: `opencode models` times out and the TUI never draws
 * (OpenCode 1.18.33, December 2026). With the install already in place it starts
 * in a second. A profile that has run OpenCode before has done this install, so
 * every OpenCode cell starts from the same dependencies, installed once with npm.
 * Returns undefined, leaving cells as they were, when the install is unavailable.
 */
export function opencodePluginDependencies(binary: string, cache: string,
  install = (directory: string) => runProcess("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts"], { cwd: directory, env: process.env, timeoutMs: 300_000 })) {
  let pending = pluginDependencies.get(binary);
  if (!pending) { pending = installPluginDependencies(binary, cache, install); pluginDependencies.set(binary, pending); }
  return pending;
}

async function installPluginDependencies(binary: string, cache: string, install: (directory: string) => ReturnType<typeof runProcess>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "threadhop-opencode-")));
  try {
    const probe = await runProcess(binary, ["--version"], { cwd: home, env: isolatedEnvironment(home, process.env.PATH ?? "/usr/bin:/bin"), timeoutMs: 30_000 });
    const version = probe.stdout.match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0];
    if (probe.code !== 0 || !version) return;
    const directory = join(cache, `opencode-plugin-${version}`), complete = join(directory, ".complete");
    if (await stat(complete).then(() => true, () => false)) return directory;
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ dependencies: { "@opencode-ai/plugin": version } }, null, 2) + "\n");
    const result = await install(directory);
    if (result.code !== 0 || result.timedOut) {
      process.stderr.write(`Could not preinstall OpenCode plugin dependencies (${result.code}, timeout=${result.timedOut}): ${result.stderr.slice(-500)}\n`);
      return;
    }
    await writeFile(complete, "");
    return directory;
  } catch (error) {
    process.stderr.write(`Could not preinstall OpenCode plugin dependencies: ${String(error)}\n`);
    return;
  } finally { await rm(home, { recursive: true, force: true }); }
}

export async function runInstalledScenario(options: {
  target: CliName; source: CliName; mode: BridgeMode; cledger: string; binary?: string; sourceFile?: string;
  outputDirectory: string; timeoutMs?: number; aiderPython?: string; localModel?: LocalModelConfig;
}) {
  await mkdir(options.outputDirectory, { recursive: true });
  const root = await realpath(await mkdtemp(join(options.outputDirectory, `${options.source}-to-${options.target}-${options.mode}-`)));
  const bin = join(root, "bin");
  for (const path of [bin, join(root, "tmp")]) await mkdir(path, { recursive: true });
  const command = CLI_CATALOG.find(cli => cli.id === options.target)!.command;
  if (options.binary) await symlink(await realpath(options.binary), join(bin, command));
  if (options.target === "opencode") {
    const dependencies = await opencodePluginDependencies(options.binary ? await realpath(options.binary) : command, join(options.outputDirectory, ".dependencies"));
    if (dependencies) {
      const config = join(root, "config", "opencode");
      await mkdir(config, { recursive: true });
      for (const file of ["package.json", "package-lock.json"]) await copyFile(join(dependencies, file), join(config, file));
      await symlink(join(dependencies, "node_modules"), join(config, "node_modules"));
    }
  }
  const cledger = await realpath(options.cledger);
  await writeFile(join(bin, "cledger"), `#!${process.execPath}\nimport(${JSON.stringify(cledger)});\n`, { mode: 0o755 });
  const env = isolatedEnvironment(root, `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`);
  delete env.CI; delete env.NO_COLOR;
  Object.assign(env, { TERM: "xterm-256color", THREADHOP_HOME: join(root, ".threadhop") });
  if (options.aiderPython) env.THREADHOP_AIDER_PYTHON = resolve(options.aiderPython);
  if (options.localModel) {
    validateInferenceProvider(options.localModel);
    if (options.localModel.tier === "usual-provider") {
      if (!process.env.THREADHOP_VERIFY_PROVIDER_API_KEY) throw Error("Set the dedicated THREADHOP_VERIFY_PROVIDER_API_KEY explicitly for a paid canary");
      env.THREADHOP_VERIFY_PROVIDER_API_KEY = process.env.THREADHOP_VERIFY_PROVIDER_API_KEY;
    }
  }
  const spec: WorkerOptions = { root, source: options.source, target: options.target, mode: options.mode, cledger,
    ...(options.localModel ? { localModel: options.localModel } : {}), ...(options.sourceFile ? { sourceFile: await realpath(options.sourceFile) } : {}), ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) };
  const input = join(root, "options.json");
  await writeFile(input, JSON.stringify(spec), { mode: 0o600 });
  const worker = fileURLToPath(new URL("./worker.js", import.meta.url));
  const result = await runProcess(process.execPath, [worker, input], { cwd: root, env, timeoutMs: (options.timeoutMs ?? 60_000) * 2 + 90_000 });
  await writeFile(join(root, "worker.stderr.log"), result.stderr);
  try { return JSON.parse(await readFile(join(root, "report.json"), "utf8")); }
  catch { return { source: options.source, target: options.target, mode: options.mode, status: "fail", reason: `Worker produced no report (${result.code}, deadline=${result.timedOut})`, artifacts: [join(root, "worker.stderr.log")] }; }
}

async function main() {
  const args = process.argv.slice(2);
  let selected: CliName[] = CLI_CATALOG.map(cli => cli.id), source: CliName = "claude-code", mode: BridgeMode = "bootstrap";
  let output = join(tmpdir(), "threadhop-installed-evidence"), cledger = process.env.THREADHOP_VERIFY_CLEDGER, timeoutMs = 60_000, sourceFile: string | undefined, localModel: LocalModelConfig | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i], value = args[++i];
    if (!value) throw Error(`Missing value for ${arg}`);
    if (arg === "--only") selected = value.split(",").map(value => { const name = parseCliName(value); if (!name) throw Error(`Unknown CLI ${value}`); return name; });
    else if (arg === "--source") { const name = parseCliName(value); if (!name) throw Error(`Unknown source ${value}`); source = name; }
    else if (arg === "--mode") { if (value !== "bootstrap" && value !== "native-import") throw Error("Mode must be bootstrap or native-import"); mode = value; }
    else if (arg === "--output") output = resolve(value);
    else if (arg === "--cledger") cledger = resolve(value);
    else if (arg === "--local-model") { localModel = JSON.parse(await readFile(value, "utf8")); validateLocalModel(localModel!); }
    else if (arg === "--provider-config") { localModel = JSON.parse(await readFile(value, "utf8")); validateInferenceProvider(localModel!); }
    else if (arg === "--source-file") sourceFile = resolve(value);
    else if (arg === "--timeout-ms") { timeoutMs = Number(value); if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 180000) throw Error("Timeout must be 1000–180000 milliseconds"); }
    else throw Error(`Unknown option ${arg}`);
  }
  if (!cledger) throw Error("Supply --cledger /path/to/merged-cledger/dist/cli.js (or THREADHOP_VERIFY_CLEDGER)");
  const reports = [];
  for (const target of selected) {
    if (source === target) continue;
    const binary = process.env[`THREADHOP_VERIFY_${target.toUpperCase().replaceAll("-", "_")}_BINARY`];
    process.stderr.write(`Verifying ${source} → ${target} (${mode})\n`);
    const report = await runInstalledScenario({ source, target, mode, cledger, outputDirectory: output, timeoutMs, ...(localModel ? { localModel } : {}),
      ...(binary ? { binary } : {}), ...(sourceFile ? { sourceFile } : {}), ...((process.env.THREADHOP_AIDER_PYTHON ?? process.env.THREADHOP_VERIFY_AIDER_BINARY) ? { aiderPython: (process.env.THREADHOP_AIDER_PYTHON ?? process.env.THREADHOP_VERIFY_AIDER_BINARY)! } : {}) });
    reports.push(report);
    process.stderr.write(`[${report.status}] ${report.target}: ${report.reason || "all gates passed"}\n`);
    await mkdir(output, { recursive: true });
    await writeFile(join(output, "campaign.json"), JSON.stringify(reports, null, 2) + "\n");
  }
  process.stdout.write(JSON.stringify(reports, null, 2) + "\n");
  process.exitCode = reports.some(report => report.status === "fail") ? 1 : reports.some(report => report.status === "blocked") ? 2 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { process.stderr.write(String(error) + "\n"); process.exitCode = 1; });
