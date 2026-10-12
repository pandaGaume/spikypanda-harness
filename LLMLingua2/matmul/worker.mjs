import { parentPort } from 'node:worker_threads';
import { computeTiles } from './kernels.mjs';
parentPort.on('message', ({id,a,b,c,plan,first,end}) => {
    try { computeTiles(new Float32Array(a),new Float32Array(b),new Float32Array(c),plan,first,end); parentPort.postMessage({id}); }
    catch(error) { parentPort.postMessage({id,error:error.message}); }
});
