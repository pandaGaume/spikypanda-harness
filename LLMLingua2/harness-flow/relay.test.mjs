import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createRelaySessionClass} from './relay.mjs';
const panda=process.env.SPIKYPANDA_ROOT??path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../../spikypanda');
const core=await import(pathToFileURL(path.join(panda,'packages/dev/core/dist/index.js')));
const {Kernel,DataLink,RuntimeGraphBuilder,Scheduler}=core;
const RelaySession=createRelaySessionClass(core);
const tensor=value=>({shape:[1],data:Float32Array.of(value)});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

function fixture(){
 class Source extends Kernel{
  nodeType='relay-source';outputShapes=[[1],[1]];
  async executeAsync(_inputs,context){return [tensor(context.nodeState.value),tensor(5)];}
 }
 class Compute extends Kernel{
  nodeType='relay-compute';outputShapes=[[1]];
  async executeAsync(inputs,context){
   context.nodeState.entered.resolve();await context.nodeState.gate.promise;
   return [tensor(inputs[0].data[0]-inputs[1].data[0])];
  }
 }
 class Sink extends Kernel{
  nodeType='relay-sink';outputShapes=[[1]];
  execute(inputs){return [tensor(inputs[0].data[0]*2)];}
 }
 const source=new Source(),compute=new Compute(),sink=new Sink();
 source.id='source';compute.id='compute';sink.id='sink';
 const link=(from,to,slot,toSlot)=>{const value=new DataLink(undefined,undefined,slot,slot);value.toSlot=toSlot;value.oini=from;value.ofin=to;return value;};
 const graph=new RuntimeGraphBuilder().withMode('static').withNodes(source,compute,sink).withLinks(link(source,compute,0,0),link(source,compute,1,1),link(compute,sink,0,0)).build();
 const pair=(id,value,options={})=>{
  const sourceSession=new RelaySession(graph),targetSession=new RelaySession(graph),gate=deferred(),entered=deferred();
  for(const node of graph.nodes){sourceSession.nodeStateOf(node).sessionOwnedIO=true;targetSession.nodeStateOf(node).sessionOwnedIO=true;}
  sourceSession.nodeStateOf(source).value=value;
  Object.assign(targetSession.nodeStateOf(compute),{gate,entered});
  const events=[];
  const record=sourceSession.configureRelay({id,correlation:id,target:targetSession,ingress:[0,1],returns:[2],scope:new Set([compute]),observe:event=>events.push(event),...options});
  return {sourceSession,targetSession,record,gate,entered,events,
   run:()=>Scheduler.RunStaticAsync(sourceSession,0,{nodes:new Set([source,sink])}),
   result:()=>sourceSession.nodeStateOf(sink).lastOutputs?.[0].data[0]};
 };
 return {graph,source,compute,sink,pair};
}

test('Two sessions traverse the same stateless nodes and return in reverse departure order',async()=>{
 const f=fixture(),a=f.pair('a',17),b=f.pair('b',28);
 const first=a.run();await a.entered.promise;
 const second=b.run();await b.entered.promise;
 assert.equal(a.result(),undefined);assert.equal(b.result(),undefined);
 assert.notEqual(a.sourceSession.nodeStateOf(f.sink),b.sourceSession.nodeStateOf(f.sink));
 b.gate.resolve();await second;
 assert.equal(b.result(),46);assert.equal(a.result(),undefined);assert.equal(a.record.status,'running');
 a.gate.resolve();await first;
 assert.equal(a.result(),24);assert.equal(a.record.status,'completed');assert.equal(b.record.status,'completed');
 assert.equal(a.targetSession.nodeStateOf(f.sink).lastOutputs,undefined);
 assert.deepEqual(a.events.map(event=>event.kind),['relay-accepted','relay-return','relay-resumed']);
});

test('A rejected admission does not execute the target or resume the source',async()=>{
 const f=fixture(),a=f.pair('rejected',17,{accept:()=>{throw new Error('capacity unavailable');}});
 await assert.rejects(a.run(),/capacity unavailable/);
 assert.equal(a.record.accepted,false);assert.equal(a.record.status,'failed');
 assert.equal(a.targetSession.nodeStateOf(f.compute).lastOutputs,undefined);assert.equal(a.result(),undefined);
});

test('Return routing rejects stale attempts, undeclared destinations and duplicate results',()=>{
 const f=fixture(),a=f.pair('routing',17),ref={kind:'linkRef',linkIndex:2,value:tensor(12)};
 a.record.accepted=true;a.record.status='running';
 const envelope={id:'routing',correlation:'routing',attempt:1,ref};
 assert.throws(()=>a.sourceSession.acceptReturn({...envelope,attempt:0}),/Stale/);
 assert.throws(()=>a.sourceSession.acceptReturn({...envelope,ref:{...ref,linkIndex:0}}),/Undeclared/);
 assert.equal(a.sourceSession.nodeStateOf(f.sink).linksReady,0);
 a.sourceSession.acceptReturn(envelope);
 assert.equal(a.sourceSession.nodeStateOf(f.sink).linksReady,1);
 assert.throws(()=>a.sourceSession.acceptReturn(envelope),/Duplicate/);
});

test('Cancellation rejects an in-flight result without affecting another session',async()=>{
 const f=fixture(),controller=new AbortController(),a=f.pair('cancel',17,{signal:controller.signal}),b=f.pair('healthy',28);
 const first=assert.rejects(a.run(),/cancelled/);await a.entered.promise;
 const second=b.run();await b.entered.promise;
 controller.abort();a.gate.resolve();await first;
 assert.equal(a.record.status,'cancelled');assert.equal(a.result(),undefined);
 b.gate.resolve();await second;assert.equal(b.result(),46);
 const envelope={id:'cancel',correlation:'cancel',attempt:1,ref:{kind:'linkRef',linkIndex:2,value:tensor(12)}};
 assert.throws(()=>a.sourceSession.acceptReturn(envelope),/awaiting|cancelled/);
});

test('Static scope refuses foreign nodes and simultaneous drivers of the same session',async()=>{
 const f=fixture(),a=f.pair('scope',17);
 await assert.rejects(Scheduler.RunStaticAsync(a.sourceSession,0,{nodes:new Set([{}])}),/outside/);
 const running=a.run();await a.entered.promise;
 await assert.rejects(a.run(),/already has an active/);
 a.gate.resolve();await running;assert.equal(a.result(),24);
});

test('A scope that produces no result fails instead of resuming the source',async()=>{
 const f=fixture(),a=f.pair('missing',17,{scope:new Set()});
 await assert.rejects(a.run(),/without all declared results/);
 assert.equal(a.record.status,'failed');assert.equal(a.result(),undefined);
});
