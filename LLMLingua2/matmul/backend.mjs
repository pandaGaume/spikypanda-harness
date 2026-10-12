import {OnnxOpNode,makePlan} from './plan.mjs';
import {packRight,computeTiles} from './kernels.mjs';
import {sharedCopy} from './pool.mjs';
export function registerBlockedMatMul(registry) {
    class BlockedMatMul extends OnnxOpNode {
        outputShapes=[];
        execute([a,b]) {
            const plan=makePlan(a.shape,b.shape),packed=packRight(b.data,plan.bBatches,plan.k,plan.n);
            const data=new Float32Array(plan.batches*plan.m*plan.n);
            computeTiles(a.data,packed,data,plan);return [{shape:plan.shape,data}];
        }
    }
    registry.register('MatMul',info=>new BlockedMatMul(info),100,'experimental-js-blocked');
}
export function registerWorkerMatMul(registry,pool) {
    class WorkerMatMul extends OnnxOpNode {
        outputShapes=[];
        execute(){throw new Error('Worker MatMul requires the native async runtime');}
        async executeAsync([a,b]) {
            const plan=makePlan(a.shape,b.shape),packed=sharedCopy(packRight(b.data,plan.bBatches,plan.k,plan.n));
            const input=sharedCopy(a.data),data=new Float32Array(new SharedArrayBuffer(plan.batches*plan.m*plan.n*4));
            await pool.run(input,packed,data,plan);return [{shape:plan.shape,data}];
        }
    }
    registry.register('MatMul',info=>new WorkerMatMul(info),100,'experimental-js-workers');
}
