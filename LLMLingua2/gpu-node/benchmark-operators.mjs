import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {createNodeWebGpuBackend} from './webgpu.backend.mjs';
import {MatMulWorkerPool,sharedCopy} from '../matmul/pool.mjs';
import {makePlan} from '../matmul/plan.mjs';
import {packRight} from '../matmul/kernels.mjs';
const home=path.dirname(fileURLToPath(import.meta.url));
const panda=process.env.SPIKYPANDA_ROOT ?? path.resolve(home,'../../../../spikypanda');
const {Session,readTensor}=await import(pathToFileURL(path.join(panda,'packages/dev/core/dist/index.js')));
const {createRegistry,registerDeviceOperators,OnnxGraphBuilder,WEBGPU_OPERATORS,attachComputeBackend}=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/index.js')));
const warmups=3,repetitions=7,pool=new MatMulWorkerPool(8);
const median=x=>[...x].sort((a,b)=>a-b)[Math.floor(x.length/2)];
const tensor=shape=>({shape,data:Float32Array.from({length:shape.reduce((a,b)=>a*b,1)},(_,i)=>Math.sin(i*.71)*.2)});
const node=(op,inputs,attrs={},lists={})=>({name:'Y',opType:op,inputs,outputs:['Y'],attributes:attrs,listAttributes:lists});
const single=(op,shapes,attrs={},lists={})=>({graphName:op,initializers:[],inputs:shapes.map((shape,i)=>({name:'X'+i,shape,dataType:1})),outputs:[{name:'Y',shape:[],dataType:1}],nodes:[node(op,shapes.map((_,i)=>'X'+i),attrs,lists)]});
const cases=[
 ['add-bias-long',single('Add',[[2,511,4096],[4096]])],
 ['mul-scalar-long',single('Mul',[[2,511,1024],[]])],
 ['erf-short',single('Erf',[[22,4096]])],
 ['erf-long',single('Erf',[[2,511,4096]])],
 ['softmax-attention-long',single('Softmax',[[2,16,511,511]],{axis:-1})],
 ['layernorm-short',single('LayerNormalization',[[22,1024],[1024],[1024]],{axis:-1,epsilon:1e-5})],
 ['layernorm-long',single('LayerNormalization',[[2,511,1024],[1024],[1024]],{axis:-1,epsilon:1e-5})],
 ['transpose-attention-long',single('Transpose',[[2,16,511,64]],{},{perm:[0,2,1,3]})],
 ['gather-embedding-long',single('Gather',[[8192,1024],[2,511]],{axis:0})],
 ['reshape-long',single('Reshape',[[2,511,4096],[2]])],
 ['onnx-chain-long',JSON.parse(await fs.readFile(path.join(home,'benchmark-chain.json'),'utf8'))],
];
function decode(m){return {...m,nodes:m.nodes.map(n=>({...n,attributes:new Map(Object.entries(n.attributes??{})),listAttributes:new Map(Object.entries(n.listAttributes??{}))}))};}
function compare(a,b){assert.deepEqual(a.shape,b.shape);let error=0;for(let i=0;i<a.data.length;i++){const d=Math.abs(a.data[i]-b.data[i]);if(!Number.isFinite(d)||d>3e-5+3e-5*Math.abs(b.data[i]))throw new Error(`Mismatch ${i}: ${d}`);error=Math.max(error,d);}return error;}
async function release(graph,session,feeds){const allocations=new Set([...feeds.values()].map(t=>t.storage).filter(Boolean));for(const n of graph.nodes)for(const t of session.nodeStateOf(n).lastOutputs??[])if(t.storage)allocations.add(t.storage);for(const allocation of allocations)await allocation.dispose();}
async function releaseOutputs(graph,session,feeds){const preserved=new Set([...feeds.values()].map(t=>t.storage));const allocations=new Set();for(const n of graph.nodes)for(const t of session.nodeStateOf(n).lastOutputs??[])if(t.storage&&!preserved.has(t.storage))allocations.add(t.storage);for(const allocation of allocations)await allocation.dispose();}
const report={status:'running',date:new Date().toISOString(),cpu:os.cpus()[0].model,node:process.version,warmups,repetitions,
 cpuScope:'Existing generic CPU operator kernels; chain uses eight-worker MatMul with prepacked resident weights',
 gpuScope:'Native ONNX graph in Node/Dawn; resident inputs, fresh output allocations; boundary includes final CPU read; initial uploads excluded and separately timed; CPU control data retained for Gather and Reshape',
 gpuContextScope:'One active backend at a time',cases:[],sourceSha256:{}};
