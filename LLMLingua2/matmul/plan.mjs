import path from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { TILE } from './kernels.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const panda=process.env.SPIKYPANDA_ROOT ?? path.resolve(root,'../../../spikypanda');
export const {createRegistry,OnnxOpNode}=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/index.js')));
const {broadcastShape,broadcastIndex}=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/onnx/ops/tensor-utils.js')));
const {shapeSize}=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/onnx/registry.js')));
export function makePlan(ashape,bshape) {
    if(!ashape.length||!bshape.length)throw new Error('MatMul requires rank >= 1');
    const av=ashape.length===1,bv=bshape.length===1;
    const as=av?[1,...ashape]:ashape,bs=bv?[...bshape,1]:bshape;
    const [m,k]=as.slice(-2),[bk,n]=bs.slice(-2);
    if(k!==bk)throw new Error('MatMul inner dimensions differ');
    const ab=as.slice(0,-2),bb=bs.slice(0,-2),batch=broadcastShape(ab,bb);
    const batches=shapeSize(batch),rowTiles=Math.ceil(m/TILE),panels=Math.ceil(n/TILE);
    return {m,k,n,batches,bBatches:shapeSize(bb),rowTiles,panels,jobs:batches*rowTiles*panels,
        batchA:Array.from({length:batches},(_,i)=>broadcastIndex(i,batch,ab)),batchB:Array.from({length:batches},(_,i)=>broadcastIndex(i,batch,bb)),
        shape:[...batch,...(av?[]:[m]),...(bv?[]:[n])]};
}
export function referenceKernel() {return createRegistry().create({name:'reference',opType:'MatMul',inputs:['a','b'],outputs:['c'],attributes:new Map()},new Map());}
