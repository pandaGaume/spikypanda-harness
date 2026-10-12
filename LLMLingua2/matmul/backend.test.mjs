import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {makePlan,referenceKernel,createRegistry} from './plan.mjs';
import {packRight,computeTiles} from './kernels.mjs';
import {MatMulWorkerPool,sharedCopy} from './pool.mjs';
import {registerWorkerMatMul,registerBlockedMatMul} from './backend.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const panda=process.env.SPIKYPANDA_ROOT??path.resolve(root,'../../../spikypanda');
const {OnnxParser,OnnxGraphBuilder}=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/index.js')));
const shapes=[[[3],[3]],[[3],[2,3,5]],[[2,5,3],[3]],[[2,1,5,7],[1,3,7,6]],[[5,13],[13,7]],[[1,1],[1,1]],[[0,3],[3,5]],[[3,0],[0,5]]];
const product=s=>s.reduce((a,b)=>a*b,1);
test('Blocked and shared worker MatMul preserve the reference exactly on vectors, broadcast, tiles and empty dimensions',async()=>{
    const pool=new MatMulWorkerPool(4);
    try {
        for(const [as,bs] of shapes){
            const a={shape:as,data:Float32Array.from({length:product(as)},(_,i)=>Math.sin(i)*3)},b={shape:bs,data:Float32Array.from({length:product(bs)},(_,i)=>Math.cos(i)*2)};
            const expected=referenceKernel().execute([a,b])[0],plan=makePlan(as,bs),packed=packRight(b.data,plan.bBatches,plan.k,plan.n);
            assert.deepEqual(plan.shape,expected.shape);
            const blocked=new Float32Array(expected.data.length);computeTiles(a.data,packed,blocked,plan);assert.deepEqual(blocked,expected.data);
            const workers=new Float32Array(new SharedArrayBuffer(blocked.byteLength));await pool.run(sharedCopy(a.data),sharedCopy(packed),workers,plan);assert.deepEqual(workers,expected.data);
        }
    }finally{await pool.close();}
});
test('Worker backend executes ONNX through the native async graph and existing registry',async()=>{
    const pool=new MatMulWorkerPool(2);
    try {
        const vectors=JSON.parse(fs.readFileSync(path.join(panda,'packages/tests/onnx-ops/transformer-vectors.json'),'utf8')).filter(c=>c.name.startsWith('matmul-'));
        assert.ok(vectors.length>=4);
        for(const c of vectors){
            const model=OnnxParser.parse(fs.readFileSync(path.join(panda,'packages/tests/onnx-ops/models',c.modelFile)));
            const feeds=new Map(Object.entries(c.inputs).map(([k,v])=>[k,{shape:v.shape,data:Float32Array.from(v.data)}]));
            const expected=new OnnxGraphBuilder(createRegistry()).build(model).graph.infer(feeds);
            const blockedRegistry=createRegistry();registerBlockedMatMul(blockedRegistry);
            const blocked=new OnnxGraphBuilder(blockedRegistry).build(model).graph.infer(feeds);
            for(const [name,tensor] of expected)assert.deepEqual(blocked.get(name).data,tensor.data);
            const registry=createRegistry();registerWorkerMatMul(registry,pool);
            assert.equal(registry.getActiveBackend('MatMul'),'experimental-js-workers');
            const graph=new OnnxGraphBuilder(registry).build(model).graph;
            for(let iteration=0;iteration<2;iteration++){
                const actual=await graph.inferAsync(feeds);
                for(const [name,tensor] of expected){assert.deepEqual(actual.get(name).shape,tensor.shape);assert.deepEqual(actual.get(name).data,tensor.data);}
            }
        }
    }finally{await pool.close();}
});
test('Invalid contractions and broadcasts are rejected',()=>{
    assert.throws(()=>makePlan([2,3],[4,2]),/inner dimensions/);
    assert.throws(()=>makePlan([2,3,4],[3,4,2]),/broadcast/);
});
