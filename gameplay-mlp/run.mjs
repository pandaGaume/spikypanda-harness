import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createNodeWebGpuBackend} from '../LLMLingua2/gpu-node/webgpu.backend.mjs';
import {materializeModel,createMlp} from './mlp.mjs';
import {workerData,parentPort} from 'node:worker_threads';
import {createDirectBackend} from './direct-device.mjs';
const home=path.dirname(fileURLToPath(import.meta.url));
const panda=process.env.SPIKYPANDA_ROOT??path.resolve(home,'../../../spikypanda');
const core=await import(pathToFileURL(path.join(panda,'packages/dev/core/dist/index.js')));
const onnx=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/index.js')));
const preference=workerData?.preference??process.argv[2]??'high-performance';
const batch20=workerData?.batch20??process.argv.includes('--batch20');
const spec=JSON.parse(await fs.readFile(new URL('model.json',import.meta.url),'utf8'));
const model=materializeModel(spec),backend=workerData?.direct?await createDirectBackend(panda,preference):await createNodeWebGpuBackend(panda,{powerPreference:preference});
const tensor=(shape,offset=0)=>({shape,data:Float32Array.from({length:shape.reduce((a,b)=>a*b,1)},(_,i)=>Math.sin((i+offset)*0.37)*0.8)});
function compare(actual,expected){
 assert.deepEqual(actual.shape,expected.shape);let error=0;
 for(let i=0;i<actual.data.length;i++){
  const delta=Math.abs(actual.data[i]-expected.data[i]);
  assert(Number.isFinite(actual.data[i])&&delta<=2e-5+2e-5*Math.abs(expected.data[i]),`${i}: ${actual.data[i]} != ${expected.data[i]}`);
  error=Math.max(error,delta);
 }
 return error;
}
// Independent reference covers row/column/scalar bias and both transpose flags.
function referenceGemm(inputs,attrs){
 const [a,b,c]=inputs,ta=attrs.transA??0,tb=attrs.transB??0;
 const m=a.shape[ta?1:0],k=a.shape[ta?0:1],n=b.shape[tb?0:1],data=new Float32Array(m*n);
 for(let row=0;row<m;row++)for(let col=0;col<n;col++){
  let sum=0;for(let j=0;j<k;j++)sum+=a.data[ta?j*m+row:row*k+j]*b.data[tb?col*k+j:j*n+col];
  let ci=0;if(c?.shape.length===1)ci=c.shape[0]===1?0:col;
  if(c?.shape.length===2)ci=(c.shape[0]===1?0:row)*(c.shape[1]??1)+(c.shape[1]===1?0:col);
  data[row*n+col]=(attrs.alpha??1)*sum+(c?(attrs.beta??1)*c.data[ci]:0);
 }
 return {shape:[m,n],data};
}
const summary=values=>{
 const sorted=[...values].sort((a,b)=>a-b),at=p=>sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*p)-1)];
 return {medianMs:at(.5),p95Ms:at(.95),minMs:sorted[0],maxMs:sorted.at(-1)};
};
let mlp;
const report={status:'running',transport:workerData?.direct?'direct-device':'worker-per-operation',device:backend.info,model:spec.graphName,architecture:[32,32,16,16],parameters:1856,weightBytes:7424,
 output:'16 linear intention scores; fixture weights are not trained',gemmCases:[],batches:[],concurrency:{},limitations:['Native Node/Dawn benchmark; browser renderer interleaving not measured.','Wall-clock latency includes graph runtime and worker transport; not pure GPU shader time.']};
