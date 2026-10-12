import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { MatMulWorkerPool } from './pool.mjs';
import { registerWorkerMatMul } from './backend.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const panda = process.env.SPIKYPANDA_ROOT ?? path.resolve(root, '../../../spikypanda');
const { OnnxParser, OnnxGraphBuilder, createRegistry } = await import(pathToFileURL(path.join(panda, 'packages/dev/onnx/dist/index.js')));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'results/preoptimized-model.json'), 'utf8'));
const frames = JSON.parse(fs.readFileSync(path.join(root, 'results/frames.json'), 'utf8'));
const registry = createRegistry();
const pool = new MatMulWorkerPool(8);
registerWorkerMatMul(registry,pool);
let matmulMs=0, matmulCalls=0, transposeCacheCalls=0;
for (const operator of new Set(manifest.folds.map(f=>'Transpose'))) {
    if (!registry.has(operator)) throw new Error(`Missing exact export operator: ${operator}`);
}
console.log('Parsing complete ONNX topology');
const model = OnnxParser.parse(fs.readFileSync(path.join(root, 'exports/preoptimized/model.onnx')));
if (!model) throw new Error('ONNX parsing failed');
if (model.nodes.length !== manifest.after.nodes) throw new Error('ONNX node count differs');
const fd = fs.openSync(path.join(root, 'exports/preoptimized/weights.bin'), 'r');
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
for (const node of graph.nodes) {
    if(node.opType==='Transpose') {
        const execute=node.execute.bind(node);
        node.execute=(inputs,context)=>{const outputs=execute(inputs,context);if(context?.nodeState?.transposeCache)transposeCacheCalls++;return outputs;};
    }
    if(node.opType!=='MatMul')continue;
    const execute=node.executeAsync.bind(node);
    node.executeAsync=async(inputs)=>{const t=performance.now();const result=await execute(inputs);matmulMs+=performance.now()-t;matmulCalls++;return result;};
}
const reference=JSON.parse(fs.readFileSync(path.join(root,'results/spikypanda.json'),'utf8'));
const outputs={},measurements={};
const median=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
try {
    for (const frame of frames) {
        const feeds=new Map(Object.entries(frame.inputs).map(([name,value])=>[name,{shape:value.shape,data:Float32Array.from(value.data)}]));
        const samples=[];let data,shape;
        for(let iteration=0;iteration<4;iteration++){
            matmulMs=0;matmulCalls=0;transposeCacheCalls=0;
            const t=performance.now();const tensor=(await graph.inferAsync(feeds)).get('logits');
            if(!tensor)throw new Error('Native async graph produced no logits');
            data=Array.from(tensor.data);shape=tensor.shape;
            const seconds=(performance.now()-t)/1000;
            if(transposeCacheCalls)throw new Error('Preoptimized model activated a runtime Transpose cache');
            if(!data.every(Number.isFinite))throw new Error('Non-finite logits');
            if(JSON.stringify(shape)!==JSON.stringify(reference[frame.key].shape))throw new Error('Output shape changed');
            let maxError=0,mismatches=0;
            for(let i=0;i<data.length;i++){maxError=Math.max(maxError,Math.abs(data[i]-reference[frame.key].data[i]));if(data[i]!==reference[frame.key].data[i])mismatches++;}
            if(mismatches)throw new Error(`Logits changed against generic reference: ${mismatches}, max error ${maxError}`);
            if(iteration>0)samples.push({seconds,matmul_seconds:matmulMs/1000,other_seconds:seconds-matmulMs/1000,matmul_calls:matmulCalls,transpose_cache_calls:transposeCacheCalls,max_absolute_error_against_generic:maxError,unequal_values_against_generic:mismatches});
            console.log(`${frame.key.slice(0,10)} ${frame.shape} ${iteration===0?'warmup':`#${iteration}`}: ${seconds.toFixed(3)} s; MatMul ${(matmulMs/1000).toFixed(3)} s; exact reference match`);
        }
        const seconds=median(samples.map(s=>s.seconds));
        outputs[frame.key]={shape,data,seconds};
        measurements[frame.key]={shape:frame.shape,samples,median_seconds:seconds,reference_seconds:reference[frame.key].seconds,speedup:reference[frame.key].seconds/seconds};
        fs.writeFileSync(path.join(root,'results/spikypanda-preoptimized.json'),JSON.stringify(outputs,null,2));
        fs.writeFileSync(path.join(root,'results/preoptimized-model-benchmark.json'),JSON.stringify({status:'running',frames:measurements},null,2));
    }
    const files=fs.readdirSync(path.join(root,'matmul')).filter(f=>f.endsWith('.mjs')).map(f=>path.join(root,'matmul',f));
    fs.writeFileSync(path.join(root,'results/preoptimized-model-benchmark.json'),JSON.stringify({status:'passed',node:process.version,cpu:os.cpus()[0].model,workers:8,warmups:1,repetitions:3,
        backend:'Preoptimized ONNX weights; MatMul workers; generic optimized broadcast and dynamic Transpose; zero runtime Transpose cache calls; native ComputeGraph.inferAsync',
        packing:'B packed and copied to shared memory every MatMul call; no immutable weight packing cache',
        reference:'Previous generic full model single-pass measurements, same exact export and inputs',
        graph_nodes:graph.nodes.length,initializers:model.initializers.length,frames:measurements,
        native_source_sha256:Object.fromEntries(['core/src/graph/graph.optimizer.ts','onnx/src/onnx/optimization/constant-transpose.optimizer.ts','core/src/compute/compute.interfaces.ts','core/src/compute/compute.node.base.ts','onnx/src/onnx/graph-builder.ts','onnx/src/onnx/ops/matrix.ts','onnx/src/onnx/ops/tensor-utils.ts'].map(f=>[f,createHash('sha256').update(fs.readFileSync(path.join(panda,'packages/dev',f))).digest('hex')])),
        source_sha256:Object.fromEntries(files.map(f=>[path.relative(root,f),createHash('sha256').update(fs.readFileSync(f)).digest('hex')])),
        preoptimized_model_manifest_sha256:createHash('sha256').update(fs.readFileSync(path.join(root,'results/preoptimized-model.json'))).digest('hex'),
        reference_logits_sha256:createHash('sha256').update(fs.readFileSync(path.join(root,'results/spikypanda.json'))).digest('hex')},null,2));
} finally {await pool.close();}
