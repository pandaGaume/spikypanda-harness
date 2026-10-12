import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCudaGraph } from './graph.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frames = JSON.parse(fs.readFileSync(path.join(root, 'results/frames.json'),'utf8'));
const { graph, session, loaded } = await createCudaGraph();
const outputs = {}, timings = {};
try {
    console.log(`Native graph: ${graph.nodes.length} nodes, isolated CUDA registry`);
    for (const frame of frames) {
        const feeds = new Map(Object.entries(frame.inputs).map(([k,v])=>[k,{shape:v.shape,data:Float32Array.from(v.data)}]));
        const samples = [];
        let output;
        for (let iteration=0; iteration<4; iteration++) {
            await session.request('begin');
            const start = performance.now();
            const logits = (await graph.inferAsync(feeds)).get('logits');
            if (!logits?.gpuRef) {
                throw new Error('Native async graph did not produce a CUDA tensor');
            }
            output = await session.request('download',{ref:logits.gpuRef});
            const seconds = (performance.now()-start)/1000;
            if (iteration>0) samples.push(seconds);
            console.log(`${frame.key.slice(0,10)} ${frame.shape}, ${iteration===0?'warmup':'measured'}: ${seconds.toFixed(3)} s`);
        }
        const seconds = [...samples].sort((a,b)=>a-b)[1];
        outputs[frame.key] = { shape:output.shape, data:output.data, seconds };
        timings[frame.key] = { samples_seconds:samples, median_seconds:seconds, cuda_event_span_ms:output.cuda_event_span_ms,
            calls:output.calls, peak_cuda_bytes:output.peak_cuda_bytes, weight_uploads:output.weight_uploads, output_downloads:output.output_downloads };
        fs.writeFileSync(path.join(root,'results/spikypanda-gpu.json'),JSON.stringify(outputs,null,2));
    }
    fs.writeFileSync(path.join(root,'results/gpu-benchmark.json'),JSON.stringify({device:loaded.gpu,torch:loaded.torch,tf32:loaded.tf32,
        backend:'PyTorch CUDA kernels called individually by SpikyPanda ComputeGraph.inferAsync', warmups:1, repetitions:3,
        node:process.version, frames:timings },null,2));
} finally { await session.close(); }
