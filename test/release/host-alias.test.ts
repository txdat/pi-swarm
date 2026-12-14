import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Pi loads extensions through jiti with an alias table that maps each host package's root
 * specifier to the host's own copy. A copy of the same package on the walk-up path from `dist/`
 * wins over that alias, so the extension would run a second, possibly older SDK next to the host's.
 * The SDK used for typecheck and tests therefore lives in `devtools/node_modules`, and these checks
 * keep it from coming back onto the runtime path.
 */

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const HOST_PACKAGES = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;

const filesUnder = async (dir: string, ext: RegExp): Promise<string[]> => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && ext.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
};

/** Every import of a host package that is not its root specifier, which the alias table lacks. */
const deepHostImports = async (files: string[]): Promise<string[]> => {
  const found: string[] = [];
  for (const file of files) {
    for (const [, specifier] of (await readFile(file, "utf8")).matchAll(SPECIFIER)) {
      if (!specifier || HOST_PACKAGES.includes(specifier)) {
        continue;
      }
      if (/^@earendil-works\//.test(specifier) || /^typebox(?:\/|$)/.test(specifier)) {
        found.push(`${path.relative(repoRoot, file)}: ${specifier}`);
      }
    }
  }
  return found;
};

test("no host package is installed on the runtime resolution path of dist/", () => {
  for (const name of [...HOST_PACKAGES, "@earendil-works"]) {
    assert.equal(
      existsSync(path.join(repoRoot, "node_modules", name)),
      false,
      `node_modules/${name} would shadow the host's aliased copy; reinstall the root without it`,
    );
  }
});

test("host packages are optional peers, never installed dependencies", async () => {
  const manifest = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
  for (const name of HOST_PACKAGES) {
    assert.equal(manifest.peerDependencies?.[name], "*", `${name} must stay a peer dependency`);
    assert.equal(manifest.peerDependenciesMeta?.[name]?.optional, true, `${name} must be optional`);
    assert.equal(manifest.dependencies?.[name], undefined);
    assert.equal(manifest.devDependencies?.[name], undefined);
  }
});

test("src/ and dist/ import host packages only by their root specifier", async () => {
  const dist = path.join(repoRoot, "dist");
  assert.ok(existsSync(dist), "dist/ is missing; run npm run build before this check");
  const files = [
    ...(await filesUnder(path.join(repoRoot, "src"), /\.ts$/)),
    ...(await filesUnder(dist, /\.js$/)),
  ];
  assert.ok(
    files.some((file) => file.startsWith(dist)),
    "dist/ holds no built JavaScript",
  );
  assert.deepEqual(await deepHostImports(files), []);
});
