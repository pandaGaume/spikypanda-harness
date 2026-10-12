import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const gpu = require(workerData.addonPath);
const context = gpu.create();
parentPort.postMessage({ ready: gpu.info(context) });
parentPort.on('message', message => {
    try {
        let result;
        switch (message.command) {
            case 'info': result = gpu.info(context); break;
            case 'upload': result = gpu.upload(context,message.data); break;
            case 'matmul': result = gpu.matmul(context,message.a,message.b,message.m,message.n,message.k,message.offsets); break;
            case 'download': result = gpu.download(context,message.ref); break;
            case 'release': gpu.release(context,message.ref); break;
            case 'close': gpu.close(context); break;
            default: throw new Error('Unknown native GPU command');
        }
        parentPort.postMessage({ id: message.id, result }, result instanceof Float32Array ? [result.buffer] : []);
    } catch (error) { parentPort.postMessage({ id: message.id, error: error.message }); }
});
