import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const root = path.dirname(fileURLToPath(import.meta.url));
const panda = process.env.SPIKYPANDA_ROOT ?? path.resolve(root, '../../../spikypanda');
const { OnnxParser, OnnxGraphBuilder, createRegistry } = await import(pathToFileURL(path.join(panda, 'packages/dev/onnx/dist/index.js')));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'results/manifest.json'), 'utf8'));
const frames = JSON.parse(fs.readFileSync(path.join(root, 'results/frames.json'), 'utf8'));
const registry = createRegistry();
for (const operator of Object.keys(manifest.operators)) {
    if (!registry.has(operator)) throw new Error(`Missing exact export operator: ${operator}`);
}
console.log('Parsing complete ONNX topology');
const model = OnnxParser.parse(fs.readFileSync(path.join(root, 'exports/model.onnx')));
if (!model) throw new Error('ONNX parsing failed');
if (model.nodes.length !== manifest.node_count) throw new Error('ONNX node count differs');
const fd = fs.openSync(path.join(root, 'exports/weights.bin'), 'r');
const started = performance.now();
const { graph } = new OnnxGraphBuilder(registry).build(model, {
    resolveExternalData(initializer) {
        if (initializer.externalData.get('location') !== 'weights.bin') throw new Error('Unexpected external resource');
        const offset = Number(initializer.externalData.get('offset'));
        const length = Number(initializer.externalData.get('length'));
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) throw new Error('Invalid external range');
        const bytes = Buffer.allocUnsafe(length);
        let read = 0;
        while (read < length) {
            const count = fs.readSync(fd, bytes, read, length - read, offset + read);
            if (!count) throw new Error('External tensor is truncated');
            read += count;
        }
        return bytes;
    }
});
fs.closeSync(fd);
console.log(`Loaded all ${model.initializers.length} initializers, ${graph.nodes.length} native nodes in ${((performance.now() - started) / 1000).toFixed(1)} s`);
const outputs = {};
for (const frame of frames) {
    console.log(`Executing ${frame.key.slice(0, 10)}, batch/sequence ${frame.shape}`);
    const feeds = new Map(Object.entries(frame.inputs).map(([name, value]) => [name, { shape: value.shape, data: Float32Array.from(value.data) }]));
    const t = performance.now();
    const tensor = graph.infer(feeds).get('logits');
    if (!tensor) throw new Error('The native graph produced no logits');
    if (Array.from(tensor.data).some(value => !Number.isFinite(value))) throw new Error('Non-finite native logits');
    outputs[frame.key] = { shape: tensor.shape, data: Array.from(tensor.data), seconds: (performance.now() - t) / 1000 };
    fs.writeFileSync(path.join(root, 'results/spikypanda.json'), JSON.stringify(outputs, null, 2));
    console.log(`Completed in ${outputs[frame.key].seconds.toFixed(1)} s`);
}
const sourceFiles = ['packages/dev/core/src/compute/compute.node.base.ts', 'packages/dev/core/src/compute/compute.graph.ts',
    ...fs.readdirSync(path.join(panda, 'packages/dev/onnx/src/onnx/ops')).filter(f => f.endsWith('.ts')).map(f => `packages/dev/onnx/src/onnx/ops/${f}`),
    'packages/dev/onnx/src/onnx/onnx-parser.ts', 'packages/dev/onnx/src/onnx/graph-builder.ts', 'packages/dev/onnx/src/onnx/registry.ts'];
fs.writeFileSync(path.join(root, 'results/native-runtime.json'), JSON.stringify({ node: process.version,
    runtime: 'SpikyPanda ComputeGraph.infer, generic registered ONNX kernels',
    source_sha256: Object.fromEntries(sourceFiles.map(f => [f, createHash('sha256').update(fs.readFileSync(path.join(panda, f))).digest('hex')])) }, null, 2));
console.log('Native full-model execution complete');
