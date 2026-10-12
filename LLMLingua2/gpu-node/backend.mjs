import { fileURLToPath } from 'node:url';
import { createWorkerGpuBackend } from './worker-backend.mjs';

/** NVIDIA-specific native CUDA addon, loaded in a Node worker thread. */
export function createNodeCudaBackend(panda, addonPath = fileURLToPath(new URL('./build/matmul.node', import.meta.url))) {
    return createWorkerGpuBackend(panda, { id: 'node-cuda', workerURL: new URL('./worker.mjs', import.meta.url), workerData: { addonPath } });
}
