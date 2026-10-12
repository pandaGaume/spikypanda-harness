import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CudaKernelSession, registerCudaKernels, attachCudaInitializers } from './backend.mjs';

export async function createCudaGraph() {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const panda = process.env.SPIKYPANDA_ROOT ?? path.resolve(root, '../../../spikypanda');
    const python = path.join(root, '.venv/Scripts/python.exe');
    const { OnnxParser, OnnxGraphBuilder, createRegistry } = await import(pathToFileURL(path.join(panda, 'packages/dev/onnx/dist/index.js')));
    const model = OnnxParser.parse(fs.readFileSync(path.join(root,'exports/model.onnx')));
    if (!model) throw new Error('ONNX parser failed');
    const session = new CudaKernelSession(python);
    try {
        const loaded = await session.request('init', { model: path.join(root,'exports/model.onnx') });
        const registry = createRegistry();
        await registerCudaKernels(registry, session, panda, [...new Set(model.nodes.map(n=>n.opType))]);
        const fd = fs.openSync(path.join(root,'exports/weights.bin'),'r');
        let graph;
        try {
            ({graph} = new OnnxGraphBuilder(registry).build(model, { resolveExternalData(init) {
                if (init.externalData.get('location') !== 'weights.bin') throw new Error('Unexpected external resource');
                const bytes = Buffer.allocUnsafe(Number(init.externalData.get('length')));
                let read = 0, offset = Number(init.externalData.get('offset'));
                while (read < bytes.length) {
                    const count = fs.readSync(fd,bytes,read,bytes.length-read,offset+read);
                    if (!count) throw new Error('Truncated weights');
                    read += count;
                }
                return bytes;
            }}));
        } finally { fs.closeSync(fd); }
        attachCudaInitializers(graph, loaded.initializers, session);
        return { graph, session, loaded };
    } catch (error) { await session.close(); throw error; }
}
