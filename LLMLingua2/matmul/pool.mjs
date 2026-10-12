import { Worker } from 'node:worker_threads';
export function sharedCopy(array) { const result=new Float32Array(new SharedArrayBuffer(array.byteLength));result.set(array);return result; }
export class MatMulWorkerPool {
    constructor(count) {
        this.count=count;this.sequence=0;this.closed=false;
        this.workers=Array.from({length:count},()=>{
            const worker=new Worker(new URL('./worker.mjs',import.meta.url));
            const pending=new Map();
            worker.on('message',({id,error})=>{const p=pending.get(id);pending.delete(id);if(error)p?.reject(new Error(error));else p?.resolve();});
            worker.on('error',error=>{for(const p of pending.values())p.reject(error);pending.clear();});
            worker.on('exit',code=>{for(const p of pending.values())p.reject(new Error(`MatMul worker exited: ${code}`));pending.clear();});
            return {worker,pending};
        });
    }
    async run(a,b,c,plan) {
        if(this.closed)throw new Error('MatMul worker pool is closed');
        if(![a,b,c].every(t=>t.buffer instanceof SharedArrayBuffer))throw new Error('Worker operands must use shared memory');
        const width=Math.ceil(plan.jobs/this.count);
        await Promise.all(this.workers.map(({worker,pending},i)=>{
            const first=i*width,end=Math.min(plan.jobs,first+width);
            if(first>=end)return Promise.resolve();
            const id=++this.sequence;
            return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject});worker.postMessage({id,a:a.buffer,b:b.buffer,c:c.buffer,plan,first,end});});
        }));
    }
    async close() {this.closed=true;await Promise.all(this.workers.map(({worker})=>worker.terminate()));}
}
