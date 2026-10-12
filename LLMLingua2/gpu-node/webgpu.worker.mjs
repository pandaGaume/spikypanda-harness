import { parentPort,workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { create } from 'webgpu';

const { WebGpuBackend } = await import(pathToFileURL(path.join(workerData.panda,'packages/dev/onnx/dist/index.js')));
let gpu = create([process.platform==='win32' ? 'backend=d3d12' : process.platform==='darwin' ? 'backend=metal' : 'backend=vulkan']);
const adapter = await gpu.requestAdapter({ powerPreference:workerData.powerPreference });
if (!adapter) throw new Error('No native WebGPU adapter');
const ai=adapter.info;
if (ai.isFallbackAdapter ?? adapter.isFallbackAdapter) throw new Error('Software WebGPU fallback is rejected by this hardware benchmark');
const profiling=workerData.profiling && adapter.features.has('timestamp-query');
const device=await adapter.requestDevice({requiredFeatures:profiling?['timestamp-query']:[],requiredLimits:workerData.requiredLimits ?? {}});
const info={
    vendor:ai.vendor,architecture:ai.architecture,device:ai.device,description:ai.description,
    isFallbackAdapter:ai.isFallbackAdapter ?? adapter.isFallbackAdapter,
    powerPreference:workerData.powerPreference,timestampQuery:profiling,
    maxBufferSize:device.limits.maxBufferSize,maxStorageBufferBindingSize:device.limits.maxStorageBufferBindingSize,
};
const timestampRecords=[];
const wrapped=profiling ? new Proxy(device,{
    get(target,key) {
        if (key!=='createCommandEncoder') {
            const value=Reflect.get(target,key,target);
            return typeof value==='function'?value.bind(target):value;
        }
        return ()=> {
            const encoder=device.createCommandEncoder();let query,resolve,read;
            return new Proxy(encoder,{
                get(target,key) {
                    if(key==='beginComputePass') return (descriptor={})=>{
                        query=device.createQuerySet({type:'timestamp',count:2});
                        resolve=device.createBuffer({size:16,usage:512|4});
                        read=device.createBuffer({size:16,usage:1|8});
                        return encoder.beginComputePass({...descriptor,timestampWrites:{querySet:query,beginningOfPassWriteIndex:0,endOfPassWriteIndex:1}});
                    };
                    if(key==='finish') return (...args)=>{
                        if(query) {
                            encoder.resolveQuerySet(query,0,2,resolve,0);
                            encoder.copyBufferToBuffer(resolve,0,read,0,16);
                            timestampRecords.push({query,resolve,read});
                        }
                        return encoder.finish(...args);
                    };
                    const value=Reflect.get(target,key,target);
                    return typeof value==='function'?value.bind(target):value;
                },
            });
        };
    },
}) : device;
async function timestamps() {
    if(!profiling) return null;
    let ms=0;
    for(const record of timestampRecords.splice(0)) {
        try {
            await record.read.mapAsync(1);
            const values=new BigUint64Array(record.read.getMappedRange());
            ms+=Number(values[1]-values[0])/1e6;
            record.read.unmap();
        } finally {record.query.destroy();record.resolve.destroy();record.read.destroy();}
    }
    return ms;
}
const backend=await WebGpuBackend.create(wrapped);
const values=new Map();let sequence=0,chain=Promise.resolve();
parentPort.postMessage({ready:info});
function store(tensor) {const ref=++sequence;values.set(ref,tensor);return ref;}
function get(ref) {const tensor=values.get(ref);if(!tensor)throw new Error('Unknown or released WebGPU allocation');return tensor;}
parentPort.on('message',message=>{
    chain=chain.then(async()=>{
        try {
            let result;
            switch(message.command) {
                case 'info':
                    result={...info,liveAllocations:values.size,liveBytes:[...values.values()].reduce((sum,t)=>sum+t.storage.byteLength,0)};
                    break;
                case 'upload': result=store(backend.upload({shape:message.shape,data:message.data}));break;
                case 'matmul': {
                    const output=(await backend.execute('MatMul',[get(message.a),get(message.b)]))[0];
                    // Completion is awaited in the worker, keeping the main Node thread free.
                    await device.queue.onSubmittedWorkDone();
                    result={ref:store(output),gpuMilliseconds:await timestamps()};break;
                }
                case 'execute': {
                    const inputs=message.inputs.map(input=>input.cpu ?? get(input.ref));
                    const outputs=await backend.execute(message.operator,inputs,message.info);
                    await device.queue.onSubmittedWorkDone();
                    result={outputs:outputs.map(tensor=>({ref:store(tensor),shape:tensor.shape})),gpuMilliseconds:await timestamps()};break;
                }
                case 'download': result=await get(message.ref).storage.read();break;
                case 'release': get(message.ref).storage.dispose();values.delete(message.ref);break;
                case 'close':
                    await backend.dispose();values.clear();
                    device.destroy();
                    await device.lost;
                    await new Promise(resolve=>setImmediate(resolve));
                    gpu=null;break;
                default:throw new Error('Unknown WebGPU command');
            }
            parentPort.postMessage({id:message.id,result},result instanceof Float32Array?[result.buffer]:[]);
        } catch(error) {parentPort.postMessage({id:message.id,error:error.message});}
    });
});
