"""Measure real log contexts locally. Never replay calls to the external LLM."""
import argparse
import json
import re
import statistics
import subprocess
import sys
import time
import types
from pathlib import Path
import numpy as np
import torch
from prepare import ROOT, make_compressor, digest, write_json

DEST = ROOT / 'industrial-prompts'
LOG = Path('C:/Users/GuillaumePelletier/Documents/GitHub/Gaume/co2-scrubber-governed-agent/.logs/commissioning-example-20261010-220350-ck0b/log.md')

def extract():
    raw = LOG.read_text(encoding='utf-8')
    calls = []
    for match in re.finditer(r'^### Language model call (\d+): (.+?) \((\d+) ms, HTTP (\d+)\)\n(.*?)(?=^### Language model call |\Z)', raw, re.M | re.S):
        number, model, ms, status, body = match.groups()
        # Only request blocks preceding the answer belong to this call.
        request = body.split('**answer**:')[0]
        messages = {}
        prefix = re.search(r'\*\*messages 1 to (\d+)\*\*.*?start of call (\d+)', request)
        if prefix:
            parent = next(c for c in calls if c['call'] == int(prefix[2]))
            messages.update({k:v for k,v in parent['messages'].items() if int(k) <= int(prefix[1])})
        for m in re.finditer(r'\*\*message (\d+), [^*]+\*\*[^\n]*\n\s*`{3,}json\n(.*?)\n`{3,}', request, re.S):
            messages[m[1]] = json.loads(m[2])
        assert messages, number
        assert sorted(map(int,messages)) == list(range(1,len(messages)+1)), number
        metrics = re.search(r'prompt (\d+) tokens, (\d+) served from cache.*?completion (\d+) tokens(?:, of which (\d+) reasoning)?', request)
        assert metrics, number
        # The first user message is the stable task. The following messages
        # carry freshly rebuilt state and supplementary evidence.
        dynamic = '\n\n'.join(messages[k]['content'] for k in sorted(messages,key=int) if int(k)>1)
        assert dynamic, number
        calls.append({'call':int(number),'model':model,'llm_seconds':int(ms)/1000,'http_status':int(status),
                      'provider_prompt_tokens':int(metrics[1]),'provider_cached_tokens':int(metrics[2]),
                      'completion_tokens':int(metrics[3]),'reasoning_tokens':int(metrics[4] or 0),
                      'messages':messages,'dynamic':dynamic})
    assert len(calls)==45
    return calls

def state_parseable(text):
    try:
        start = text.index('\n{')+1
        json.JSONDecoder().raw_decode(text[start:])
        return True
    except (ValueError,json.JSONDecodeError):
        return False

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--backend',choices=['cuda','webgpu'],default='cuda')
    args=parser.parse_args()
    DEST.mkdir(exist_ok=True)
    calls=extract()
    torch.set_num_threads(1)
    start=time.perf_counter()
    c=make_compressor(device='cuda' if args.backend=='cuda' else 'cpu')
    c.max_batch_size=2
    setup=time.perf_counter()-start
    for call in calls:
        call['dynamic_proxy_tokens']=c.get_token_length(call['dynamic'],use_oai_tokenizer=True)
        call['dynamic_bytes']=len(call['dynamic'].encode('utf-8'))
    write_json(DEST/'corpus.json',{'log':str(LOG),'sha256':digest(LOG),'token_proxy':'LLMLingua OpenAI tokenizer, not Nemotron','calls':calls})
    ordered=sorted(calls,key=lambda v:v['dynamic_proxy_tokens'])
    selected=ordered if args.backend=='cuda' else [ordered[0],ordered[len(ordered)//2],ordered[-1]]
    process=None
    runtime={'backend':'official PyTorch CUDA','device':torch.cuda.get_device_name(0)} if args.backend=='cuda' else {}
    if args.backend=='webgpu':
        start=time.perf_counter()
        process=subprocess.Popen(['node','--max-old-space-size=12288',str(ROOT/'gpu-node/run-model.mjs'),'high-performance','--serve'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,encoding='utf-8',bufsize=1)
        def send(value=None):
            if value is not None:
                process.stdin.write(json.dumps(value)+'\n');process.stdin.flush()
            line=process.stdout.readline()
            if not line: raise RuntimeError('Graph service stopped')
            result=json.loads(line)
            if 'error' in result: raise RuntimeError(result['error'])
            return result
        runtime=send();setup+=time.perf_counter()-start
        def forward(*a,**kw):
            ids=kw['input_ids'].cpu().numpy().astype(np.int64)
            mask=kw['attention_mask'].cpu().numpy().astype(np.int64)
            length=int(mask.sum(1).max())
            result=send({'command':'infer','inputs':{k:{'shape':list(v.shape),'data':v.flatten().tolist()} for k,v in {'input_ids':ids[:,:length],'attention_mask':mask[:,:length]}.items()}})
            logits=np.zeros(list(ids.shape)+[2],dtype=np.float32)
            logits[:,:length]=np.asarray(result['data'],dtype=np.float32).reshape(result['shape'])
            return types.SimpleNamespace(loss=None,logits=torch.from_numpy(logits))
        c.model.forward=forward
    measurements=[]
    try:
        c.compress_prompt_llmlingua2(['Inspect the pump.'],rate=.5,force_reserve_digit=True)
        for call in selected:
            samples=[]
            for _ in range(1 if args.backend=='cuda' else 3):
                start=time.perf_counter()
                output=c.compress_prompt_llmlingua2([call['dynamic']],rate=.5,force_reserve_digit=True)
                if args.backend=='cuda': torch.cuda.synchronize()
                samples.append(time.perf_counter()-start)
            compressed=output['compressed_prompt']
            saved=output['origin_tokens']-output['compressed_tokens']
            row={'call':call['call'],'input_proxy_tokens':output['origin_tokens'],'output_proxy_tokens':output['compressed_tokens'],
                 'input_bytes':call['dynamic_bytes'],'output_bytes':len(compressed.encode('utf-8')),
                 'samples_seconds':samples,'median_seconds':statistics.median(samples),
                 'break_even_ms_per_saved_proxy_token':statistics.median(samples)*1000/saved if saved>0 else None,
                 'original_state_json_parseable':state_parseable(call['dynamic']),
                 'compressed_state_json_parseable':state_parseable(compressed),'compressed_prompt':compressed}
            if args.backend=='webgpu':
                reference=json.loads((DEST/'cuda.json').read_text(encoding='utf-8'))
                expected=next(r for r in reference['measurements'] if r['call']==call['call'])
                row['exact_cuda_text_match']=compressed==expected['compressed_prompt']
            measurements.append(row)
            write_json(DEST/f'{args.backend}.json',{'backend':runtime,'setup_seconds_excluded':setup,'rate':.5,'max_batch_size':2,'force_reserve_digit':True,'warmup':'one short prompt','measurement':'full tokenization, live inference and reconstruction','source_sha256':digest(Path(__file__)),'measurements':measurements})
            print(args.backend,call['call'],output['origin_tokens'],output['compressed_tokens'],f'{row["median_seconds"]:.3f}s',flush=True)
    finally:
        if process and process.poll() is None:
            try: send({'command':'close'})
            finally:
                process.stdin.close()
                try:process.wait(timeout=20)
                except subprocess.TimeoutExpired:process.kill();process.wait()

if __name__=='__main__':main()
