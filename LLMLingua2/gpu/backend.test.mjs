import test from 'node:test';
import assert from 'node:assert/strict';
import { GpuTensor, CudaKernelSession } from './backend.mjs';

test('Device tensors reject implicit CPU access', () => {
    const tensor = new GpuTensor({ ref:'x',shape:[2,3],device:'cuda' },{});
    assert.throws(()=>tensor.data,/explicitly download/);
    assert.deepEqual(tensor.shape,[2,3]);
});
test('Explicit CPU control tensors retain their values', () => {
    const tensor = new GpuTensor({ ref:'shape',shape:[2],device:'cpu',data:[2,3] },{});
    assert.deepEqual(Array.from(tensor.data),[2,3]);
});
test('Cross-session device handles are rejected before transport', () => {
    const tensor = new GpuTensor({ ref:'x',shape:[2],device:'cuda' },{});
    assert.throws(()=>CudaKernelSession.prototype.wire.call({},tensor),/different CUDA session/);
});
