import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {makePlan,referenceKernel} from './plan.mjs';
import {computeTiles,packRight} from './kernels.mjs';
import {MatMulWorkerPool,sharedCopy} from './pool.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const cases=JSON.parse(fs.readFileSync(path.join(root,'matmul/cases.json'),'utf8'));
const config=JSON.parse(fs.readFileSync(path.join(root,'models/xlm-roberta-large/config.json'),'utf8'));
assert.equal(config.hidden_size,1024);assert.equal(config.intermediate_size,4096);assert.equal(config.num_attention_heads,16);
const product=s=>s.reduce((a,b)=>a*b,1),median=a=>[...a].sort((a,b)=>a-b)[Math.floor(a.length/2)];
let seed=123456789;
function data(shape){return Float32Array.from({length:product(shape)},()=>{seed=(Math.imul(seed,1664525)+1013904223)|0;return ((seed>>>0)/4294967296-0.5)*0.2;});}
function check(actual,expected){assert.equal(actual.length,expected.length);let max=0,mismatches=0;for(let i=0;i<actual.length;i++){max=Math.max(max,Math.abs(actual[i]-expected[i]));if(actual[i]!==expected[i])mismatches++;}assert.equal(mismatches,0);return {max_absolute_error:max,unequal_float32_values:mismatches};}
const pools=new Map();
const boot=performance.now();for(const n of [1,2,4,8])pools.set(n,new MatMulWorkerPool(n));
const results=[];
try {
    for(const c of cases){
        const a={shape:c.a,data:data(c.a)},b={shape:c.b,data:data(c.b)},plan=makePlan(c.a,c.b),size=plan.batches*plan.m*plan.n;
        const ref=referenceKernel();
        console.log(`CASE ${c.name} ${c.a} @ ${c.b}`);
        const packStart=performance.now();const packed=packRight(b.data,plan.bBatches,plan.k,plan.n);const packingMs=performance.now()-packStart;
        const sharedB=sharedCopy(packed);
        const variants=[['reference',()=>ref.execute([a,b])[0].data],
            ['blocked-full',()=>{const p=packRight(b.data,plan.bBatches,plan.k,plan.n),out=new Float32Array(size);computeTiles(a.data,p,out,plan);return out;}],
            ['blocked-prepacked',()=>{const out=new Float32Array(size);computeTiles(a.data,packed,out,plan);return out;}]];
        for(const [n,pool] of pools){
            variants.push([`workers-${n}-full`,async()=>{const p=sharedCopy(packRight(b.data,plan.bBatches,plan.k,plan.n)),input=sharedCopy(a.data),out=new Float32Array(new SharedArrayBuffer(size*4));await pool.run(input,p,out,plan);return out;}]);
            variants.push([`workers-${n}-prepacked`,async()=>{const input=sharedCopy(a.data),out=new Float32Array(new SharedArrayBuffer(size*4));await pool.run(input,sharedB,out,plan);return out;}]);
        }
        const measurements={};let expected;
        for(const [name,execute] of variants){
            const warm=await execute();if(!expected)expected=warm;else check(warm,expected);
            const samples=[];let accuracy;
            for(let i=0;i<3;i++){const start=performance.now(),out=await execute();samples.push(performance.now()-start);accuracy=check(out,expected);}
            measurements[name]={samples_ms:samples,median_ms:median(samples),...accuracy};
            console.log(`${name}: ${measurements[name].median_ms.toFixed(2)} ms`);
        }
        const baseline=measurements.reference.median_ms;
        for(const metric of Object.values(measurements))metric.speedup=baseline/metric.median_ms;
        results.push({...c,flops:2*plan.batches*plan.m*plan.n*plan.k,packing_ms:packingMs,measurements});
        fs.writeFileSync(path.join(root,'results/matmul-workers.json'),JSON.stringify({status:'running',cases:results},null,2));
    }
    const sourceFiles=fs.readdirSync(path.join(root,'matmul')).filter(f=>/\.(mjs|json)$/.test(f));
    const panda=process.env.SPIKYPANDA_ROOT??path.resolve(root,'../../../spikypanda');
    const source=fs.readFileSync(path.join(panda,'packages/dev/onnx/src/onnx/ops/matrix.ts'));
    const report={status:'passed',node:process.version,cpu:os.cpus()[0].model,logical_cpus:os.cpus().length,available_parallelism:os.availableParallelism(),warmups:1,repetitions:3,
        inputs:'Deterministic synthetic Float32 arrays; dimensions taken from XLM-RoBERTa model configuration and validated sequence shapes',
        algorithm:'Independent 4x4 scalar JS microkernel, packed B panels, double accumulation in original K order; no MLAS source copied',
        full_scope:'Includes B packing, allocations, A shared copy, B shared copy and worker dispatch when applicable',
        prepacked_scope:'B already packed, with shared B resident for workers; includes output allocation, A copy for workers and dispatch; only reusable for immutable B',
        worker_boot_scope:'Persistent pools created before all measurements; their JIT warmup is performed per variant',
        source_sha256:Object.fromEntries(sourceFiles.map(f=>[f,createHash('sha256').update(fs.readFileSync(path.join(root,'matmul',f))).digest('hex')])),
        reference_source_sha256:createHash('sha256').update(source).digest('hex'),cases:results};
    fs.writeFileSync(path.join(root,'results/matmul-workers.json'),JSON.stringify(report,null,2));
    console.log('All variants match the generic reference exactly.');
} finally {await Promise.all([...pools.values()].map(p=>p.close()));}
