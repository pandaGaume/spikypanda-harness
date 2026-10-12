import fs from 'node:fs';
import {createInterface} from 'node:readline';
const serve=process.argv.includes('--serve');
const relayMode=process.argv.includes('--harness-relay');
const harnessFlow=process.argv.includes('--harness-flow')||relayMode;
if(serve)console.log=(...args)=>console.error(...args);
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {createNodeWebGpuBackend} from './webgpu.backend.mjs';
const home=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(home,'..');
const panda=process.env.SPIKYPANDA_ROOT ?? path.resolve(home,'../../../../spikypanda');
const core=await import(pathToFileURL(path.join(panda,'packages/dev/core/dist/index.js')));
const {Session,readTensor}=core;
const {OnnxParser,OnnxGraphBuilder,createRegistry,DeviceOpNode,attachComputeBackend,WEBGPU_OPERATORS}=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/index.js')));
const preference=process.argv[2] ?? 'high-performance',warmups=1,repetitions=3;
const exportHome=path.join(root,'exports/preoptimized'),bytes=fs.readFileSync(path.join(exportHome,'model.onnx'));
const model=OnnxParser.parse(bytes);if(!model)throw new Error('Invalid prepared ONNX');
const supported=new Set(WEBGPU_OPERATORS),placement=new Map(),gpuNodes=new Set();
for(const i of model.initializers)placement.set(i.name,i.dataType===1);
for(const i of model.inputs)placement.set(i.name,false);
for(const n of model.nodes){
 const device=supported.has(n.opType)&&n.inputs.some((name,i)=>placement.get(name)&&(!['Gather','Reshape','Unsqueeze','Squeeze'].includes(n.opType)||i===0));
 if(!supported.has(n.opType)&&n.opType!=='Shape'&&n.inputs.some(name=>placement.get(name)))throw new Error(`Unsupported device boundary ${n.opType}: ${n.outputs[0]}`);
 if(device)gpuNodes.add(n.outputs[0]);for(const out of n.outputs)placement.set(out,device);
}
console.log(`Prepared ONNX: ${model.nodes.length} operators, ${gpuNodes.size} GPU nodes`);
const registry=createRegistry();
for(const op of supported){const fallback=createRegistry();registry.register(op,(info,initializers)=>gpuNodes.has(info.outputs[0])?new DeviceOpNode(info,'webgpu'):fallback.create(info,initializers),100,'model-webgpu-placement');}
const started=performance.now(),fd=fs.openSync(path.join(exportHome,'weights.bin'),'r');let graph,built;
try{built=new OnnxGraphBuilder(registry).build(model,{resolveExternalData(init){
 if(init.externalData.get('location')!=='weights.bin')throw new Error('Unexpected external weights');
 const offset=Number(init.externalData.get('offset')),length=Number(init.externalData.get('length'));
 if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<0)throw new Error('Invalid external range');
 const data=Buffer.allocUnsafe(length);let read=0;while(read<length){const n=fs.readSync(fd,data,read,length-read,offset+read);if(!n)throw new Error('Truncated weights');read+=n;}return data;
}});graph=built.graph;}finally{fs.closeSync(fd);}
console.log(`CPU graph loaded in ${((performance.now()-started)/1000).toFixed(2)} s`);
const flow=harnessFlow?await (await import('../harness-flow/flow.mjs')).createFlow({core,built,model,panda,gpuNodes,relayMode}):null;
if(flow)graph=flow.graph;
const backend=await createNodeWebGpuBackend(panda,{powerPreference:preference,requiredLimits:{maxBufferSize:1073741824,maxStorageBufferBindingSize:1073741824}});
const session=flow?flow.createSession():new Session(graph),detach=attachComputeBackend(session,backend);
const weights=new Map(),protectedNames=new Set(model.initializers.map(i=>i.name));
const countTemplate=new Map();for(const n of model.nodes)for(const name of n.inputs)if(name)countTemplate.set(name,(countTemplate.get(name)??0)+1);
const outputNames=new Set(model.outputs.map(o=>o.name));
const memory={remaining:new Map(),values:new Map(),protectedNames,outputNames};
const report={status:'running',device:backend.info,backend:'Native ONNX graph with WebGPU operator kernels; CPU control and shape kernels',modelSha256:createHash('sha256').update(bytes).digest('hex'),operators:model.nodes.length,gpuNodes:gpuNodes.size,warmups,repetitions,frames:{},sourceSha256:{}};
const outputs={},prefix=`spikypanda-webgpu-${backend.info.vendor}`;
try{
 const uploadStart=performance.now();
 for(const node of graph.nodes){
  if(node.nodeType!=='onnx_initializer')continue;
  const cpu=node.execute()[0];if(!placement.get(cpu.name))continue;
  const resident=await backend.upload(cpu);weights.set(cpu.name,resident);
  session.nodeStateOf(node).residentInitializer=resident;
  node.executeAsync=async function(_inputs,context){return [context.nodeState.residentInitializer];};
 }
 report.weightUploadSeconds=(performance.now()-uploadStart)/1000;report.weightBytes=[...weights.values()].reduce((sum,t)=>sum+t.storage.byteLength,0);
 console.log(`GPU weights ${(report.weightBytes/1e9).toFixed(2)} GB uploaded in ${report.weightUploadSeconds.toFixed(2)} s`);
 const infos=new Map(model.nodes.map(n=>[n.outputs[0],n]));
 for(const node of graph.nodes){
  const info=infos.get(node.id);if(!info)continue;
  session.nodeStateOf(node).allocationLifetime=memory;
  const original=node.executeAsync ?? async function(inputs){return this.execute(inputs);};
  node.executeAsync=async function(inputs,context){
   const results=await original.call(this,inputs,context),lifetime=context.nodeState.allocationLifetime;
   for(let i=0;i<results.length;i++)if(results[i].storage)lifetime.values.set(info.outputs[i],results[i]);
   for(const name of info.inputs){
    const count=(lifetime.remaining.get(name)??0)-1;lifetime.remaining.set(name,count);
    if(count===0&&!lifetime.protectedNames.has(name)&&!lifetime.outputNames.has(name)){const value=lifetime.values.get(name);if(value?.storage)await value.storage.dispose();lifetime.values.delete(name);}
   }
   for(const name of info.outputs)if(!(lifetime.remaining.get(name)>0)&&!lifetime.outputNames.has(name)){const value=lifetime.values.get(name);if(value?.storage)await value.storage.dispose();lifetime.values.delete(name);}
   return results;
  };
 }
 async function inferFeeds(feeds){
   memory.remaining=new Map(countTemplate);memory.values=new Map(weights);
   const before={...backend.stats},start=performance.now();
   const logits=(await graph.inferAsync(feeds,session)).get('logits');if(!logits?.storage)throw new Error('Model logits did not remain on GPU');
   const residentSeconds=(performance.now()-start)/1000,cpu=await readTensor(logits),seconds=(performance.now()-start)/1000;
   for(const [name,t] of memory.values)if(!protectedNames.has(name)&&t.storage)await t.storage.dispose();
   const live=await backend.inspect();if(live.liveAllocations!==weights.size)throw new Error(`Intermediate allocations leaked: ${live.liveAllocations} / ${weights.size}`);
   return {cpu,residentSeconds,seconds,uploads:backend.stats.uploads-before.uploads,downloads:backend.stats.downloads-before.downloads};
 }
 if(flow){
  const configureComputeSession=target=>{
   const lifetime={remaining:new Map(countTemplate),values:new Map(weights),protectedNames,outputNames};
   const detachTarget=attachComputeBackend(target,backend);
   for(const node of graph.nodes){
    const sourceState=session.nodeStateOf(node),targetState=target.nodeStateOf(node);
    targetState.sessionOwnedIO=true;
    if(sourceState.residentInitializer)targetState.residentInitializer=sourceState.residentInitializer;
    if(infos.has(node.id))targetState.allocationLifetime=lifetime;
   }
   return {memory:lifetime,detach:detachTarget};
  };
  await flow.run({session,backend,memory,countTemplate,weights,protectedNames,report,configureComputeSession});
 }else if(serve){
  const send=value=>process.stdout.write(JSON.stringify(value)+'\n');
  send({ready:true,device:backend.info.device,vendor:backend.info.vendor,node:process.version,graph_nodes:graph.nodes.length,gpu_nodes:gpuNodes.size,node_startup_seconds:(performance.now()-started)/1000,weights_bytes:report.weightBytes});
  for await(const line of createInterface({input:process.stdin})){
   const request=JSON.parse(line);if(request.command==='close'){send({closed:true});break;}
   try{
    if(request.command!=='infer')throw new Error('Unknown model service command');
    const feeds=new Map(Object.entries(request.inputs).map(([name,t])=>[name,{shape:t.shape,data:Float32Array.from(t.data)}]));
    const result=await inferFeeds(feeds);send({shape:result.cpu.shape,data:Array.from(result.cpu.data),seconds:result.seconds});
   }catch(error){send({error:error.message});}
  }
 }else{
 const frames=JSON.parse(fs.readFileSync(path.join(root,'results/frames.json'),'utf8'));
 for(const frame of frames){
  const feeds=new Map(Object.entries(frame.inputs).map(([name,t])=>[name,{shape:t.shape,data:Float32Array.from(t.data)}]));
  const samples=[];let cpu;
  for(let i=0;i<warmups+repetitions;i++){
   const result=await inferFeeds(feeds);cpu=result.cpu;
   const {residentSeconds,seconds,uploads,downloads}=result;
   if(i>=warmups)samples.push({residentSeconds,seconds,uploads,downloads});
   console.log(`${backend.info.vendor} ${frame.shape}, ${i===0?'warmup':'measured'} ${seconds.toFixed(3)} s`);
  }
  const seconds=[...samples.map(s=>s.seconds)].sort((a,b)=>a-b)[1];
  outputs[frame.key]={shape:cpu.shape,data:Array.from(cpu.data),seconds};report.frames[frame.key]={shape:frame.shape,samples,medianSeconds:seconds};
  fs.writeFileSync(path.join(root,`results/${prefix}.json`),JSON.stringify(outputs,null,2));
  fs.writeFileSync(path.join(root,`results/${prefix}-benchmark.json`),JSON.stringify(report,null,2));
 }
 report.status='measured-awaiting-logits-and-text-validation';
 for(const name of ['run-model.mjs','webgpu.backend.mjs','webgpu.worker.mjs','worker-backend.mjs'])report.sourceSha256[name]=createHash('sha256').update(fs.readFileSync(path.join(home,name))).digest('hex');
 fs.writeFileSync(path.join(root,`results/${prefix}-benchmark.json`),JSON.stringify(report,null,2));
}
}finally{try{await flow?.close();}finally{detach();await backend.dispose();}}
