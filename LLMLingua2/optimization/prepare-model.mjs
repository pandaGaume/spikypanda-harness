import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const panda=process.env.SPIKYPANDA_ROOT??path.resolve(root,'../../../spikypanda');
const {OnnxParser,OnnxConstantTransposeOptimizer}=await import(pathToFileURL(path.join(panda,'packages/dev/onnx/dist/index.js')));
const output=path.join(root,'exports/preoptimized');fs.mkdirSync(output,{recursive:true});
const topologyPath=path.join(root,'exports/model.onnx'), originalBytes=fs.readFileSync(topologyPath);
const graph=OnnxParser.parse(originalBytes);if(!graph)throw new Error('Invalid reference ONNX');
const source=fs.openSync(path.join(root,'exports/weights.bin'),'r');
const readTensor=tensor=>{
    const external=tensor.externalData;
    if(external?.get('location')!=='weights.bin')throw new Error('Unexpected external location');
    const offset=Number(external.get('offset')),length=Number(external.get('length'));
    if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(length)||offset<0||length<0)throw new Error('Invalid external range');
    const bytes=Buffer.allocUnsafe(length);let read=0;
    while(read<length){const n=fs.readSync(source,bytes,read,length-read,offset+read);if(!n)throw new Error('Truncated weights');read+=n;}
    return bytes;
};
const folds=[],started=performance.now();
try{
    const optimized=new OnnxConstantTransposeOptimizer({resolveExternalData:readTensor,onFold:fold=>folds.push(fold)}).optimize(graph);
    const weights=fs.openSync(path.join(output,'weights.bin'),'w'),descriptors=[];let offset=0;
    try{
        for(const tensor of optimized.initializers){
            const bytes=tensor.rawData??(tensor.floatData?new Uint8Array(tensor.floatData.buffer,tensor.floatData.byteOffset,tensor.floatData.byteLength):readTensor(tensor));
            let written=0;while(written<bytes.length)written+=fs.writeSync(weights,bytes,written,bytes.length-written,offset+written);
            descriptors.push({name:tensor.name,dataType:tensor.dataType,dims:tensor.dims,offset,length:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});offset+=bytes.length;
        }
    }finally{fs.closeSync(weights);}
    const key=node=>JSON.stringify([node.name,node.domain??'',node.opType,node.inputs,node.outputs]);
    const retained=new Map();for(const node of optimized.nodes){const k=key(node);retained.set(k,(retained.get(k)??0)+1);}
    const removed=graph.nodes.flatMap((node,index)=>{const k=key(node),n=retained.get(k)??0;if(n){retained.set(k,n-1);return [];}return [index];});
    const plan={status:'prepared',optimizer:'OnnxConstantTransposeOptimizer implements IOptimizer<OnnxParseResult>',
        source_topology_sha256:createHash('sha256').update(originalBytes).digest('hex'),
        source_sha256:Object.fromEntries(['core/src/graph/graph.optimizer.ts','onnx/src/onnx/optimization/constant-transpose.optimizer.ts'].map(f=>[f,createHash('sha256').update(fs.readFileSync(path.join(panda,'packages/dev',f))).digest('hex')])),
        before:{nodes:graph.nodes.length,initializers:graph.initializers.length,transposes:graph.nodes.filter(n=>n.opType==='Transpose').length},
        after:{nodes:optimized.nodes.length,initializers:optimized.initializers.length,transposes:optimized.nodes.filter(n=>n.opType==='Transpose').length,weights_bytes:offset},
        optimization_seconds:(performance.now()-started)/1000,removed_node_indices:removed,folds,initializers:descriptors};
    fs.writeFileSync(path.join(root,'results/preoptimization-plan.json'),JSON.stringify(plan,null,2));
    console.log(JSON.stringify({before:plan.before,after:plan.after,folds:folds.length,seconds:plan.optimization_seconds}));
}finally{fs.closeSync(source);}