try{
 for(const [name,fixture] of cases){
  console.log('Case',name);const model=decode(fixture),feeds=new Map(model.inputs.map(i=>[i.name,tensor(i.shape)]));
  if(name==='mul-scalar-long')feeds.get('X1').data[0]=.5;
  if(name==='gather-embedding-long')feeds.get('X1').data=Float32Array.from(feeds.get('X1').data,(_,i)=>i%8192);
  if(name==='reshape-long')feeds.get('X1').data=new Float32Array([1022,4096]);
  for(const key of ['scale','X1'])if(name.includes('layernorm')||name.includes('chain')){const t=feeds.get(key);if(t)t.data.fill(1);}
  const cpuRegistry=createRegistry();let cpuBackend;
  if(name==='onnx-chain-long'){
   const b=feeds.get('B'),a=feeds.get('A'),plan=makePlan(a.shape,b.shape),packed=sharedCopy(packRight(b.data,plan.bBatches,plan.k,plan.n)),sharedA=sharedCopy(a.data);
   cpuBackend={id:'cpu-prepared',upload:t=>t,dispose:async()=>{},execute:async()=>{const output=new Float32Array(new SharedArrayBuffer(plan.batches*plan.m*plan.n*4));await pool.run(sharedA,packed,output,plan);return [{shape:plan.shape,data:output}];}};
   registerDeviceOperators(cpuRegistry,cpuBackend.id,['MatMul']);
  }
  const cpuGraph=new OnnxGraphBuilder(cpuRegistry).build(model).graph,cpuSession=new Session(cpuGraph);
  const detachCpu=cpuBackend?attachComputeBackend(cpuSession,cpuBackend):()=>{};
  let expected;const cpuSamples=[];
  try{for(let i=0;i<warmups+repetitions;i++){const start=performance.now(),output=(await cpuGraph.inferAsync(feeds,cpuSession)).get('Y'),ms=performance.now()-start;if(i>=warmups)cpuSamples.push(ms);expected=output;}}finally{detachCpu();}
  const entry={name,inputs:model.inputs,operators:model.nodes.map(n=>n.opType),cpuMilliseconds:median(cpuSamples),cpuSamples,gpu:{}};
  for(const preference of ['high-performance','low-power']){
   const backend=await createNodeWebGpuBackend(panda,{powerPreference:preference}),resident=new Map();
   const registry=createRegistry();registerDeviceOperators(registry,'webgpu',WEBGPU_OPERATORS);
   const graph=new OnnxGraphBuilder(registry).build(model).graph,session=new Session(graph),detach=attachComputeBackend(session,backend);
   try{
    const uploadStart=performance.now();
    for(const [key,t] of feeds)resident.set(key,((name.startsWith('gather')||name.startsWith('reshape'))&&key==='X1')?t:await backend.upload(t));
    const uploadMilliseconds=performance.now()-uploadStart,samples=[];let maxError=0;
    const before={...backend.stats};
    for(let i=0;i<warmups+repetitions;i++){
     const start=performance.now(),output=(await graph.inferAsync(resident,session)).get('Y'),graphMilliseconds=performance.now()-start;
     const cpu=await readTensor(output),boundaryMilliseconds=performance.now()-start;
     if(i===0||i===warmups+repetitions-1)maxError=Math.max(maxError,compare(cpu,expected));
     if(i>=warmups)samples.push({graphMilliseconds,boundaryMilliseconds});
     await releaseOutputs(graph,session,resident);
    }
    assert.equal(backend.stats.uploads,before.uploads);
    const residentMilliseconds=median(samples.map(s=>s.graphMilliseconds)),boundaryMilliseconds=median(samples.map(s=>s.boundaryMilliseconds));
    entry.gpu[backend.info.vendor]={device:backend.info,uploadMilliseconds,residentMilliseconds,boundaryMilliseconds,speedupResident:entry.cpuMilliseconds/residentMilliseconds,speedupBoundary:entry.cpuMilliseconds/boundaryMilliseconds,maxError,additionalUploads:backend.stats.uploads-before.uploads,samples};
    console.log(`${backend.info.vendor}: resident ${residentMilliseconds.toFixed(3)} ms (x${(entry.cpuMilliseconds/residentMilliseconds).toFixed(2)}), read ${boundaryMilliseconds.toFixed(3)} ms`);
   }finally{detach();await release(graph,session,resident);assert.equal((await backend.inspect()).liveAllocations,0);await backend.dispose();}
  }
  report.cases.push(entry);await fs.writeFile(path.resolve(home,'../results/webgpu-operators-gain.json'),JSON.stringify(report,null,2)+'\n');
 }
 report.status='passed';
 for(const name of ['benchmark-operators.mjs','benchmark-chain.json','worker-backend.mjs','webgpu.worker.mjs','webgpu.backend.mjs','package-lock.json'])report.sourceSha256[name]=createHash('sha256').update(await fs.readFile(path.join(home,name))).digest('hex');
 for(const name of ['device.backend.ts','webgpu/operators.shader.ts','webgpu/webgpu.backend.ts','webgpu/matmul.shader.ts'])report.sourceSha256['onnx/'+name]=createHash('sha256').update(await fs.readFile(path.join(panda,'packages/dev/onnx/src/onnx/backends',name))).digest('hex');
 await fs.writeFile(path.resolve(home,'../results/webgpu-operators-gain.json'),JSON.stringify(report,null,2)+'\n');
 console.log('All operator and ONNX chain measurements validated');
}finally{await pool.close();}
