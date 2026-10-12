import {createNodeWebGpuBackend} from './webgpu.backend.mjs';
const panda=process.env.SPIKYPANDA_ROOT || 'C:/Users/GuillaumePelletier/Documents/GitHub/spikypanda';
for(const powerPreference of ['high-performance','low-power']) {
    const backend=await createNodeWebGpuBackend(panda,{powerPreference,profiling:true});
    try {
        console.log(backend.info);
        const result=(await backend.execute('MatMul',[
            {shape:[2,3],data:new Float32Array([1,2,3,4,5,6])},
            {shape:[3,2],data:new Float32Array([1,2,3,4,5,6])},
        ]))[0];
        console.log(await result.storage.read(),backend.stats);
    } finally {await backend.dispose();}
}
