import {create} from 'webgpu';
for(const powerPreference of ['high-performance','low-power']) {
    const gpu=create(['backend=d3d12']);
    const adapter=await gpu.requestAdapter({powerPreference});
    if(!adapter) {console.log(powerPreference,'unavailable');continue;}
    const info=adapter.info;
    console.log(powerPreference,{vendor:info.vendor,architecture:info.architecture,device:info.device,description:info.description,isFallbackAdapter:info.isFallbackAdapter ?? adapter.isFallbackAdapter,features:[...adapter.features],limits:{maxBufferSize:adapter.limits.maxBufferSize,maxStorageBufferBindingSize:adapter.limits.maxStorageBufferBindingSize}});
    const device=await adapter.requestDevice();
    device.destroy();
}
process.exit(0);
