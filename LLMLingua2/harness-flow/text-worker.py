"""Official tokenizer and reconstruction, with a live inference rendezvous."""
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from prepare import make_compressor
import json
import types
import numpy as np
import torch

def send(value):
    print(json.dumps(value,ensure_ascii=True),flush=True)

def read():
    line=sys.stdin.readline()
    if not line: raise EOFError('Text session closed')
    return json.loads(line)

torch.set_num_threads(1)
compressor=make_compressor(device='cpu')
compressor.max_batch_size=2
calls=0
def forward(*args,**kwargs):
    global calls
    calls+=1
    if calls>1: raise ValueError('This principle test admits one inference batch per prompt')
    ids=kwargs['input_ids'].cpu().numpy().astype(np.int64)
    mask=kwargs['attention_mask'].cpu().numpy().astype(np.int64)
    length=int(mask.sum(axis=1).max())
    send({'event':'tokens','inputs':{k:{'shape':list(v.shape),'data':v.flatten().tolist()} for k,v in {'input_ids':ids[:,:length],'attention_mask':mask[:,:length]}.items()}})
    result=read()
    if result.get('command')=='close':raise EOFError('Text session cancelled')
    if result.get('command')!='logits':raise ValueError('Expected live graph logits')
    actual=np.asarray(result['data'],dtype=np.float32).reshape(result['shape'])
    if list(actual.shape)!=[ids.shape[0],length,2]:raise ValueError('Invalid logit dimensions')
    logits=np.zeros(list(ids.shape)+[2],dtype=np.float32)
    logits[:,:length]=actual
    return types.SimpleNamespace(loss=None,logits=torch.from_numpy(logits))
compressor.model.forward=forward
send({'event':'ready','backend':'tokenization and reconstruction only; model.forward delegated to native graph'})
while True:
    try:
        command=read()
    except EOFError:
        break
    if command.get('command')=='close':break
    try:
        if command.get('command')!='compress':raise ValueError('Expected compress')
        calls=0
        kwargs=command['kwargs']
        if any(len(compressor.tokenizer.tokenize(t))>450 for t in kwargs['context']):
            raise ValueError('Principle test limited to short contexts; no multi-batch graph loop')
        result=compressor.compress_prompt_llmlingua2(**kwargs)
        send({'event':'compressed','result':result,'forward_calls':calls})
    except EOFError:
        break
    except Exception as error:
        send({'event':'error','message':str(error)})
