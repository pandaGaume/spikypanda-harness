"""Preserve the original ModelProto metadata while applying the native optimizer plan."""
from pathlib import Path
import json,hashlib
import onnx
ROOT=Path(__file__).resolve().parents[1]
def digest(p):
    h=hashlib.sha256()
    with p.open('rb') as f:
        for block in iter(lambda:f.read(8*1024*1024),b''):h.update(block)
    return h.hexdigest()
def main():
    p=json.loads((ROOT/'results/preoptimization-plan.json').read_text(encoding='utf-8'))
    source=ROOT/'exports/model.onnx';out=ROOT/'exports/preoptimized/model.onnx'
    assert digest(source)==p['source_topology_sha256']
    model=onnx.load(str(source),load_external_data=False)
    kept=[n for i,n in enumerate(model.graph.node) if i not in set(p['removed_node_indices'])]
    assert len(kept)==p['after']['nodes']
    del model.graph.node[:];model.graph.node.extend(kept)
    original={t.name:t for t in model.graph.initializer}
    del model.graph.initializer[:]
    for descriptor in p['initializers']:
        tensor=onnx.TensorProto()
        if descriptor['name'] in original:tensor.CopyFrom(original[descriptor['name']])
        tensor.name=descriptor['name'];tensor.data_type=descriptor['dataType']
        del tensor.dims[:];tensor.dims.extend(descriptor['dims'])
        for field in ['raw_data','float_data','int32_data','int64_data','double_data','uint64_data','string_data','external_data']:tensor.ClearField(field)
        tensor.data_location=onnx.TensorProto.EXTERNAL
        for key,value in [('location','weights.bin'),('offset',descriptor['offset']),('length',descriptor['length'])]:
            entry=tensor.external_data.add();entry.key=key;entry.value=str(value)
        model.graph.initializer.append(tensor)
    model.graph.name+='__constant_transposes_folded'
    model.metadata_props.add(key='spikypanda.optimizer',value=p['optimizer'])
    out.write_bytes(model.SerializeToString())
    onnx.checker.check_model(str(out))
    # Independently compare every prepared tensor's bits to the source/permutation.
    import numpy as np
    before=onnx.load(str(source),load_external_data=False)
    source_tensors={t.name:t for t in before.graph.initializer};expected={}
    def original_array(name):
        t=source_tensors[name];e={x.key:x.value for x in t.external_data}
        dtype=onnx.helper.tensor_dtype_to_np_dtype(t.data_type)
        if e:return np.memmap(ROOT/'exports'/e['location'],mode='r',dtype=dtype,offset=int(e.get('offset',0)),shape=tuple(t.dims))
        return onnx.numpy_helper.to_array(t)
    for fold in p['folds']:
        source_array=expected[fold['input']] if fold['input'] in expected else original_array(fold['input'])
        expected[fold['output']]=np.ascontiguousarray(source_array.transpose(fold['permutation']))
    for d in p['initializers']:
        dtype=onnx.helper.tensor_dtype_to_np_dtype(d['dataType'])
        actual=np.memmap(out.parent/'weights.bin',mode='r',dtype=dtype,offset=d['offset'],shape=tuple(d['dims']))
        target=expected[d['name']] if d['name'] in expected else original_array(d['name'])
        assert actual.shape==target.shape
        assert np.array_equal(actual.view(np.uint8).reshape(-1),np.ascontiguousarray(target).view(np.uint8).reshape(-1)),d['name']
    p.update(status='passed',independent_tensor_bit_checks=len(p['initializers']),onnx_checker='passed',
        optimized_topology_sha256=digest(out),optimized_weights_sha256=digest(out.parent/'weights.bin'))
    (ROOT/'results/preoptimized-model.json').write_text(json.dumps(p,indent=2),encoding='utf-8')
    print(f"Prepared ONNX checked: {len(p['folds'])} Transpose folded; {len(p['initializers'])} tensors bit-verified")
if __name__=='__main__':main()
