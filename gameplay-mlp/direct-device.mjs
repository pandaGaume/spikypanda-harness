import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

/** Test device owned by this worker; computation uses the borrowed-device backend. */
export async function createDirectBackend(panda,powerPreference){
 const require=createRequire(new URL('../LLMLingua2/gpu-node/webgpu.worker.mjs',import.meta.url));
 const {create}=await import(pathToFileURL(require.resolve('webgpu')));
 const {WebGpuBackend}=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/index.js')));
 let gpu=create([process.platform==='win32'?'backend=d3d12':process.platform==='darwin'?'backend=metal':'backend=vulkan']);
 const adapter=await gpu.requestAdapter({powerPreference});
 if(!adapter||adapter.info.isFallbackAdapter||adapter.isFallbackAdapter)throw new Error('Hardware WebGPU adapter required');
 const device=await adapter.requestDevice(),backend=await WebGpuBackend.create(device);
 backend.info={vendor:adapter.info.vendor,architecture:adapter.info.architecture,device:adapter.info.device,description:adapter.info.description,powerPreference};
 const execute=backend.execute.bind(backend),dispose=backend.dispose.bind(backend);
 let queue=Promise.resolve();
 backend.execute=(...args)=>{
  const result=queue.then(()=>execute(...args));
  queue=result.catch(()=>{});return result;
 };
 backend.synchronize=()=>device.queue.onSubmittedWorkDone();
 backend.dispose=async()=>{
  try{await queue;await dispose();}
  finally{device.destroy();await device.lost;await new Promise(resolve=>setImmediate(resolve));gpu=null;}
 };
 return backend;
}
