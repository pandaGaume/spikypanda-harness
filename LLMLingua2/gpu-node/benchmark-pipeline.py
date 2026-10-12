"""Time official text compression using a persistent native ONNX graph and WebGPU kernels."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from prepare import ROOT, RESULTS, make_compressor, frame_key, write_json, digest
import json
import subprocess
import time
import types
import statistics
import numpy as np
import torch

def main():
    preference = sys.argv[1] if len(sys.argv) > 1 else "high-performance"
    torch.set_num_threads(1)
    start = time.perf_counter()
    # The official model is loaded on CPU only to preserve its pipeline API.
    # Its forward is replaced by a live call to the native graph, never a replay.
    compressor = make_compressor(device="cpu")
    pipeline_setup = time.perf_counter()-start
    cases = json.loads((ROOT/'cases.json').read_text(encoding='utf-8'))
    reference = json.loads((RESULTS/'reference.json').read_text(encoding='utf-8'))
    frames = {f['key']:f for f in json.loads((RESULTS/'frames.json').read_text(encoding='utf-8'))}
    setup_start = time.perf_counter()
    process = subprocess.Popen(['node','--max-old-space-size=12288',str(ROOT/'gpu-node/run-model.mjs'),preference,'--serve'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                               text=True,encoding='utf-8',bufsize=1)
    forward_times = []
    actual_frames = []
    def response():
        line = process.stdout.readline()
        if not line: raise RuntimeError(f'Native graph service stopped: {process.poll()}')
        value = json.loads(line)
        if 'error' in value: raise RuntimeError(value['error'])
        return value
    def send(value):
        process.stdin.write(json.dumps(value)+'\n'); process.stdin.flush()
        return response()
    try:
        ready = response()
        assert ready['ready']
        graph_setup = time.perf_counter()-setup_start
        def forward(*args,**kwargs):
            start = time.perf_counter()
            ids = kwargs['input_ids'].detach().cpu().numpy().astype(np.int64)
            mask = kwargs['attention_mask'].detach().cpu().numpy().astype(np.int64)
            length = int(np.max(np.sum(mask,axis=1)))
            assert not np.any(mask[:,length:])
            trimmed = {'input_ids':ids[:,:length],'attention_mask':mask[:,:length]}
            result = send({'command':'infer','inputs':{k:{'shape':list(v.shape),'data':v.flatten().tolist()} for k,v in trimmed.items()}})
            actual = np.asarray(result['data'],dtype=np.float32).reshape(result['shape'])
            logits = np.zeros(list(ids.shape)+[2],dtype=np.float32)
            logits[:,:length,:] = actual
            output = types.SimpleNamespace(loss=None,logits=torch.from_numpy(logits))
            forward_times.append(time.perf_counter()-start)
            # Conformance work is excluded from the measured forward and total latency.
            actual_frames.append((frame_key(ids,mask),actual,mask[:,:length].astype(bool)))
            return output
        compressor.model.forward = forward
        measurements=[]
        print('Warm session ready:', ready['device'], flush=True)
        for index,case in enumerate(cases):
            samples=[]
            for iteration in range(4):
                forward_times.clear(); actual_frames.clear()
                kwargs={k:v for k,v in case.items() if k not in ('name','repeat_context')}
                if 'repeat_context' in case: kwargs['context']=[t*case['repeat_context'] for t in kwargs['context']]
                start=time.perf_counter()
                output=compressor.compress_prompt_llmlingua2(**kwargs,return_word_label=True)
                seconds=time.perf_counter()-start
                # All checks occur after the timer. No saved logits are served.
                assert output==reference[index]['result'],f"Reconstruction changed: {case['name']}"
                for key,actual,active in actual_frames:
                    expected=np.asarray(frames[key]['pytorch_logits'],dtype=np.float32).reshape(actual.shape)
                    np.testing.assert_allclose(actual[active],expected[active],atol=5e-4,rtol=5e-4)
                    assert np.array_equal(actual.argmax(-1)[active],expected.argmax(-1)[active])
                sample={'seconds':seconds,'forward_seconds':sum(forward_times),'outside_forward_seconds':seconds-sum(forward_times),
                        'forward_calls':len(forward_times),'exact_output':True}
                if iteration: samples.append(sample)
                print(case['name'], 'warmup' if iteration==0 else f'#{iteration}',f'{seconds:.3f} s',flush=True)
            measurements.append({'name':case['name'],'samples':samples,'median_seconds':statistics.median(s['seconds'] for s in samples),
                                 'max_seconds':max(s['seconds'] for s in samples),'all_samples_under_one_second':all(s['seconds']<1 for s in samples),
                                 'result':output})
        report={'status':'passed','measurement':'Text input through official LLMLingua 0.2.2 pipeline, live SpikyPanda native async graph WebGPU execution, and text reconstruction',
                'weights_resident':True,'logit_replay':False,'warmups_per_case':1,'repetitions':3,'torch_cpu_threads':1,
                'startup_excluded':{'official_pipeline_seconds':pipeline_setup,'native_graph_service_seconds':graph_setup},
                'runtime':ready,'cases':measurements,'all_measured_samples_under_one_second':all(m['all_samples_under_one_second'] for m in measurements),
                'source_sha256':{str(p.relative_to(ROOT)):digest(p) for p in [ROOT/'prepare.py',ROOT/'gpu-node/benchmark-pipeline.py',ROOT/'gpu-node/run-model.mjs',ROOT/'gpu-node/webgpu.backend.mjs',ROOT/'gpu-node/webgpu.worker.mjs',ROOT/'gpu-node/worker-backend.mjs']}}
        write_json(RESULTS/f"webgpu-{ready['vendor']}-pipeline-benchmark.json",report)
        print('ALL MEASURED SAMPLES SUBSECOND:', report['all_measured_samples_under_one_second'],flush=True)
    finally:
        if process.poll() is None:
            try: send({'command':'close'})
            finally:
                process.stdin.close()
                try: process.wait(timeout=20)
                except subprocess.TimeoutExpired: process.kill(); process.wait()
        process.stdout.close()

if __name__=='__main__': main()
