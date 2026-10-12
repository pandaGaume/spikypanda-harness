import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

/** Common Node transport for isolated GPU worker threads and resident tensor handles. */
export async function createWorkerGpuBackend(panda, { id, workerURL, workerData }) {
    const { DeviceTensor } = await import(pathToFileURL(path.join(panda,'packages/dev/core/dist/index.js')));
    const { planMatMul } = await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/onnx/backends/matmul.plan.js')));
    const worker = new Worker(workerURL,{workerData});
    const pending = new Map(), allocations = new Set();
    let closed = false, busy = false, sequence = 0, scheduled = 0;
    let executionQueue = Promise.resolve();
    let readyResolve, readyReject;
    const ready = new Promise((resolve,reject) => { readyResolve=resolve; readyReject=reject; });
    const fail = error => {
        readyReject(error);
        for (const waiter of pending.values()) waiter.reject(error);
        pending.clear();
    };
    worker.on('error', error => { closed=true; fail(error); });
    worker.on('exit', code => {
        closed=true;
        fail(new Error(`Native GPU worker exited: ${code}`));
    });
    worker.on('message', message => {
        if (message.ready) { readyResolve(message.ready); return; }
        const waiter=pending.get(message.id);
        pending.delete(message.id);
        if (message.error) waiter?.reject(new Error(message.error));
        else waiter?.resolve(message.result);
    });
    function request(command,options = {},transfer = []) {
        if (closed) return Promise.reject(new Error('Native GPU backend is closed'));
        const id=++sequence;
        return new Promise((resolve,reject) => {
            pending.set(id,{resolve,reject});
            try { worker.postMessage({id,command,...options},transfer); }
            catch (error) { pending.delete(id); reject(error); }
        });
    }
    const stats={uploads:0,uploadedBytes:0,downloads:0,dispatches:0,lastGpuMilliseconds:0};
    class Storage {
        location=id;
        dtype='float32';
        disposed=false;
        constructor(ref,byteLength) { this.ref=ref; this.byteLength=byteLength; allocations.add(this); }
        async read() {
            own(this); stats.downloads++;
            return request('download',{ref:this.ref});
        }
        async dispose() {
            if (this.disposed) return;
            this.disposed=true; allocations.delete(this);
            if (!closed) await request('release',{ref:this.ref});
        }
    }
    function own(storage) {
        if (closed) throw new Error('Native GPU backend is closed');
        if (!(storage instanceof Storage) || storage.disposed) throw new Error('Foreign or disposed native GPU allocation');
    }
    const backend={
        id, stats,
        async upload(tensor) {
            if (closed) throw new Error('Native GPU backend is closed');
            if (tensor.storage) {
                own(tensor.storage);
                if (tensor.shape.reduce((a,b)=>a*b,1)*4 !== tensor.storage.byteLength) throw new Error('Device tensor shape and allocation differ');
                return tensor;
            }
            const count=tensor.shape.reduce((a,b)=>a*b,1),data=tensor.data;
            if (tensor.shape.some(d=>!Number.isSafeInteger(d)||d<0) || !Number.isSafeInteger(count) || count!==data.length) throw new Error('CPU tensor shape and data differ');
            const copy=data.slice();
            const ref=await request('upload',{data:copy,shape:tensor.shape},[copy.buffer]);
            stats.uploads++; stats.uploadedBytes+=data.byteLength;
            return new DeviceTensor(tensor.shape,new Storage(ref,data.byteLength),tensor.name);
        },
        async execute(operator,inputs,info) {
            if (id === "webgpu" && operator !== "MatMul") {
                if (busy) throw new Error("Use separate native GPU backends for concurrent sessions");
                busy=true;const transient=[];
                try {
                    const refs=[];
                    for(let i=0;i<inputs.length;i++){
                        if(["Gather","Reshape","Squeeze","Unsqueeze"].includes(operator) && i === 1 && !inputs[i].storage){refs.push({cpu:inputs[i]});continue;}
                        const resident=await backend.upload(inputs[i]);
                        if(!inputs[i].storage)transient.push(resident.storage);
                        refs.push({ref:resident.storage.ref});
                    }
                    const result=await request("execute",{operator,inputs:refs,info});
                    stats.dispatches++;stats.lastGpuMilliseconds=result.gpuMilliseconds;
                    return result.outputs.map(o=>new DeviceTensor(o.shape,new Storage(o.ref,o.shape.reduce((a,b)=>a*b,1)*4)));
                } finally {try{await Promise.all(transient.map(s=>s.dispose()));}finally{busy=false;}}
            }
            if (operator!=='MatMul' || inputs.length!==2) throw new Error('Native GPU backend supports two-input MatMul only');
            if (busy) throw new Error('Use separate native GPU backends for concurrent sessions');
            const plan=planMatMul(inputs[0].shape,inputs[1].shape);
            busy=true;
            const transient=[];
            try {
                const a=await backend.upload(inputs[0]);
                if (!inputs[0].storage) transient.push(a.storage);
                const b=await backend.upload(inputs[1]);
                if (!inputs[1].storage) transient.push(b.storage);
                const result=await request('matmul',{a:a.storage.ref,b:b.storage.ref,m:plan.m,n:plan.n,k:plan.k,offsets:plan.offsets},[plan.offsets.buffer]);
                stats.dispatches++; stats.lastGpuMilliseconds=result.gpuMilliseconds;
                return [new DeviceTensor(plan.shape,new Storage(result.ref,plan.batches*plan.m*plan.n*4))];
            } finally {
                try { await Promise.all(transient.map(storage=>storage.dispose())); }
                finally { busy=false; }
            }
        },
        inspect() { return request('info'); },
        async dispose() {
            if (closed) return;
            if (busy || scheduled) throw new Error('Stop runtime execution before closing its native GPU backend');
            try { await request('close'); }
            finally {
                closed=true;
                for (const allocation of allocations) allocation.disposed=true;
                allocations.clear();
                await worker.terminate();
            }
        },
    };
    // Serialize resource access per operation, allowing independent session traversals.
    // Input handles and transient allocations remain local to each execute call.
    const execute=backend.execute.bind(backend);
    backend.execute=(...args)=>{
        if(closed)return Promise.reject(new Error('Native GPU backend is closed'));
        scheduled++;
        const result=executionQueue.then(()=>execute(...args));
        executionQueue=result.catch(()=>{});
        return result.finally(()=>{scheduled--;});
    };
    try { backend.info=await ready; return backend; }
    catch (error) { closed=true; await worker.terminate(); throw error; }
}
