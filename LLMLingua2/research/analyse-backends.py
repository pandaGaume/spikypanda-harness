"""Reproduce source and model checks for the native CPU / WebGPU study."""
import json,hashlib,urllib.request,concurrent.futures
from pathlib import Path
from datetime import datetime,timezone
import onnx
ROOT=Path(__file__).resolve().parents[1]
TAG='v1.24.4'
PATHS=['LICENSE','onnxruntime/core/mlas/inc/mlas.h','onnxruntime/core/mlas/lib/mlasi.h','onnxruntime/core/mlas/lib/threading.cpp','cmake/onnxruntime_mlas.cmake','cmake/onnxruntime_webassembly.cmake','onnxruntime/core/providers/webgpu/math/matmul.cc','onnxruntime/core/providers/webgpu/math/matmul.h']
def fetch(path):
    url=f'https://raw.githubusercontent.com/microsoft/onnxruntime/{TAG}/{path}'
    data=urllib.request.urlopen(url,timeout=30).read()
    return {'path':path,'url':url,'sha256':hashlib.sha256(data).hexdigest(),'bytes':len(data)}
def main():
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool: sources=list(pool.map(fetch,PATHS))
    m=onnx.load(ROOT/'exports/model.onnx',load_external_data=False)
    weights=[]
    for t in m.graph.initializer:
        entries={e.key:e.value for e in t.external_data}
        weights.append({'name':t.name,'shape':list(t.dims),'bytes':int(entries.get('length',0))})
    panda=(ROOT/'../../../spikypanda').resolve()
    local=['packages/dev/core/src/compute/compute.interfaces.ts','packages/dev/core/src/compute/compute.node.base.ts','packages/dev/onnx/src/onnx/registry.ts','packages/dev/onnx/src/onnx/graph-builder.ts','packages/dev/onnx/src/onnx/ops/matrix.ts']
    report={'created_utc':datetime.now(timezone.utc).isoformat(),'onnxruntime_tag':TAG,'upstream_sources':sources,
            'local_source_sha256':{str(panda/p):hashlib.sha256((panda/p).read_bytes()).hexdigest() for p in local},
            'model_weight_bytes':sum(w['bytes'] for w in weights),'initializers':len(weights),
            'weights_over_128_MiB':[w for w in weights if w['bytes']>128*2**20],
            'standalone_threading_observation':'BUILD_MLAS_NO_ONNXRUNTIME branch executes serial for loops in v1.24.4 threading.cpp',
            'implementation_status':'Study only; no native CPU or browser WebGPU backend compiled or benchmarked'}
    (ROOT/'results/backend-study.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
    print('Audited upstream files:',len(sources),'weight bytes:',report['model_weight_bytes'])
if __name__=='__main__': main()
