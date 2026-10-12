import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {HarnessGraphNode} from '../../dist/graph/nodes.js';
import {startFixtureBroker} from './broker.mjs';
import {createRelaySessionClass} from './relay.mjs';

const root=new URL('../',import.meta.url);
function startTextSession(){
 const process=spawn(fileURLToPath(new URL('.venv/Scripts/python.exe',root)),[fileURLToPath(new URL('text-worker.py',import.meta.url))],{stdio:['pipe','pipe','inherit']});
 const lines=createInterface({input:process.stdout})[Symbol.asyncIterator]();
 const receive=async()=>{
  const {value,done}=await lines.next();if(done)throw new Error('Text session exited before completing the graph');
  const response=JSON.parse(value);if(response.event==='error')throw new Error(response.message);return response;
 };
 const send=value=>process.stdin.write(JSON.stringify(value)+'\n');
 return {receive,send,async close(){
  if(process.exitCode!==null)return;
  send({command:'close'});process.stdin.end();
  await new Promise(resolve=>{const timer=setTimeout(()=>process.kill(),10000);process.once('exit',()=>{clearTimeout(timer);resolve();});});
 }};
}

export async function createFlow({core,built,model,gpuNodes,relayMode=false}){
 const {RuntimeGraph,RuntimeGraphBuilder,Session,NodeRegistry,LinkRegistry,Channel,DataLink,cloneable,materializeSubGraphInto,readTensor}=core;
 const document=JSON.parse(fs.readFileSync(new URL('flow.json',import.meta.url),'utf8'));
 const declaredModel=fileURLToPath(new URL(document.onnx.source,import.meta.url));
 assert.equal(declaredModel,fileURLToPath(new URL('exports/preoptimized/model.onnx',root)));
 const sources=built.graph.nodes.filter(node=>node.opsc().length===0);
 for(let i=0;i<sources.length;i++){
  const source=sources[i];if(!source.id)source.id=`onnx-source-${i}`;
  if(!document.model.nodes.some(node=>node.id===source.id))document.model.nodes.push({id:source.id,typeId:`onnx.source.${i}`});
  document.model.connections.push({typeId:'test.context-link',from:document.onnx.activation.from,to:{node:source.id,port:document.onnx.activation.port}});
 }
 const consume=(node,session,slot)=>{
  const link=node.opsc().find(link=>(link.toSlot??link.slot)===slot);
  assert(link,`Unwired input ${node.id}.${slot}`);
  const value=session.consume(session.graph.links.indexOf(link));
  assert.notEqual(value,undefined,`Missing input ${node.id}.${slot}`);return value;
 };
 const publish=(node,session,slot,value)=>{
  for(const link of node.onsc().filter(link=>link.slot===slot))session.publish(session.graph.links.indexOf(link),value);
 };
 const log=(session,node,event)=>{
  const state=session.nodeStateOf(node);
  const entry={node:node.id,...event,correlation:state.run.id,session:session.id??'shared'};
  state.trace.push(entry);state.timeline?.push(entry);
 };
 class FlowNode extends HarnessGraphNode{
  async fireAsync(session){
   const state=session.nodeStateOf(this);
   if(state.run.signal?.aborted)throw new Error('Relay was cancelled');
   assert.equal(state.run.activeDomain,this.region,`Incorrect runtime domain at ${this.id}`);
   log(session,this,{kind:'runtime',domain:this.region,role:this.resolver});
   if(this.resolver==='prompt'){
    const {name,...kwargs}=state.run.case;
    const packet={correlation:state.run.id,originalPrompt:state.run.case.context.join('\n\n'),kwargs};
    state.packet=packet;publish(this,session,0,packet);
   }else if(this.resolver==='tokenize'){
    const packet=consume(this,session,0);state.packet=packet;
    state.text.send({command:'compress',kwargs:packet.kwargs});
    const response=await state.text.receive();assert.equal(response.event,'tokens');
    const tensor=name=>({name,shape:response.inputs[name].shape,data:Float32Array.from(response.inputs[name].data)});
    publish(this,session,0,tensor('input_ids'));publish(this,session,1,tensor('attention_mask'));
    publish(this,session,2,{...packet,inputs:response.inputs});
    publish(this,session,3,true);
   }else if(this.resolver==='reconstruct'){
    const logits=consume(this,session,0),packet=consume(this,session,1);state.packet=packet;
    assert(logits.storage,'Expected device-resident logits');
    const cpu=await readTensor(logits);
    state.text.send({command:'logits',shape:cpu.shape,data:Array.from(cpu.data)});
    const response=await state.text.receive();assert.equal(response.event,'compressed');assert.equal(response.forward_calls,1);
    state.result=response.result;
    publish(this,session,0,{correlation:packet.correlation,prompt:response.result.compressed_prompt});
   }else if(this.resolver==='reasoner'){
    const packet=consume(this,session,0);state.packet=packet;
    const result=await state.broker.reasoner.callTool('reasoner_accept',packet);
    assert(!result.isError,JSON.stringify(result));state.result=result;
   }else throw new Error('Unknown test resolver');
  }
 }
 class TransitionLink extends DataLink{transition='';targetDomain='';}
 cloneable(TransitionLink.prototype,'transition');
 cloneable(TransitionLink.prototype,'targetDomain');
 const nodes=new NodeRegistry(),links=new LinkRegistry();
 sources.forEach((node,i)=>nodes.register(`onnx.source.${i}`,()=>node,{label:'ONNX source',inputPorts:[],outputPorts:[]}));
 for(const name of ['prompt','tokenize','reconstruct','reasoner'])nodes.register(`test.${name}`,()=>new FlowNode(),{label:name,inputPorts:[],outputPorts:[]});
 nodes.register('onnx.input_ids',()=>built.inputNodes.get('input_ids'),{label:'input_ids',inputPorts:[],outputPorts:[]});
 nodes.register('onnx.attention_mask',()=>built.inputNodes.get('attention_mask'),{label:'attention_mask',inputPorts:[],outputPorts:[]});
 nodes.register('onnx.logits',()=>built.outputNodes.get('logits'),{label:'logits',inputPorts:[],outputPorts:[]});
 links.register('test.context-link',()=>new Channel(),{label:'Context'});
 links.register('test.tensor-link',()=>new DataLink(),{label:'Tensor'});
 links.register('test.transition-link',()=>new TransitionLink(),{label:'Domain transition'});
 const boundary=new RuntimeGraph([],[],'static');
 const materialized=materializeSubGraphInto(boundary,JSON.stringify(document),id=>nodes.create(id),id=>links.create(id));
 assert.deepEqual(materialized.missingTypeIds,[]);assert.deepEqual(materialized.missingLinkTypeIds,[]);assert.deepEqual(materialized.skipped,[]);
 for(const [id,node] of materialized.instances)node.id=id;
 const graph=new RuntimeGraphBuilder().withMode('static').withNodes(...new Set([...built.graph.nodes,...boundary.nodes])).withLinks(...built.graph.links,...boundary.links).build();
 graph.id=document.id;
 assert.equal(graph.nodes.filter(n=>n instanceof RuntimeGraph).length,0,'An ONNX container would invalidate the flat traversal test');
 const operations=new Set(model.nodes.map(n=>n.outputs[0]));
 for(const node of graph.nodes)if(operations.has(node.id)){
  const original=node.fireAsync;
  node.fireAsync=async function(session,t){
   if(session.nodeStateOf(this).run.signal?.aborted)throw new Error('Relay was cancelled');
   assert.equal(session.nodeStateOf(this).run.activeDomain,'onnx',`Incorrect runtime domain at kernel ${this.id}`);
   log(session,this,{kind:'kernel',domain:'onnx',backend:gpuNodes.has(this.id)?'webgpu':'cpu'});
   return original.call(this,session,t);
  };
 }
 class FlowSession extends Session{
  deliverLinkRef(ref){
   const link=this.graph.links[ref.linkIndex];
   if(link.transition){
    const state=this.nodeStateOf(link.ofin);
    state.run.activeDomain=link.targetDomain;
    log(this,link.ofin,{kind:'transition',from:link.oini.id,to:link.ofin.id,link:link.transition,targetDomain:link.targetDomain});
   }
   return super.deliverLinkRef(ref);
  }
 }
 const RelaySession=createRelaySessionClass(core,FlowSession);
 const SessionClass=relayMode?RelaySession:FlowSession;
 let text,broker;
 const texts=new Set();
 const close=async()=>{try{await Promise.allSettled([...texts].map(worker=>worker.close()));texts.clear();}finally{await broker?.close();}};
 const runRelays=async({session,backend,weights,protectedNames,report,configureComputeSession})=>{
  const spec=JSON.parse(fs.readFileSync(new URL('relay.json',import.meta.url),'utf8'));
  assert.equal(spec.policy,'handoff');assert.equal(spec.sourceAfterHandoff,'await-result');
  const targetScope=new Set(built.graph.nodes),sourceScope=new Set(graph.nodes.filter(node=>!targetScope.has(node)));
  const ingress=graph.links.flatMap((link,index)=>link.oini.id===spec.ingress.sourceNode&&targetScope.has(link.ofin)?[index]:[]);
  const returns=graph.links.flatMap((link,index)=>link.transition===spec.return.transition?[index]:[]);
  assert(ingress.length>=2);assert.equal(returns.length,1);
  assert.equal(graph.links[returns[0]].ofin.id,spec.return.destinationNode);
  assert.equal(graph.links[returns[0]].toSlot??graph.links[returns[0]].slot,spec.return.destinationPort);
  const cases=JSON.parse(fs.readFileSync(new URL('cases.json',root),'utf8')).slice(0,2);
  const reference=JSON.parse(fs.readFileSync(new URL('results/reference.json',root),'utf8'));
  const timeline=[],jobs=[];
  let arrivals=0,open;
  const admittedTogether=new Promise(resolve=>{open=resolve;});
  try{
   broker=await startFixtureBroker();
   for(let i=0;i<cases.length;i++){
    const source=i===0?session:new RelaySession(graph),target=new RelaySession(graph);
    source.id=`harness-${i+1}`;target.id=`onnx-${i+1}`;
    const worker=startTextSession();texts.add(worker);
    const compute=configureComputeSession(target),trace=[],correlation=`relay-${i+1}`;
    const sourceRun={id:correlation,case:cases[i],activeDomain:'harness'};
    const targetRun={id:correlation,activeDomain:spec.ingress.targetDomain};
    for(const node of graph.nodes){
     Object.assign(source.nodeStateOf(node),{sessionOwnedIO:true,text:worker,broker,trace,timeline,run:sourceRun});
     Object.assign(target.nodeStateOf(node),{sessionOwnedIO:true,trace,timeline,run:targetRun});
    }
    const record=source.configureRelay({id:`handoff-${i+1}`,correlation,target,ingress,returns,scope:targetScope,
     accept:async()=>{if(++arrivals===cases.length)open();await admittedTogether;},
     observe:event=>{const entry={...event,session:source.id,targetSession:target.id};trace.push(entry);timeline.push(entry);}});
    jobs.push({source,target,worker,compute,trace,record,index:i});
   }
   // A test barrier makes both independent sessions enter their relay before either completes.
   const outcomes=await Promise.allSettled(jobs.map(async job=>{
    const {source,worker,index:i,trace,record}=job;
    try{
     assert.equal((await worker.receive()).event,'ready');
     const started=performance.now();await core.Scheduler.RunStaticAsync(source,i,{nodes:sourceScope});
     const seconds=(performance.now()-started)/1000;
     assert.equal(record.status,'completed');
     const reconstruction=source.nodeStateOf(materialized.instances.get('reconstruct')).result;
     assert.equal(reconstruction.compressed_prompt,reference[i].result.compressed_prompt,'Official text reconstruction changed');
     const received=broker.received.find(packet=>packet.correlation===record.correlation);
     assert(received);assert.equal(received.prompt,reconstruction.compressed_prompt);
     const kernels=trace.filter(event=>event.kind==='kernel');
     assert.equal(kernels.length,model.nodes.length);assert(kernels.every(event=>event.session===job.target.id));
     assert.equal(kernels.filter(event=>event.backend==='webgpu').length,gpuNodes.size);
     const accepted=trace.findIndex(event=>event.kind==='relay-accepted'),resumed=trace.findIndex(event=>event.kind==='relay-resumed');
     assert(accepted>=0&&resumed>accepted);
     assert(trace.slice(accepted+1,resumed).filter(event=>event.kind==='runtime').every(event=>event.session!==source.id),'Source progressed while awaiting the relay');
     assert(trace.findIndex(event=>event.role==='reconstruct')>resumed);
     assert.notEqual(source.nodeStateOf(materialized.instances.get('reconstruct')).run,job.target.nodeStateOf(materialized.instances.get('reconstruct')).run);
     return {case:cases[i].name,correlation:record.correlation,sourceSession:source.id,targetSession:job.target.id,seconds,compressedPrompt:received.prompt,exactOfficialText:true,operationsFired:kernels.length,gpuOperationsFired:gpuNodes.size,trace};
    }catch(error){open();throw error;}
   }));
   for(const outcome of outcomes)if(outcome.status==='rejected')throw outcome.reason;
   const passes=outcomes.map(outcome=>outcome.value);
   const firstResume=timeline.findIndex(event=>event.kind==='relay-resumed');
   assert.equal(timeline.slice(0,firstResume).filter(event=>event.kind==='relay-accepted').length,2);
   assert.equal(new Set(timeline.slice(0,firstResume).filter(event=>event.kind==='kernel').map(event=>event.session)).size,2);
   // Readback occurred in the source before releasing target-owned intermediates.
   for(const job of jobs)for(const [name,tensor] of job.compute.memory.values)if(!protectedNames.has(name)&&tensor.storage)await tensor.storage.dispose();
   const live=await backend.inspect();assert.equal(live.liveAllocations,weights.size,'Relay device allocations leaked');
   const result={status:'passed',proof:'Native scoped static scheduling and asynchronous link delivery, two concurrent source sessions and two independent ONNX sessions on one flat graph',newScheduler:false,nestedGraphNodes:0,sessionCount:4,concurrentRelays:2,graphNodes:graph.nodes.length,graphLinks:graph.links.length,onnxOperators:model.nodes.length,gpuOperators:gpuNodes.size,liveWeightAllocations:live.liveAllocations,brokerDiscovery:broker.providers,device:report.device,passes,timeline,limitations:['Local await-result relay only; no remote or durable recovery contract.','The worker serializes GPU commands; overlapping sessions do not prove simultaneous GPU execution.','Reasoner is a local recording fixture.','Two short prompts, one inference batch per prompt.']};
   fs.writeFileSync(new URL('relay-result.json',import.meta.url),JSON.stringify(result,null,2));
   console.log(`Relay passed: ${passes.length} overlapping traversals, four native sessions, exact official text and no intermediate GPU allocations`);
  }finally{
   for(const job of jobs){
    for(const [name,tensor] of job.compute.memory.values)if(!protectedNames.has(name)&&tensor.storage)await tensor.storage.dispose();
    job.compute.detach();
   }
   await close();broker=null;
  }
 };
 return {graph,close,createSession:()=>new SessionClass(graph),async run(options){
  if(relayMode)return runRelays(options);
  const {session,backend,memory,countTemplate,weights,protectedNames,report}=options;
  try{
   broker=await startFixtureBroker();text=startTextSession();texts.add(text);assert.equal((await text.receive()).event,'ready');
   const cases=JSON.parse(fs.readFileSync(new URL('cases.json',root),'utf8')).slice(0,2);
   const reference=JSON.parse(fs.readFileSync(new URL('results/reference.json',root),'utf8'));
   const passes=[];
   for(let i=0;i<cases.length;i++){
    const trace=[],run={id:`principle-${i+1}`,case:cases[i],activeDomain:'harness'};
    for(const node of graph.nodes)Object.assign(session.nodeStateOf(node),{sessionOwnedIO:true,text,broker,trace,run});
    memory.remaining=new Map(countTemplate);memory.values=new Map(weights);
    const start=performance.now();await graph.runAsync(i,session);const seconds=(performance.now()-start)/1000;
    const reconstruction=session.nodeStateOf(materialized.instances.get('reconstruct')).result;
    assert.equal(reconstruction.compressed_prompt,reference[i].result.compressed_prompt,'Official text reconstruction changed');
    const received=broker.received[i];assert.equal(received.correlation,run.id);assert.equal(received.prompt,reconstruction.compressed_prompt);
    assert.notEqual(received.prompt,cases[i].context.join('\n\n'));
    assert.equal(trace.filter(e=>e.kind==='kernel').length,model.nodes.length);
    assert.equal(trace.filter(e=>e.kind==='kernel'&&e.backend==='webgpu').length,gpuNodes.size);
    const promptIndex=trace.findIndex(e=>e.role==='prompt'),inputIndex=trace.findIndex(e=>e.link==='text-to-tensor');
    const firstKernel=trace.findIndex(e=>e.kind==='kernel'),outputIndex=trace.findIndex(e=>e.link==='tensor-to-text');
    const reasonerIndex=trace.findIndex(e=>e.role==='reasoner');
    assert(promptIndex<inputIndex&&inputIndex<firstKernel&&firstKernel<outputIndex&&outputIndex<reasonerIndex);
    for(const [name,tensor] of memory.values)if(!protectedNames.has(name)&&tensor.storage)await tensor.storage.dispose();
    const live=await backend.inspect();assert.equal(live.liveAllocations,weights.size,'Intermediate device allocations leaked');
    passes.push({case:cases[i].name,correlation:run.id,seconds,originalPrompt:cases[i].context.join('\n\n'),compressedPrompt:received.prompt,exactOfficialText:true,operationsFired:model.nodes.length,gpuOperationsFired:gpuNodes.size,liveWeightAllocations:live.liveAllocations,trace});
    console.log(`Flat harness flow: ${cases[i].name}, ${model.nodes.length} operators, compressed prompt delivered through broker, ${seconds.toFixed(3)} s`);
   }
   const result={status:'passed',proof:'One flat Core RuntimeGraph, one native Session, native static async scheduling, live ONNX WebGPU kernels, official text reconstruction, local MCP reasoner fixture',newScheduler:false,nestedGraphNodes:0,sessionCount:1,graphNodes:graph.nodes.length,graphLinks:graph.links.length,onnxOperators:model.nodes.length,gpuOperators:gpuNodes.size,brokerDiscovery:broker.providers,device:report.device,passes,limitations:['A shared native Session changes execution capabilities; no migration to a distinct runtime session is implemented.','Two short prompts only; one inference batch per prompt.','Reasoner is a local recording fixture, not a language model.','Python supplies the official tokenizer and reconstruction; it does not execute model inference.','Static async scheduling; no concurrent branch or remote graph traversal is tested.']};
   fs.writeFileSync(new URL('result.json',import.meta.url),JSON.stringify(result,null,2));
  }finally{await close();text=null;broker=null;}
 }};
}
