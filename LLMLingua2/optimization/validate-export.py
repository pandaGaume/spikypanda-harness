"""Independently execute the saved optimized ONNX with ORT transformations disabled."""
from pathlib import Path
import json,time
import numpy as np
import onnxruntime as ort
ROOT=Path(__file__).resolve().parents[1]
frames=json.loads((ROOT/'results/frames.json').read_text(encoding='utf-8'))
opts=ort.SessionOptions();opts.intra_op_num_threads=8;opts.inter_op_num_threads=1
opts.graph_optimization_level=ort.GraphOptimizationLevel.ORT_DISABLE_ALL
session=ort.InferenceSession(str(ROOT/'exports/preoptimized/model.onnx'),opts,providers=['CPUExecutionProvider'])
metrics=[]
for f in frames:
    inputs={name:np.asarray(value['data'],dtype=np.int64).reshape(value['shape']) for name,value in f['inputs'].items()}
    t=time.perf_counter();actual=session.run(['logits'],inputs)[0];elapsed=time.perf_counter()-t
    expected=np.asarray(f['pytorch_logits'],dtype=np.float32).reshape(actual.shape)
    active=inputs['attention_mask'].astype(bool)
    np.testing.assert_allclose(actual[active],expected[active],atol=5e-4,rtol=5e-4)
    changes=int(np.count_nonzero(actual.argmax(-1)[active]!=expected.argmax(-1)[active]));assert changes==0
    metrics.append({'key':f['key'],'shape':f['shape'],'seconds':elapsed,'max_absolute_error':float(np.abs(actual[active]-expected[active]).max()),'class_mismatches':changes})
report={'status':'passed','provider':session.get_providers(),'graph_optimization':'ORT_DISABLE_ALL','threads':8,'frames':metrics}
(ROOT/'results/preoptimized-ort-check.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
print('Saved optimized ONNX: 9 ORT CPU batches passed with graph optimizations disabled')
