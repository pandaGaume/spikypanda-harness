import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { createNodeWebGpuBackend } from './webgpu.backend.mjs';
const powerPreference=process.argv[2] || 'high-performance';

const home=path.dirname(fileURLToPath(import.meta.url));
const panda=process.env.SPIKYPANDA_ROOT || 'C:/Users/GuillaumePelletier/Documents/GitHub/spikypanda';
const core=await import(pathToFileURL(path.join(panda,'packages/dev/core/dist/index.js')));
const onnx=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/index.js')));
const {ComputeGraph,DataLink,Kernel,Session,readTensor}=core;
const {DeviceMatMulNode,TensorDownloadNode,attachComputeBackend,registerDeviceMatMul,createRegistry}=onnx;
const nodeInfo=(name='Y',opType='MatMul')=>({name,opType,inputs:['A','B'],outputs:[name],attributes:new Map(),listAttributes:new Map()});
class Input extends Kernel {
    nodeType='input'; outputShapes=[];
    constructor(id) { super();this.id=id; }
    execute(inputs) { return inputs; }
}
function graph(registry=createRegistry()) {
    const a=new Input('A'),b=new Input('B'),multiply=registry.create(nodeInfo(),new Map());
    return {graph:new ComputeGraph([multiply,a,b],[new DataLink(a,multiply,0),new DataLink(b,multiply,1)]),multiply};
}
const cpuRegistry=createRegistry();
const cpuMultiply=(a,b)=>cpuRegistry.create(nodeInfo(),new Map()).execute([a,b])[0];
const tensor=(shape,offset=0)=>{
    const count=shape.reduce((a,b)=>a*b,1);
    return {shape,data:Float32Array.from({length:count},(_,i)=>Math.sin(i*0.23+offset)*0.5)};
};
function compare(actual,expected) {
    assert.deepEqual(actual.shape,expected.shape);
    assert.equal(actual.data.length,expected.data.length);
    let maxError=0;
    for(let i=0;i<actual.data.length;i++) {
        const error=Math.abs(actual.data[i]-expected.data[i]);
        maxError=Math.max(error,maxError);
        assert.ok(error<=3e-5+3e-5*Math.abs(expected.data[i]),`Value ${i}: ${error}`);
    }
    return maxError;
}
const beforeStartup=performance.now();
const backend=await createNodeWebGpuBackend(panda,{powerPreference});
const report={
    status:'running',validationDate:'2026-10-11',node:process.version,
    implementation:'FP32 tiled 8x8 WGSL shader through native Node Dawn/D3D12, no CUDA',
    python:false,pytorch:false,cublas:false,device:backend.info,
    startupMilliseconds:performance.now()-beforeStartup,cases:[],integration:{},benchmarks:[],
};
const gpuRegistry=createRegistry();registerDeviceMatMul(gpuRegistry,'webgpu');
const {graph:g,multiply}=graph(gpuRegistry);
const session=new Session(g);
const detach=attachComputeBackend(session,backend);
try {
    for(const [name,as,bs] of [
        ['matrix',[3,5],[5,7]],['tiles-and-tails',[17,19],[19,23]],
        ['dot',[19],[19]],['vector-matrix',[5],[5,7]],['matrix-vector',[3,5],[5]],
        ['batch',[2,3,5],[2,5,7]],['broadcast',[2,1,3,5],[1,4,5,7]],
        ['zero-inner',[2,0],[0,3]],['empty',[0,3],[3,2]],['empty-batch',[0,2,3],[1,3,2]],
    ]) {
        const a=tensor(as),b=tensor(bs,1),expected=cpuMultiply(a,b);
        const ra=await backend.upload(a),rb=await backend.upload(b),before={...backend.stats};
        const output=(await g.inferAsync(new Map([['A',ra],['B',rb]]),session)).get('Y');
        assert.equal(backend.stats.uploads,before.uploads);assert.equal(backend.stats.downloads,before.downloads);
        assert.throws(()=>output.data,/explicit download/);
        const maxError=compare(await readTensor(output),expected);
        report.cases.push({name,shape:output.shape,maxError,gpuMilliseconds:null,passed:true});
        await Promise.all([ra.storage.dispose(),rb.storage.dispose(),output.storage.dispose()]);
    }
    // Binary transfer preserves all FP32 bit patterns, including NaN and infinities.
    const bits=new Uint32Array([0x7fc00001,0x7f800000,0xff800000,0x80000000]);
    const value=await backend.upload({shape:[4],data:new Float32Array(bits.buffer)});
    const copied=await readTensor(value);
    assert.deepEqual(new Uint32Array(copied.data.buffer),bits);
    await value.storage.dispose();report.integration.binaryBitPatternsPreserved=true;

    // Native DataLinks between two device nodes retain all intermediate data on the GPU.
    const a=new Input('A'),b=new Input('B'),c=new Input('C');
    const first=new DeviceMatMulNode(nodeInfo('middle'),'webgpu'),second=new DeviceMatMulNode(nodeInfo('Y'),'webgpu');
    const chain=new ComputeGraph([second,first,c,a,b],[
        new DataLink(a,first,0),new DataLink(b,first,1),new DataLink(first,second,0),new DataLink(c,second,1),
    ]);
    const chainSession=new Session(chain);attachComputeBackend(chainSession,backend);
    const av=tensor([17,19]),bv=tensor([19,23],1),cv=tensor([23,11],2);
    const resident=await Promise.all([av,bv,cv].map(t=>backend.upload(t)));
    const expected=cpuMultiply(cpuMultiply(av,bv),cv),before={...backend.stats};
    for(let pass=0;pass<2;pass++) {
        const output=(await chain.inferAsync(new Map([['A',resident[0]],['B',resident[1]],['C',resident[2]]]),chainSession)).get('Y');
        assert.equal(backend.stats.uploads,before.uploads);assert.equal(backend.stats.downloads,before.downloads+pass);
        compare(await readTensor(output),expected);
        assert.equal(first.bag?.lastOutputs,undefined);
        await output.storage.dispose();await chainSession.nodeStateOf(first).lastOutputs[0].storage.dispose();
    }
    report.integration.residentChain={passes:2,dispatches:backend.stats.dispatches-before.dispatches,additionalUploads:backend.stats.uploads-before.uploads,downloads:backend.stats.downloads-before.downloads};

    const download=new TensorDownloadNode({...nodeInfo('host','Download'),inputs:['middle']});
    const cpu=cpuRegistry.create(nodeInfo('CPU'),new Map());
    const mixed=new ComputeGraph([a,b,c,first,download,cpu],[
        new DataLink(a,first,0),new DataLink(b,first,1),new DataLink(first,download,0),new DataLink(download,cpu,0),new DataLink(c,cpu,1),
    ]);
    const mixedSession=new Session(mixed);attachComputeBackend(mixedSession,backend);
    const mixedResult=(await mixed.inferAsync(new Map([['A',resident[0]],['B',resident[1]],['C',cv]]),mixedSession)).get('CPU');
    compare(mixedResult,expected);report.integration.explicitDownloadBoundary=true;
    await mixedSession.nodeStateOf(first).lastOutputs[0].storage.dispose();
    await Promise.all(resident.map(t=>t.storage.dispose()));

    const other=await createNodeWebGpuBackend(panda,{powerPreference}),otherSession=new Session(g);
    const detachOther=attachComputeBackend(otherSession,other);
    try {
        const inputs=(x,y)=>new Map([['A',{shape:[1,1],data:new Float32Array([x])}],['B',{shape:[1,1],data:new Float32Array([y])}]]);
        const [one,two]=await Promise.all([g.inferAsync(inputs(2,5),session),g.inferAsync(inputs(3,7),otherSession)]);
        assert.equal((await readTensor(one.get('Y'))).data[0],10);assert.equal((await readTensor(two.get('Y'))).data[0],21);
        await assert.rejects(backend.upload(two.get('Y')),/Foreign/);
        await one.get('Y').storage.dispose();await assert.rejects(readTensor(one.get('Y')),/disposed/);
        await two.get('Y').storage.dispose();report.integration.parallelNativeGpuSessions=true;
        report.integration.foreignAndReleasedAllocationsRejected=true;
    } finally { detachOther();await other.dispose(); }
    await assert.rejects(backend.execute('MatMul',[tensor([2,3]),tensor([4,2])]),/dimensions/);
    await assert.rejects(backend.execute('UnsupportedOperator',[av,bv]),/Unsupported WebGPU operator/);
    await assert.rejects(multiply.executeAsync([av,bv],{nodeState:new Session(g).nodeStateOf(multiply)}),/not attached/);

    // Representative projection sizes. CPU is the generic JS reference, not the optimized worker backend.
    for(const [name,as,bs] of [
        ['projection-short',[22,1024],[1024,1024]],['projection-long-batch',[2,511,1024],[1024,1024]],
    ]) {
        const a=tensor(as),b=tensor(bs,1),cpuStart=performance.now(),expected=cpuMultiply(a,b);
        const cpuMilliseconds=performance.now()-cpuStart;
        const uploadStart=performance.now(),ra=await backend.upload(a),rb=await backend.upload(b);
        const uploadMilliseconds=performance.now()-uploadStart;
        let warmOutput=(await g.inferAsync(new Map([['A',ra],['B',rb]]),session)).get('Y');
        compare(await readTensor(warmOutput),expected);await warmOutput.storage.dispose();
        const samples=[],before={...backend.stats};
        for(let pass=0;pass<5;pass++) {
            const start=performance.now();
            const output=(await g.inferAsync(new Map([['A',ra],['B',rb]]),session)).get('Y');
            const graphMilliseconds=performance.now()-start,gpuMilliseconds=null;
            const readStart=performance.now(),cpuOutput=await readTensor(output),downloadMilliseconds=performance.now()-readStart;
            const maxError=compare(cpuOutput,expected);
            samples.push({graphMilliseconds,gpuMilliseconds,downloadMilliseconds,maxError});
            await output.storage.dispose();
        }
        assert.equal(backend.stats.uploads,before.uploads);
        report.benchmarks.push({name,aShape:as,bShape:bs,cpuReferenceMilliseconds:cpuMilliseconds,uploadMilliseconds,samples,residentUploads:backend.stats.uploads-before.uploads});
        await ra.storage.dispose();await rb.storage.dispose();
    }
    report.integration.allocationsAfterRelease=await backend.inspect();
    assert.equal(report.integration.allocationsAfterRelease.liveAllocations,0);
    report.stats={...backend.stats};report.status='passed';
} finally {detach();await backend.dispose();}
await assert.rejects(backend.upload(tensor([1])),/closed/);report.integration.closedBackendRejected=true;
report.sourcesSha256={};
for(const name of ['webgpu.backend.mjs','webgpu.worker.mjs','worker-backend.mjs','validate-webgpu.mjs','package-lock.json'])
    report.sourcesSha256[name]=createHash('sha256').update(await fs.readFile(path.join(home,name))).digest('hex');
const output=path.resolve(home,powerPreference==='low-power'?'../results/node-webgpu-intel-matmul.json':'../results/node-webgpu-nvidia-matmul.json');
await fs.writeFile(output,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
