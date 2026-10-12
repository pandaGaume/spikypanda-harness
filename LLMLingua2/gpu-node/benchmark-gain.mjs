import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {createNodeCudaBackend} from './backend.mjs';
import {createNodeWebGpuBackend} from './webgpu.backend.mjs';
import {MatMulWorkerPool,sharedCopy} from '../matmul/pool.mjs';
import {makePlan} from '../matmul/plan.mjs';
import {packRight} from '../matmul/kernels.mjs';

const home=path.dirname(fileURLToPath(import.meta.url));
const panda=process.env.SPIKYPANDA_ROOT || 'C:/Users/GuillaumePelletier/Documents/GitHub/spikypanda';
const {Kernel,ComputeGraph,DataLink,Session,readTensor}=await import(pathToFileURL(path.join(panda,'packages/dev/core/dist/index.js')));
const {DeviceMatMulNode,attachComputeBackend,createRegistry}=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/index.js')));
const pool=new MatMulWorkerPool(8);
const warmups=3,repetitions=7;
const median=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
const descriptor={name:'Y',opType:'MatMul',inputs:['A','B'],outputs:['Y'],attributes:new Map(),listAttributes:new Map()};
class Input extends Kernel {
    nodeType='input';outputShapes=[];
    constructor(id){super();this.id=id;}
    execute(inputs){return inputs;}
}
function runtime(backend) {
    const a=new Input('A'),b=new Input('B'),node=new DeviceMatMulNode(descriptor,backend.id);
    const graph=new ComputeGraph([node,a,b],[new DataLink(a,node,0),new DataLink(b,node,1)]),session=new Session(graph);
    const detach=attachComputeBackend(session,backend);
    return {infer:(a,b)=>graph.inferAsync(new Map([['A',a],['B',b]]),session).then(outputs=>outputs.get('Y')),detach};
}
let seed=123456789;
function tensor(shape){
    const count=shape.reduce((a,b)=>a*b,1);
    return {shape,data:Float32Array.from({length:count},()=>{seed=(Math.imul(seed,1664525)+1013904223)|0;return((seed>>>0)/4294967296-0.5)*0.2;})};
}
function check(actual,expected,exact=false) {
    assert.deepEqual(actual.shape,expected.shape);
    let maxError=0;
    for(let i=0;i<actual.data.length;i++) {
        const error=Math.abs(actual.data[i]-expected.data[i]);maxError=Math.max(error,maxError);
        if (!(exact?error===0:error<=3e-5+3e-5*Math.abs(expected.data[i]))) throw new Error(`Mismatch ${i}: ${error}`);
    }
    return maxError;
}
function cpuBackend(prepared) {
    return {
        id:prepared?'cpu-workers-prepared':'cpu-workers-current',
        upload:t=>t,async dispose(){},
        async execute(operator,[a,b]){
            assert.equal(operator,'MatMul');
            const plan=makePlan(a.shape,b.shape);
            const packed=prepared?.packed ?? sharedCopy(packRight(b.data,plan.bBatches,plan.k,plan.n));
            const input=prepared?.a ?? sharedCopy(a.data);
            const output=new Float32Array(new SharedArrayBuffer(plan.batches*plan.m*plan.n*4));
            await pool.run(input,packed,output,plan);
            return [{shape:plan.shape,data:output}];
        },
    };
}
const resources=[];
const candidates=[];
const report={
    status:'running',validationDate:'2026-10-11',node:process.version,cpu:os.cpus()[0].model,workers:8,warmups,repetitions,
    inputs:'Deterministic synthetic FP32 arrays; projection dimensions representative of XLM-R large; not checkpoint weights',
    residentScope:'Inputs A and weights B resident or prepacked before measurement; fresh output allocation and native graph execution included',
    boundaryScope:'Same resident inputs; includes final CPU read for GPU results. CPU result already resides on CPU',
    cpuCurrentScope:'Includes B packing, shared copies of A and packed B, output allocation and eight-worker native graph dispatch',
    kernelTiming:'CUDA events per call; separate profiled WebGPU passes using timestamp-query, not included in unprofiled timing samples',
    sourceSha256:{},devices:{},cases:[],
};
try {
    for(const [label,make,profileMake] of [
        ['node-cuda',()=>createNodeCudaBackend(panda),null],
        ['webgpu-nvidia',()=>createNodeWebGpuBackend(panda,{powerPreference:'high-performance'}),()=>createNodeWebGpuBackend(panda,{powerPreference:'high-performance',profiling:true})],
        ['webgpu-intel',()=>createNodeWebGpuBackend(panda,{powerPreference:'low-power'}),()=>createNodeWebGpuBackend(panda,{powerPreference:'low-power',profiling:true})],
    ]) {
        candidates.push({label,make,profileMake});
    }
    const reference=createRegistry().create(descriptor,new Map());
    for(const [name,as,bs] of [
        ['projection-short',[22,1024],[1024,1024]],
        ['feedforward-short',[22,1024],[1024,4096]],
        ['projection-long',[2,511,1024],[1024,1024]],
        ['feedforward-long',[2,511,1024],[1024,4096]],
    ]) {
        const a=tensor(as),b=tensor(bs),expected=reference.execute([a,b])[0],plan=makePlan(as,bs);
        const entry={name,aShape:as,bShape:bs,measurements:{}};
        console.log('Case',name);
        const prepStart=performance.now();
        const prepared={a:sharedCopy(a.data),packed:sharedCopy(packRight(b.data,plan.bBatches,plan.k,plan.n))};
        entry.cpuPreparationMilliseconds=performance.now()-prepStart;
        for(const [label,backend] of [['cpu-workers-current',cpuBackend(null)],['cpu-workers-prepared',cpuBackend(prepared)]]) {
            const run=runtime(backend);
            try {
                for(let i=0;i<warmups;i++)check(await run.infer(a,b),expected,true);
                const samples=[];
                for(let i=0;i<repetitions;i++){
                    const start=performance.now(),output=await run.infer(a,b),graphMilliseconds=performance.now()-start;
                    const maxError=check(output,expected,true);
                    samples.push({graphMilliseconds,boundaryMilliseconds:graphMilliseconds,maxError});
                }
                entry.measurements[label]={samples,medianGraphMilliseconds:median(samples.map(s=>s.graphMilliseconds)),medianBoundaryMilliseconds:median(samples.map(s=>s.boundaryMilliseconds))};
            } finally{run.detach();}
        }
        for(const {label,make,profileMake} of candidates) {
            const backend=await make();resources.push(backend);
            report.devices[label]=backend.info;
            const uploadStart=performance.now();
            const ra=await backend.upload(a),rb=await backend.upload(b);
            const uploadMilliseconds=performance.now()-uploadStart;
            const run=runtime(backend);
            try {
                for(let i=0;i<warmups;i++){const output=await run.infer(ra,rb);check(await readTensor(output),expected);await output.storage.dispose();}
                const samples=[],before={...backend.stats};
                for(let i=0;i<repetitions;i++){
                    const start=performance.now(),output=await run.infer(ra,rb),graphMilliseconds=performance.now()-start;
                    const cpu=await readTensor(output),boundaryMilliseconds=performance.now()-start;
                    const maxError=check(cpu,expected);
                    samples.push({graphMilliseconds,boundaryMilliseconds,maxError,gpuMilliseconds:backend.stats.lastGpuMilliseconds});
                    await output.storage.dispose();
                }
                assert.equal(backend.stats.uploads,before.uploads);
                const metric={uploadMilliseconds,samples,medianGraphMilliseconds:median(samples.map(s=>s.graphMilliseconds)),medianBoundaryMilliseconds:median(samples.map(s=>s.boundaryMilliseconds)),additionalUploads:backend.stats.uploads-before.uploads};
                if(profileMake) {
                    await ra.storage.dispose();await rb.storage.dispose();
                    assert.equal((await backend.inspect()).liveAllocations,0);
                    await backend.dispose();
                    const profile=await profileMake();resources.push(profile);
                    const pa=await profile.upload(a),pb=await profile.upload(b),gpuSamples=[];
                    try{
                        for(let i=0;i<warmups+repetitions;i++){
                            const output=(await profile.execute('MatMul',[pa,pb]))[0];
                            if(i>=warmups)gpuSamples.push(profile.stats.lastGpuMilliseconds);
                            await output.storage.dispose();
                        }
                    } finally{await pa.storage.dispose();await pb.storage.dispose();await profile.dispose();}
                    metric.profileGpuSamplesMilliseconds=gpuSamples;
                    metric.medianKernelMilliseconds=median(gpuSamples);
                } else metric.medianKernelMilliseconds=median(samples.map(s=>s.gpuMilliseconds));
                const current=entry.measurements['cpu-workers-current'].medianBoundaryMilliseconds;
                const prepared=entry.measurements['cpu-workers-prepared'].medianBoundaryMilliseconds;
                metric.speedupVsCpuCurrentBoundary=current/metric.medianBoundaryMilliseconds;
                metric.speedupVsCpuPreparedBoundary=prepared/metric.medianBoundaryMilliseconds;
                metric.speedupVsCpuPreparedResident=prepared/metric.medianGraphMilliseconds;
                entry.measurements[label]=metric;
                console.log(label,metric.medianBoundaryMilliseconds.toFixed(3),'ms, gain/prepared',metric.speedupVsCpuPreparedBoundary.toFixed(2));
            } finally{run.detach();await ra.storage.dispose();await rb.storage.dispose();await backend.dispose();}
        }
        report.cases.push(entry);
        await fs.writeFile(path.resolve(home,'../results/node-gpu-gain.json'),JSON.stringify(report,null,2)+'\n');
    }
    report.gpuContextScope='One active GPU backend at a time; profiled sessions created only after unprofiled backend disposal';
    report.status='passed';
    for(const file of ['native/matmul.cu','backend.mjs','worker.mjs','worker-backend.mjs','webgpu.backend.mjs','webgpu.worker.mjs','benchmark-gain.mjs','package-lock.json'])
        report.sourceSha256[file]=createHash('sha256').update(await fs.readFile(path.join(home,file))).digest('hex');
    for(const file of ['ops/matrix.ts','backends/webgpu/matmul.shader.ts','backends/webgpu/webgpu.backend.ts'])
        report.sourceSha256['onnx/'+file]=createHash('sha256').update(await fs.readFile(path.join(panda,'packages/dev/onnx/src/onnx',file))).digest('hex');
    for(const file of ['plan.mjs','kernels.mjs','pool.mjs','worker.mjs'])
        report.sourceSha256['cpu/'+file]=createHash('sha256').update(await fs.readFile(path.resolve(home,'../matmul',file))).digest('hex');
    await fs.writeFile(path.resolve(home,'../results/node-gpu-gain.json'),JSON.stringify(report,null,2)+'\n');
    console.log('All gains measured against current and preprepared CPU implementations, all results validated.');
} finally {await Promise.all(resources.map(backend=>backend.dispose()));await pool.close();}
