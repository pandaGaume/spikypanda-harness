import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
const panda=process.env.SPIKYPANDA_ROOT??path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../../spikypanda');
const {RuntimeGraphBuilder,Session,Kernel,DataLink}=await import(pathToFileURL(path.join(panda,'packages/dev/core/dist/index.js')));

test('A tensor output source port can differ from its destination input port',async()=>{
 class Pair extends Kernel{
  nodeType='test-pair';outputShapes=[[1],[1]];
  execute(){return [{shape:[1],data:Float32Array.of(17)},{shape:[1],data:Float32Array.of(5)}];}
 }
 class Subtract extends Kernel{
  nodeType='test-subtract';outputShapes=[[1]];
  execute(inputs){assert.equal(inputs.length,2);return [{shape:[1],data:Float32Array.of(inputs[0].data[0]-inputs[1].data[0])}];}
 }
 const source=new Pair(),sink=new Subtract();
 const left=new DataLink(undefined,undefined,1,1);left.toSlot=0;left.oini=source;left.ofin=sink;
 const right=new DataLink(undefined,undefined,0,0);right.toSlot=1;right.oini=source;right.ofin=sink;
 const graph=new RuntimeGraphBuilder().withMode('static').withNodes(source,sink).withLinks(left,right).build();
 const session=new Session(graph);for(const node of graph.nodes)session.nodeStateOf(node).sessionOwnedIO=true;
 await graph.runAsync(0,session);
 assert.equal(session.nodeStateOf(sink).lastOutputs[0].data[0],-12);
});
