import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { PerformanceObserver } from 'node:perf_hooks';
import { MatMulWorkerPool } from './pool.mjs';
import { registerWorkerMatMul } from './backend.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const panda = process.env.SPIKYPANDA_ROOT ?? path.resolve(root, '../../../spikypanda');
const { OnnxParser, OnnxGraphBuilder, createRegistry } = await import(pathToFileURL(path.join(panda, 'packages/dev/onnx/dist/index.js')));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'results/manifest.json'), 'utf8'));
const frames = JSON.parse(fs.readFileSync(path.join(root, 'results/frames.json'), 'utf8'));
const registry = createRegistry();
const pool = new MatMulWorkerPool(8);
registerWorkerMatMul(registry,pool);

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

const reference=JSON.parse(fs.readFileSync(path.join(root,'results/spikypanda.json'),'utf8'));
let records=[];
const gcEvents=[];
const observer=new PerformanceObserver(list=>{for(const e of list.getEntries())gcEvents.push({start_ms:e.startTime,duration_ms:e.duration,kind:e.detail?.kind});});
observer.observe({entryTypes:['gc']});
for(const [index,node] of graph.nodes.entries()){
    const record=(inputs,outputs,start)=>{
        const elapsed=performance.now()-start;
        records.push({index,id:String(node.outputNames?.[0] ?? node.id ?? index),opType:node.opType ?? 'InitializerOrInput',seconds:elapsed/1000,
            input_shapes:inputs.map(x=>x?.shape ?? null),output_shapes:outputs.map(x=>x?.shape ?? null),
            output_elements:outputs.reduce((sum,x)=>sum+(x?.shape?.reduce((a,b)=>a*b,1) ?? 0),0)});
        return outputs;
    };
    if(typeof node.executeAsync==='function'){
        const execute=node.executeAsync.bind(node);
        node.executeAsync=async(inputs,context)=>{const t=performance.now();return record(inputs,await execute(inputs,context),t);};
    }else if(typeof node.execute==='function'){
        const execute=node.execute.bind(node);
        node.execute=(inputs,context)=>{const t=performance.now();return record(inputs,execute(inputs,context),t);};
    }
}
const result={status:'running',node:process.version,cpu:os.cpus()[0].model,workers:8,warmups:1,repetitions:1,
    method:'Wall time around native execute or executeAsync without changing sync/async dispatch; shape metadata outside node timer; sequential graph traversal. One warmup and one profiled sample per frame. Main-thread GC observer only. GC overlaps operator/runtime time and must not be added.',
    memory_method:'Process memory snapshots at inference boundaries, not peak usage. CPU usage covers process threads, not attribution by operator.',
    frames:{}};
const save=()=>fs.writeFileSync(path.join(root,`results/workers-operator-profile${process.env.PROFILE_TAG ? '-'+process.env.PROFILE_TAG : ''}.json`),JSON.stringify(result,null,2));
try{
    const selected=[frames[0],frames.find(f=>f.shape[0]===2 && f.shape[1]===511)];
    if(!selected[1])throw new Error('Missing long frame');
    for(const frame of selected){
        const feeds=new Map(Object.entries(frame.inputs).map(([name,value])=>[name,{shape:value.shape,data:Float32Array.from(value.data)}]));
        for(let iteration=0;iteration<2;iteration++){
            records=[];gcEvents.length=0;
            const before=process.memoryUsage(),cpu=process.cpuUsage(),start=performance.now();
            const tensor=(await graph.inferAsync(feeds)).get('logits');
            if(!tensor)throw new Error('Missing logits');
            const materializeStart=performance.now();
            const data=Array.from(tensor.data),end=performance.now();
            const after=process.memoryUsage(),cpuUsed=process.cpuUsage(cpu);
            await new Promise(resolve=>setImmediate(resolve));
            const baseline=reference[frame.key];
            if(JSON.stringify(tensor.shape)!==JSON.stringify(baseline.shape)||data.length!==baseline.data.length||data.some((v,i)=>v!==baseline.data[i]))throw new Error('Generic logits mismatch');
            const seconds=(end-start)/1000;
            console.log(`${frame.shape} ${iteration===0?'warmup':'profile'}: ${seconds.toFixed(3)} s; ${records.length} node calls; exact logits`);
            if(iteration===0)continue;
            const byType={};
            for(const r of records){
                const a=byType[r.opType]??={opType:r.opType,calls:0,seconds:0,output_elements:0};
                a.calls++;a.seconds+=r.seconds;a.output_elements+=r.output_elements;
            }
            const operators=Object.values(byType).sort((a,b)=>b.seconds-a.seconds);
            const nodeSeconds=records.reduce((s,r)=>s+r.seconds,0),materializeSeconds=(end-materializeStart)/1000;
            const gc=gcEvents.filter(e=>e.start_ms>=start&&e.start_ms<end);
            result.frames[frame.key]={shape:frame.shape,seconds,node_seconds:nodeSeconds,
                materialize_seconds:materializeSeconds,outside_nodes_seconds:seconds-nodeSeconds-materializeSeconds,
                cpu_seconds:{user:cpuUsed.user/1e6,system:cpuUsed.system/1e6},memory_before:before,memory_after:after,
                main_gc:{events:gc.length,seconds:gc.reduce((s,e)=>s+e.duration_ms/1000,0),entries:gc},
                operators,nodes:records,top_nodes:[...records].sort((a,b)=>b.seconds-a.seconds).slice(0,30),
                unequal_logits_against_generic:0};
            save();
            console.log(operators.slice(0,8).map(a=>`${a.opType}: ${a.seconds.toFixed(3)} s`).join('\n'));
        }
    }
    result.status='passed';
    result.source_sha256=Object.fromEntries(['profile-model.mjs','backend.mjs','kernels.mjs','plan.mjs','pool.mjs','worker.mjs'].map(f=>[f,createHash('sha256').update(fs.readFileSync(path.join(root,'matmul',f))).digest('hex')]));
    result.native_source_sha256=Object.fromEntries(['core/src/compute/compute.interfaces.ts','core/src/compute/compute.node.base.ts','onnx/src/onnx/graph-builder.ts','onnx/src/onnx/ops/matrix.ts','onnx/src/onnx/ops/tensor-utils.ts'].map(f=>[f,createHash('sha256').update(fs.readFileSync(path.join(panda,'packages/dev',f))).digest('hex')]));
    result.reference_sha256=createHash('sha256').update(fs.readFileSync(path.join(root,'results/spikypanda.json'))).digest('hex');
    save();
}finally{observer.disconnect();await pool.close();}
