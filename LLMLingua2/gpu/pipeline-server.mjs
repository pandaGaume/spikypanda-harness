import { createInterface } from 'node:readline';
import { createCudaGraph } from './graph.mjs';

const bootStart = performance.now();
const { graph, session, loaded } = await createCudaGraph();
console.log(JSON.stringify({ ready:true, device:loaded.gpu, torch:loaded.torch, node:process.version,
    node_startup_seconds:(performance.now()-bootStart)/1000, graph_nodes:graph.nodes.length }));
try {
    for await (const line of createInterface({input:process.stdin})) {
        const request = JSON.parse(line);
        if (request.command === 'close') { console.log(JSON.stringify({closed:true})); break; }
        try {
            if (request.command !== 'infer') throw new Error('Unknown benchmark request');
            const start = performance.now();
            await session.request('begin');
            const feeds = new Map(Object.entries(request.inputs).map(([k,v])=>[k,{shape:v.shape,data:Float32Array.from(v.data)}]));
            const tensor = (await graph.inferAsync(feeds)).get('logits');
            if (!tensor?.gpuRef) throw new Error('Native graph did not produce CUDA logits');
            const result = await session.request('download',{ref:tensor.gpuRef});
            console.log(JSON.stringify({shape:result.shape,data:result.data,seconds:(performance.now()-start)/1000}));
        } catch (error) { console.log(JSON.stringify({error:error.message})); }
    }
} finally { await session.close(); }
