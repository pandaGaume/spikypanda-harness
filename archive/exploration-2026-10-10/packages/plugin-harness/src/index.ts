import { HARNESS_NODES, createHarnessNode } from "./nodes.js";
import { MONITOR_NODES } from "./monitor.js";
import type { HarnessPlugin } from "./plugin-types.js";
import * as harness from "@spiky-panda/harness";
export * from "./nodes.js";
export * from "./graph.js";
export * from "./plugin-types.js";
export * from "./monitor.js";
/** The whole harness library, so a host that loads this bundle runs the same harness the nodes belong to (`HarnessNode.fireAsync` requires its own `HarnessSession`). */
export { harness };

const subPlugins: Record<string, HarnessPlugin> = {};
for (const category of new Set(HARNESS_NODES.map(entry => entry.type.split(":")[0]))) {
    subPlugins[category] = { activate(ctx) {
        for (const entry of HARNESS_NODES.filter(entry => entry.type.startsWith(`${category}:`))) {
            const sample = createHarnessNode(entry.type);
            ctx.nodes.register(entry.type, () => createHarnessNode(entry.type), {
                label: entry.label, category, inputPorts: sample.inputPorts, outputPorts: sample.outputPorts,
            });
        }
    } };
}
// The run monitor: a dashboard tile, no ports, fed by the host running the harness.
subPlugins["Harness.Monitor"] = { activate(ctx) {
    for (const entry of MONITOR_NODES) {
        ctx.nodes.register(entry.type, () => new entry.ctor(), { label: entry.label, category: "Harness.Monitor", inputPorts: [], outputPorts: [] });
    }
} };
const plugin: HarnessPlugin = { activate() {}, subPlugins };
export default plugin;
