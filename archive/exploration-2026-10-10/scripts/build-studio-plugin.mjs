/**
 * The harness plugin for the SpikyPanda studio (node editor v2), as one
 * bundle: the twelve harness nodes, the run monitor tile, and the harness
 * library itself (`SpkPluginHarness.harness`), so the page that hosts the
 * studio runs the same harness the nodes belong to. Core is the studio's
 * (`globalThis.SpikypandaCore`), never bundled: node classes must share the
 * studio's `RuntimeNode`, or the editor would not recognise them.
 *
 *     node scripts/build-studio-plugin.mjs [--out <file>]
 *
 * Default output: packages/plugin-harness/bundle/SpkPluginHarness.studio.js.
 * The studio host copies it next to its other plugins as SpkPluginHarness.js.
 */
import { build } from "esbuild";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const outfile = outIndex >= 0 && args[outIndex + 1] ? resolve(args[outIndex + 1]) : resolve(root, "packages/plugin-harness/bundle/SpkPluginHarness.studio.js");
const harnessEntry = resolve(root, "packages/harness/dist/index.js");

await build({
    entryPoints: [resolve(root, "packages/plugin-harness/dist/index.js")],
    outfile,
    bundle: true,
    sourcemap: true,
    target: "es2022",
    format: "iife",
    globalName: "SpkPluginHarness",
    logLevel: "info",
    alias: { "@spiky-panda/harness": harnessEntry, "reflect-metadata": createRequire(require.resolve("@spiky-panda/core")).resolve("reflect-metadata") },
    plugins: [
        {
            name: "studio-core",
            setup(builder) {
                builder.onResolve({ filter: /^(@spiky-panda\/core|spikypanda-core)$/ }, () => ({ path: "core", namespace: "studio" }));
                builder.onLoad({ filter: /.*/, namespace: "studio" }, () => ({
                    contents: 'if (!globalThis.SpikypandaCore) throw new Error("Load spikypanda-core.js before SpkPluginHarness.js"); module.exports = globalThis.SpikypandaCore;',
                    loader: "js",
                }));
                // The editor's types are compile-time only for this plugin.
                builder.onResolve({ filter: /^@spikypanda\/nodeeditor$/ }, () => ({ path: "editor", namespace: "studio-editor" }));
                builder.onLoad({ filter: /.*/, namespace: "studio-editor" }, () => ({ contents: "module.exports = globalThis.NODEEDITOR ?? {};", loader: "js" }));
            },
        },
    ],
});
console.log(`studio plugin bundle: ${outfile}`);
