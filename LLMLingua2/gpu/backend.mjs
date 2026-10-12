import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

export class GpuTensor {
    constructor(description, session) {
        this.shape = description.shape;
        this.gpuRef = description.ref;
        this.gpuSession = session;
        this.device = description.device;
        this.cpuData = description.data === undefined ? undefined : Float32Array.from(description.data);
    }
    get data() {
        if (!this.cpuData) throw new Error('Device tensor: explicitly download before using a generic CPU kernel');
        return this.cpuData;
    }
}

export class CudaKernelSession {
    constructor(python) {
        this.sequence = 0;
        this.pending = new Map();
        this.closed = false;
        this.process = spawn(python, ['-u', path.join(path.dirname(fileURLToPath(import.meta.url)), 'worker.py')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        this.process.stderr.on('data', bytes => process.stderr.write(bytes));
        createInterface({ input: this.process.stdout }).on('line', line => {
            try {
                const message = JSON.parse(line);
                const waiter = this.pending.get(message.id);
                this.pending.delete(message.id);
                if (message.error) waiter?.reject(new Error(message.error));
                else waiter?.resolve(message.result);
            } catch (error) { this.fail(error); }
        });
        this.process.on('error', error => this.fail(error));
        this.process.on('exit', code => { this.closed = true; this.fail(new Error(`CUDA kernel process exited: ${code}`)); });
    }
    fail(error) {
        for (const waiter of this.pending.values()) waiter.reject(error);
        this.pending.clear();
    }
    request(command, options = {}) {
        if (this.closed) return Promise.reject(new Error('CUDA kernel session is closed'));
        const id = ++this.sequence;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.process.stdin.write(JSON.stringify({ id, command, ...options })+'\n', error => {
                if (error) { this.pending.delete(id); reject(error); }
            });
        });
    }
    tensor(description) { return new GpuTensor(description, this); }
    wire(tensor) {
        if (!tensor) return null;
        if (tensor.gpuRef !== undefined) {
            if (tensor.gpuSession !== this) throw new Error('Tensor belongs to a different CUDA session');
            return { ref: tensor.gpuRef };
        }
        return { shape: tensor.shape, data: Array.from(tensor.data) };
    }
    async close() {
        if (this.closed) return;
        try { await this.request('close'); }
        finally { this.closed = true; this.process.stdin.end(); }
    }
}

export async function registerCudaKernels(registry, session, panda, operatorNames) {
    const { OnnxOpNode } = await import(pathToFileURL(path.join(panda, 'packages/dev/onnx/dist/index.js')));
    class CudaKernel extends OnnxOpNode {
        outputShapes = [];
        constructor(info) { super(info); this.remoteNode = info.outputs[0]; }
        execute() { throw new Error('CUDA kernels require the native async runtime'); }
        async executeAsync(inputs) {
            const outputs = await session.request('execute', { node: this.remoteNode, inputs: inputs.map(t => session.wire(t)) });
            return outputs.map(t => session.tensor(t));
        }
    }
    for (const operator of operatorNames) registry.register(operator, info => new CudaKernel(info), 100, 'cuda-pytorch-kernel');
}

export function attachCudaInitializers(graph, initializers, session) {
    for (const node of graph.nodes) {
        if (node.nodeType !== 'onnx_initializer') continue;
        const name = node.execute()[0].name;
        if (!initializers[name]) throw new Error(`CUDA initializer missing: ${name}`);
        node.executeAsync = async () => [session.tensor(initializers[name])];
    }
}
