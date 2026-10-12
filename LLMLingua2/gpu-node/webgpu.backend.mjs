import { createWorkerGpuBackend } from './worker-backend.mjs';

/** Portable native Node WebGPU path through Dawn; no CUDA dependency. */
export function createNodeWebGpuBackend(panda, { powerPreference = 'high-performance', profiling = false, requiredLimits = {} } = {}) {
    return createWorkerGpuBackend(panda, {
        id: 'webgpu',
        workerURL: new URL('./webgpu.worker.mjs',import.meta.url),
        workerData: { panda, powerPreference, profiling, requiredLimits },
    });
}
