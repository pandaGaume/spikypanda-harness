import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {createNodeWebGpuBackend} from './webgpu.backend.mjs';
const home=path.dirname(fileURLToPath(import.meta.url));
const panda=process.env.SPIKYPANDA_ROOT ?? path.resolve(home,'../../../../spikypanda');
const {Session,readTensor}=await import(pathToFileURL(path.join(panda,'packages/dev/core/dist/index.js')));
const {createRegistry,registerDeviceOperators,OnnxGraphBuilder,WEBGPU_OPERATORS}=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/index.js')));
const powerPreference=process.argv[2] ?? 'high-performance';
const backend=await createNodeWebGpuBackend(panda,{powerPreference});
const registry=createRegistry();
const descriptor=(op,attrs={},lists={},count=1)=>({name:'Y',opType:op,inputs:[],outputs:Array.from({length:count},(_,i)=>'Y'+i),attributes:new Map(Object.entries(attrs)),listAttributes:new Map(Object.entries(lists))});
const tensor=(shape,values)=>({shape,data:values?Float32Array.from(values):Float32Array.from({length:shape.reduce((a,b)=>a*b,1)},(_,i)=>Math.sin(i*.71)*.7)});
function compare(a,b){assert.deepEqual(a.shape,b.shape);let error=0;for(let i=0;i<a.data.length;i++){const delta=Math.abs(a.data[i]-b.data[i]);assert.ok(delta<=3e-5+3e-5*Math.abs(b.data[i]),`${i}: ${a.data[i]} / ${b.data[i]}`);error=Math.max(error,delta);}return error;}
const cases=[];
for(const op of ['Add','Sub','Mul','Div','Pow']){
 cases.push([op,[tensor([2,3,5]),tensor([5],[.5,.8,1,1.2,2])]]);
 cases.push([op,[tensor([],[.7]),tensor([2,1,3],[.5,.8,1,1.2,2,3])]]);
 cases.push([op,[tensor([0,3]),tensor([1,3])]]);
}
// Pow requires positive bases for the fractional exponents in these cases.
for(const [op,inputs] of cases)if(op==='Pow')inputs[0].data=Float32Array.from(inputs[0].data,x=>Math.abs(x)+.1);
for(const op of ['Relu','Sigmoid','Tanh','Erf','Exp','Sqrt']){
 cases.push([op,[tensor([137],Array.from({length:137},(_,i)=>op==='Sqrt'?i/20:(i-68)/20))]]);
 cases.push([op,[tensor([0])]]);
}
cases.push(['Softmax',[tensor([2,3,17])],{axis:-1}],['Softmax',[tensor([2,3,17])],{axis:1}],['Softmax',[tensor([3],[1000,1001,999])]],['Softmax',[tensor([2,0])]]);
cases.push(['LayerNormalization',[tensor([2,3,17]),tensor([17],Array(17).fill(1.2)),tensor([17],Array(17).fill(.1))],{axis:-1,epsilon:1e-5},{},3]);
cases.push(['LayerNormalization',[tensor([2,3,17]),tensor([3,17])],{axis:1},{},3]);
cases.push(['LayerNormalization',[tensor([2,1024]),tensor([1024],Array(1024).fill(1))],{axis:-1},{},3]);
cases.push(['LayerNormalization',[tensor([2,17],Array(34).fill(.25)),tensor([],[1])],{axis:-1},{},3]);
cases.push(['Transpose',[tensor([2,3,5])],{},{perm:[1,2,0]}],['Transpose',[tensor([2,3,5])]],['Transpose',[tensor([0,3])]],['Transpose',[tensor([],[2])]]);
cases.push(['Gather',[tensor([4,3]),tensor([2,2],[0,-1,2,1])]],['Gather',[tensor([2,4,3]),tensor([],[2])],{axis:1}],['Gather',[tensor([2,4,3]),tensor([0])],{axis:-2}]);
cases.push(['Pow',[tensor([4],[-2,-2,-2,-2]),tensor([4],[2,3,-2,-3])]]);
cases.push(['Reshape',[tensor([2,3,5]),tensor([2],[0,-1])]],['Flatten',[tensor([2,3,5])],{axis:-1}],['Squeeze',[tensor([1,2,1,3]),tensor([2],[0,2])]],['Squeeze',[tensor([1,2,1,3])]],['Unsqueeze',[tensor([2,3]),tensor([2],[0,-1])]],['Reshape',[tensor([0,3]),tensor([2],[0,3])],{allowzero:1}]);
cases.push(['Relu',[tensor([4194305],Array.from({length:4194305},(_,i)=>(i%17)-8))]]);
cases.push(['Softmax',[tensor([65536,1])]]);
const report={status:'running',notes:['CPU Flatten negative axis normalized in reference descriptor because generic CPU currently does not normalize it'],device:backend.info,cases:[],integration:{}};
try{
 for(const [op,inputs,attrs={},lists={},count=1] of cases){
  const info=descriptor(op,attrs,lists,count);const cpuInfo=op === "Flatten" && attrs.axis < 0 ? descriptor(op,{...attrs,axis:attrs.axis+inputs[0].shape.length},lists,count) : info;
  const cpu=registry.create(cpuInfo,new Map()).execute(inputs);
  const resident=[];
  for(let i=0;i<inputs.length;i++)resident.push(['Gather','Reshape','Squeeze','Unsqueeze'].includes(op)&&i===1?inputs[i]:await backend.upload(inputs[i]));
  try{
   const output=await backend.execute(op,resident,info);assert.equal(output.length,cpu.length);
   try{const errors=[];for(let i=0;i<output.length;i++)errors.push(compare(await readTensor(output[i]),cpu[i]));
    report.cases.push({op,shapes:inputs.map(t=>t.shape),attrs,lists,outputCount:count,maxError:Math.max(...errors)});
   }finally{for(const t of output)await t.storage.dispose();}
  }finally{for(const t of resident)await t.storage?.dispose();}
 }
 await assert.rejects(backend.execute('Add',[tensor([2]),tensor([3])]),/broadcast/);
 await assert.rejects(backend.execute('Transpose',[tensor([2,3])],descriptor('Transpose',{}, {perm:[1,1]})),/permutation/);
 await assert.rejects(backend.execute('Softmax',[tensor([2,3])],descriptor('Softmax',{axis:2})),/axis/);
 await assert.rejects(backend.execute('Gather',[tensor([2,3]),tensor([1],[2])]),/out of range/);
 await assert.rejects(backend.execute('Reshape',[tensor([2,3]),tensor([2],[-1,-1])]),/reshape/);
 await assert.rejects(backend.execute('Unsqueeze',[tensor([2,3]),tensor([2],[0,0])]),/Duplicate/);
 await assert.rejects(backend.execute('LayerNormalization',[tensor([2,0]),tensor([0])]),/empty normalized/);
 const control=await backend.upload(tensor([1],[0]));
 try {await assert.rejects(backend.execute('Gather',[tensor([2,3]),control]),/control data/);}finally{await control.storage.dispose();}
 await assert.rejects(backend.execute('Reshape',[tensor([2]),{shape:[1],data:new Float32Array([1,2])}]),/data and shape/);
 report.integration.invalidAttributesRejected=true;
 // The fixture is an ONNX topology. Both paths use the same native builder and runtime.
 const fixture=JSON.parse(await fs.readFile(path.join(home,'operator-chain.json'),'utf8'));
 const model={...fixture,nodes:fixture.nodes.map(n=>({...n,attributes:new Map(Object.entries(n.attributes??{})),listAttributes:new Map(Object.entries(n.listAttributes??{}))}))};
 const gpuRegistry=createRegistry();registerDeviceOperators(gpuRegistry,'webgpu',WEBGPU_OPERATORS);
 const cpuGraph=new OnnxGraphBuilder(registry).build(model).graph,gpuGraph=new OnnxGraphBuilder(gpuRegistry).build(model).graph;
 const {attachComputeBackend}=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/index.js')));
 const session=new Session(gpuGraph),detach=attachComputeBackend(session,backend);
 const feeds=new Map([['A',tensor([2,3])],['B',tensor([3,5])],['bias',tensor([5])],['scale',tensor([5],[1,1,1,1,1])]]);
 const expected=cpuGraph.infer(feeds),resident=new Map();
 for(const [name,t] of feeds)resident.set(name,await backend.upload(t));
 const before={...backend.stats};
 try{
  const output=await gpuGraph.inferAsync(resident,session);
  assert.equal(backend.stats.uploads,before.uploads);assert.equal(backend.stats.downloads,before.downloads);
  for(const [key,t] of output)compare(await readTensor(t),expected.get(key));
  report.integration.onnxGraphUnchanged=true;report.integration.intermediateDownloads=0;report.integration.additionalUploads=0;
 }finally{
  detach();const allocations=new Set([...resident.values()].map(t=>t.storage));
  for(const node of gpuGraph.nodes)for(const t of session.nodeStateOf(node).lastOutputs??[])if(t.storage)allocations.add(t.storage);
  for(const allocation of allocations)await allocation.dispose();
 }
 assert.equal((await backend.inspect()).liveAllocations,0);report.integration.allocationsAfterRelease=0;
 report.status='passed';report.sourceSha256={};
 for(const name of ['validate-operators.mjs','operator-chain.json','worker-backend.mjs','webgpu.worker.mjs'])report.sourceSha256[name]=createHash('sha256').update(await fs.readFile(path.join(home,name))).digest('hex');
 for(const name of ['device.backend.ts','webgpu/operators.shader.ts','webgpu/webgpu.backend.ts'])report.sourceSha256['onnx/'+name]=createHash('sha256').update(await fs.readFile(path.join(panda,'packages/dev/onnx/src/onnx/backends',name))).digest('hex');
 await fs.writeFile(path.resolve(home,`../results/webgpu-operators-${backend.info.vendor}.json`),JSON.stringify(report,null,2)+'\n');
 console.log(`${backend.info.vendor}: ${report.cases.length} operator cases and resident ONNX graph passed`);
}finally{await backend.dispose();}
