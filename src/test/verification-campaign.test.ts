import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { opencodePluginDependencies } from "../verification/campaign.js";

async function fakeOpencode(output: string) {
  const directory = await mkdtemp(join(tmpdir(), "threadhop-fake-opencode-"));
  const binary = join(directory, "opencode");
  await writeFile(binary, `#!/bin/sh\necho '${output}'\n`, { mode: 0o755 });
  return { directory, binary };
}

test("OpenCode plugin dependencies are installed once at the binary's own version", async () => {
  const { directory, binary } = await fakeOpencode("1.18.33");
  const installs: string[] = [];
  const install = async (target: string) => {
    installs.push(target);
    await writeFile(join(target, "package-lock.json"), "{}");
    await mkdir(join(target, "node_modules", "@opencode-ai", "plugin"), { recursive: true });
    return { code: 0, stdout: "", stderr: "", timedOut: false };
  };
  const cache = join(directory, "cache");
  const [first, second] = await Promise.all([opencodePluginDependencies(binary, cache, install), opencodePluginDependencies(binary, cache, install)]);
  assert.equal(first, join(cache, "opencode-plugin-1.18.33"));
  assert.equal(second, first);
  assert.equal(installs.length, 1, "concurrent cells share one install");
  assert.deepEqual(JSON.parse(await readFile(join(first!, "package.json"), "utf8")), { dependencies: { "@opencode-ai/plugin": "1.18.33" } });
});

test("cells keep OpenCode's own install when the preinstall is unavailable", async () => {
  const unversioned = await fakeOpencode("no version here");
  let installs = 0;
  const install = async () => { installs++; return { code: 0, stdout: "", stderr: "", timedOut: false }; };
  assert.equal(await opencodePluginDependencies(unversioned.binary, join(unversioned.directory, "cache"), install), undefined);
  assert.equal(installs, 0);
  const offline = await fakeOpencode("1.18.33");
  const failing = async () => ({ code: 1, stdout: "", stderr: "npm ERR! network", timedOut: false });
  assert.equal(await opencodePluginDependencies(offline.binary, join(offline.directory, "cache"), failing), undefined);
});