try{
 for(const attrs of [{},{transA:1},{transB:1},{transA:1,transB:1,alpha:.75,beta:-.25}]){
  for(const bias of [undefined,[],[19],[1,19],[3,1],[3,19]]){
   const inputs=[tensor(attrs.transA?[7,3]:[3,7]),tensor(attrs.transB?[19,7]:[7,19],5)];
   if(bias)inputs.push(tensor(bias,7));
   const info={attributes:new Map(Object.entries(attrs)),listAttributes:new Map()};
   const output=await backend.execute('Gemm',inputs,info);
   try{report.gemmCases.push({attrs,bias:bias??null,maxError:compare(await core.readTensor(output[0]),referenceGemm(inputs,attrs))});}
   finally{for(const t of output)await t.storage.dispose();}
  }
 }
 for(const inputs of [[tensor([2,3]),tensor([4,5])],[tensor([6]),tensor([3,2])],[tensor([2,3]),tensor([3,5]),tensor([2,2])]])
  await assert.rejects(backend.execute('Gemm',inputs),/Gemm/);
 await assert.rejects(backend.execute('Gemm',[tensor([2,3]),tensor([3,5])],{attributes:new Map([['transA',2]])}),/transpose/);
 await assert.rejects(backend.execute('Gemm',[tensor([2,3]),tensor([3,5])],{attributes:new Map([['alpha',Infinity]])}),/finite/);
 for(const inputs of [[tensor([0,3]),tensor([3,5])],[tensor([2,0]),tensor([0,5]),tensor([5],7)]]){
  const output=await backend.execute('Gemm',inputs);
  try{compare(await core.readTensor(output[0]),referenceGemm(inputs,{}));}finally{for(const tensor of output)await tensor.storage.dispose();}
 }
 assert.throws(()=>materializeModel(spec,new Map([['W1',new Float32Array(1024)]])),/Missing/);
 assert.equal((await backend.inspect()).liveAllocations,0);
 mlp=await createMlp({core,onnx,backend,model});assert.equal(mlp.weightBytes,7424);
 const cpuGraph=new onnx.OnnxGraphBuilder(onnx.createRegistry()).build(model).graph;
 const cpuSession=new core.Session(cpuGraph);for(const node of cpuGraph.nodes)cpuSession.nodeStateOf(node).sessionOwnedIO=true;
 const session=mlp.createSession();
 for(const batch of batch20?[20]:[1,16,64,256]){
  const observations=tensor([batch,32],batch),feeds=new Map([['observations',observations]]);
  const expected=cpuGraph.infer(feeds,cpuSession).get('intentions');
  const sample=await mlp.infer(session,observations);
  let maxError;
  try{
   maxError=compare(await sample.read(),expected);
   await assert.rejects(mlp.infer(session,observations),/Release/);
   await assert.rejects(mlp.close(),/Release/);
  }finally{await sample.release();}
  const endToEnd=[],resident=[],cpu=[],repetitions=40,warmups=5;
  const input=await backend.upload(observations);
  try{
   for(let i=0;i<warmups+repetitions;i++){
    let start=performance.now();cpuGraph.infer(feeds,cpuSession);const cpuMs=performance.now()-start;
    const before={...backend.stats};start=performance.now();const deviceResult=await mlp.infer(session,input);await backend.synchronize?.();const residentMs=performance.now()-start;
    assert.equal(backend.stats.uploads,before.uploads);assert.equal(backend.stats.downloads,before.downloads);
    assert.equal(backend.stats.dispatches-before.dispatches,5);
    await deviceResult.release();
    start=performance.now();const result=await mlp.infer(session,observations);
    try{await result.read();}finally{await result.release();}
    const endToEndMs=performance.now()-start;
    if(i>=warmups){cpu.push(cpuMs);resident.push(residentMs);endToEnd.push(endToEndMs);}
   }
  }finally{await input.storage.dispose();}
  assert.equal((await backend.inspect()).liveAllocations,6);
  const entry={batch,maxError,warmups,repetitions,gpuResident:summary(resident),gpuCpuRoundTrip:summary(endToEnd),cpu:summary(cpu)};
  report.batches.push(entry);
  console.log(`${backend.info.vendor}, batch ${batch}: resident ${entry.gpuResident.medianMs.toFixed(3)} ms, round trip ${entry.gpuCpuRoundTrip.medianMs.toFixed(3)} ms, CPU ${entry.cpu.medianMs.toFixed(3)} ms`);
 }
 const other=mlp.createSession(),a=tensor([1,32],17),b=tensor([1,32],93);
 const expectedA=cpuGraph.infer(new Map([['observations',a]]),cpuSession).get('intentions');
 const expectedB=cpuGraph.infer(new Map([['observations',b]]),cpuSession).get('intentions');
 const concurrent=await Promise.all([mlp.infer(session,a),mlp.infer(other,b)]);
 try{
  compare(await concurrent[0].read(),expectedA);compare(await concurrent[1].read(),expectedB);
  report.concurrency={sessions:2,distinctContexts:true,correctResults:true};
 }finally{for(const result of concurrent)await result.release();}
 if(batch20){
  const count=20,packed=tensor([count,32],42);
  const people=Array.from({length:count},(_,index)=>({shape:[1,32],data:packed.data.subarray(index*32,(index+1)*32)}));
  const individualSessions=people.map(()=>mlp.createSession());
  const expected=cpuGraph.infer(new Map([['observations',packed]]),cpuSession).get('intentions');
  const modes={parallelSessions:[],singleBatch:[]},transactions={};
  for(let iteration=0;iteration<15;iteration++){
   // Alternate order to reduce systematic warming/order bias.
   const names=iteration%2?['singleBatch','parallelSessions']:['parallelSessions','singleBatch'];
   for(const mode of names){
    const before={...backend.stats},start=performance.now();
    const jobs=mode==='singleBatch'?[mlp.infer(session,packed)]:people.map((person,index)=>mlp.infer(individualSessions[index],person));
    const outcomes=await Promise.allSettled(jobs),results=outcomes.filter(outcome=>outcome.status==='fulfilled').map(outcome=>outcome.value);
    try{
     for(const outcome of outcomes)if(outcome.status==='rejected')throw outcome.reason;
     const cpuResults=await Promise.all(results.map(result=>result.read()));
     const merged={shape:[count,16],data:Float32Array.from(cpuResults.flatMap(result=>Array.from(result.data)))};
     compare(merged,expected);
    }finally{await Promise.all(results.map(result=>result.release()));}
    const ms=performance.now()-start;
    const delta=Object.fromEntries(['uploads','uploadedBytes','downloads','dispatches'].map(key=>[key,backend.stats[key]-before[key]]));
    assert.equal(delta.uploads,mode==='singleBatch'?1:20);
    assert.equal(delta.downloads,mode==='singleBatch'?1:20);
    assert.equal(delta.dispatches,mode==='singleBatch'?5:100);
    assert.equal(delta.uploadedBytes,2560);
    transactions[mode]=delta;
    if(iteration>=3)modes[mode].push(ms);
   }
   assert.equal((await backend.inspect()).liveAllocations,6);
  }
  report.batch20Comparison={people:20,warmups:3,repetitions:12,verifiedSameOutputs:true,uploadedBytes:2560,downloadedPayloadBytes:1280,
   parallelSessions:{...summary(modes.parallelSessions),transactions:transactions.parallelSessions},
   singleBatch:{...summary(modes.singleBatch),transactions:transactions.singleBatch},
   medianSpeedup:summary(modes.parallelSessions).medianMs/summary(modes.singleBatch).medianMs,
   semantics:'Rows are independent characters sharing the same weights; batching does not merge their gameplay contexts.'};
  console.log(`${backend.info.vendor}, 20 characters: parallel sessions ${report.batch20Comparison.parallelSessions.medianMs.toFixed(3)} ms, one batch ${report.batch20Comparison.singleBatch.medianMs.toFixed(3)} ms, speedup ${report.batch20Comparison.medianSpeedup.toFixed(2)}x`);
 }
 await assert.rejects(mlp.infer(session,tensor([1,31])),/observations/);
 await mlp.close();mlp=null;
 assert.equal((await backend.inspect()).liveAllocations,0);
 report.status='passed';report.allocationsAfterClose=0;
 await fs.writeFile(new URL(`${batch20?'batch20':'result'}-${backend.info.vendor}${workerData?.direct?'-direct':''}.json`,import.meta.url),JSON.stringify(report,null,2)+'\n');
 console.log(`${backend.info.vendor}: ${report.gemmCases.length} Gemm cases, MLP batches and independent sessions passed`);
}finally{await mlp?.close();await backend.dispose();}
if(workerData?.direct)parentPort.postMessage({done:true});
