import {Worker} from 'node:worker_threads';
const worker=new Worker(new URL('run.mjs',import.meta.url),{workerData:{direct:true,batch20:process.argv.includes('--batch20'),preference:process.argv[2]??'high-performance'}});
try{
 await new Promise((resolve,reject)=>{
  worker.once('error',reject);
  worker.once('message',message=>message.done?resolve():reject(new Error('Unexpected benchmark response')));
  worker.once('exit',code=>reject(new Error(`Benchmark worker exited before completion (${code})`)));
 });
}finally{await worker.terminate();}
