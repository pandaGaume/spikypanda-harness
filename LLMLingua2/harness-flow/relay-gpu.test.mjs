import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createNodeWebGpuBackend} from '../gpu-node/webgpu.backend.mjs';
const panda=process.env.SPIKYPANDA_ROOT??path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../../spikypanda');

test('Independent GPU requests share a worker without mixing results or leaking buffers',async()=>{
 const backend=await createNodeWebGpuBackend(panda,{powerPreference:'high-performance'});
 const tensor=data=>({shape:[2,2],data:Float32Array.from(data)});
 const outputs=[];
 try{
  outputs.push(...(await Promise.all([
   backend.execute('MatMul',[tensor([1,2,3,4]),tensor([2,0,0,3])]),
   backend.execute('Add',[tensor([10,20,30,40]),tensor([1,2,3,4])]),
   backend.execute('MatMul',[tensor([5,6,7,8]),tensor([1,0,0,2])]),
  ])).flat());
  const values=await Promise.all(outputs.map(async tensor=>Array.from(await tensor.storage.read())));
  assert.deepEqual(values,[[2,6,6,12],[11,22,33,44],[5,12,7,16]]);
  const rejected=assert.rejects(backend.execute('MatMul',[tensor([1,2,3,4])]),/two-input/);
  const recovered=backend.execute('MatMul',[tensor([1,2,3,4]),tensor([1,0,0,1])]);
  await rejected;
  outputs.push(...await recovered);
  assert.deepEqual(Array.from(await outputs.at(-1).storage.read()),[1,2,3,4]);
  for(const tensor of outputs)await tensor.storage.dispose();
  assert.equal((await backend.inspect()).liveAllocations,0);
 }finally{for(const tensor of outputs)await tensor.storage.dispose();await backend.dispose();}
});
