"""Isolated CUDA kernel service. SpikyPanda, not this service, traverses the graph."""
import sys
import json
import traceback
from collections import Counter
from pathlib import Path
import numpy as np
import onnx
from onnx import numpy_helper, helper
import torch

torch.set_grad_enabled(False)
torch.backends.cuda.matmul.allow_tf32 = False
torch.backends.cudnn.allow_tf32 = False
torch.set_num_threads(1)
SUPPORTED = {"Add", "Cast", "Concat", "Constant", "ConstantOfShape", "CumSum", "Div", "Equal", "Erf", "Expand", "Gather", "LayerNormalization", "MatMul", "Mul", "Not", "Reshape", "Shape", "Slice", "Softmax", "Sub", "Transpose", "Unsqueeze", "Where"}
DTYPES = {1:torch.float32, 6:torch.int32, 7:torch.int64, 9:torch.bool}
values = {}
persistent = set()
cache = {}
nodes = {}
uses = Counter()
remaining = {}
events = []
calls = Counter()
uploads = 0
downloads = 0


def descriptor(name):
    t = values[name]
    result = {"ref":name, "shape":list(t.shape), "device":t.device.type, "dtype":str(t.dtype)}
    if t.device.type == "cpu":
        result["data"] = t.flatten().tolist()
    return result


def decode(value):
    if value is None:
        return None
    if "ref" in value:
        return values[value["ref"]]
    return torch.tensor(value["data"], dtype=torch.float32).reshape(value["shape"])


def device_pair(args):
    if any(t is not None and t.device.type == "cuda" for t in args):
        return [t.to("cuda") if t is not None else None for t in args]
    return args


def ints(t):
    if t.device.type != "cpu":
        raise ValueError("Shape controls must be CPU tensors; implicit GPU readback refused")
    return [int(v) for v in t.flatten().tolist()]


def execute(node, x):
    op = node.op_type
    a = {v.name:helper.get_attribute_value(v) for v in node.attribute}
    if op in {"Add", "Sub", "Mul", "Div", "Equal", "Where"}:
        x = device_pair(x)
    if op == "MatMul": return [torch.matmul(*device_pair(x))]
    if op == "Add": return [x[0]+x[1]]
    if op == "Sub": return [x[0]-x[1]]
    if op == "Mul": return [x[0]*x[1]]
    if op == "Div": return [x[0]/x[1]]
    if op == "Equal": return [x[0]==x[1]]
    if op == "Not": return [torch.logical_not(x[0])]
    if op == "Where": return [torch.where(x[0].bool(), x[1], x[2])]
    if op == "Erf": return [torch.erf(x[0])]
    if op == "Softmax": return [torch.softmax(x[0], dim=a.get("axis", -1))]
    if op == "Cast": return [x[0].to(DTYPES[a["to"]])]
    if op == "Shape": return [torch.tensor(list(x[0].shape)[a.get("start",0):a.get("end",x[0].ndim)], dtype=torch.int64)]
    if op == "Constant": return [torch.from_numpy(numpy_helper.to_array(a["value"]).copy())]
    if op == "ConstantOfShape":
        v = numpy_helper.to_array(a["value"]) if "value" in a else np.array([0],dtype=np.float32)
        return [torch.full(ints(x[0]), v.item(), dtype=torch.from_numpy(v.copy()).dtype)]
    if op == "Gather":
        data, index = x
        axis = a.get("axis",0) % data.ndim
        index = index.to(device=data.device,dtype=torch.int64)
        index = torch.where(index < 0,index+data.shape[axis],index)
        result = torch.index_select(data,axis,index.flatten())
        return [result.reshape(list(data.shape[:axis])+list(index.shape)+list(data.shape[axis+1:]))]
    if op == "Concat": return [torch.cat(x, dim=a["axis"])]
    if op == "Transpose": return [x[0].permute(a.get("perm",list(reversed(range(x[0].ndim)))))]
    if op == "Reshape":
        shape = ints(x[1])
        if not a.get("allowzero",0): shape = [x[0].shape[i] if d==0 else d for i,d in enumerate(shape)]
        return [x[0].reshape(shape)]
    if op == "Expand": return [x[0].expand(ints(x[1]))]
    if op == "Unsqueeze":
        axes = ints(x[1]) if len(x)>1 else a["axes"]
        rank = x[0].ndim+len(axes)
        result = x[0]
        for axis in sorted(v%rank for v in axes): result = result.unsqueeze(axis)
        return [result]
    if op == "Slice":
        starts, ends = ints(x[1]), ints(x[2])
        axes = ints(x[3]) if len(x)>3 and x[3] is not None else list(range(len(starts)))
        steps = ints(x[4]) if len(x)>4 and x[4] is not None else [1]*len(starts)
        indices = [slice(None)]*x[0].ndim
        for start,end,axis,step in zip(starts,ends,axes,steps): indices[axis] = slice(start,end,step)
        return [x[0][tuple(indices)]]
    if op == "CumSum":
        axis = ints(x[1])[0]
        value = x[0].flip([axis]) if a.get("reverse",0) else x[0]
        result = torch.cumsum(value,axis,dtype=value.dtype)
        if a.get("exclusive",0): result = result-value
        return [result.flip([axis]) if a.get("reverse",0) else result]
    if op == "LayerNormalization":
        axis = a.get("axis",-1)%x[0].ndim
        if a.get("stash_type",1)!=1: raise ValueError("FLOAT stash_type required")
        y = torch.nn.functional.layer_norm(x[0], x[0].shape[axis:], x[1] if len(x)>1 else None, x[2] if len(x)>2 else None, a.get("epsilon",1e-5))
        result = [y]
        if len(node.output)>1:
            axes = tuple(range(axis,x[0].ndim))
            mean = x[0].mean(axes,keepdim=True)
            inv = torch.rsqrt(((x[0]-mean)**2).mean(axes,keepdim=True)+a.get("epsilon",1e-5))
            result.extend([mean,inv])
        return result
    raise ValueError(f"Unsupported isolated GPU kernel: {op}")


def request(q):
    global values, remaining, events, uploads, downloads
    if q["command"] == "init":
        if not torch.cuda.is_available(): raise RuntimeError("CUDA is required; no CPU fallback")
        p = Path(q["model"]).resolve()
        model = onnx.load(p,load_external_data=False)
        for n in model.graph.node:
            if n.domain not in ("", "ai.onnx") or n.op_type not in SUPPORTED: raise ValueError(f"Unsupported kernel {n.domain}.{n.op_type}")
            nodes[n.output[0]] = n
            uses.update(v for v in n.input if v)
        uses.update(v.name for v in model.graph.output)
        for t in model.graph.initializer:
            meta = {v.key:v.value for v in t.external_data}
            if meta:
                resource = (p.parent/meta["location"]).resolve()
                if not resource.is_relative_to(p.parent): raise ValueError("External weight path escaped model directory")
                array = np.memmap(resource,dtype="<f4",mode="r",offset=int(meta["offset"]),shape=tuple(t.dims))
            else: array = numpy_helper.to_array(t)
            values[t.name] = torch.from_numpy(array.copy()).to("cuda")
            persistent.add(t.name)
            uploads += 1
        torch.cuda.synchronize()
        return {"initializers":{k:descriptor(k) for k in persistent}, "gpu":torch.cuda.get_device_name(0), "torch":torch.__version__, "tf32":False}
    if q["command"] == "begin":
        values = {k:v for k,v in values.items() if k in persistent}
        remaining = dict(uses)
        events = []
        calls.clear()
        torch.cuda.reset_peak_memory_stats()
        return {}
    if q["command"] == "execute":
        n = nodes[q["node"]]
        args = q["inputs"]
        constant = n.op_type == "Constant" or (bool(args) and all(v is not None and v.get("ref") in persistent for v in args))
        if constant and q["node"] in cache: return cache[q["node"]]
        tensors = [decode(v) for v in args]
        cuda = any(t is not None and t.device.type=="cuda" for t in tensors)
        if cuda:
            start,end = torch.cuda.Event(enable_timing=True),torch.cuda.Event(enable_timing=True)
            start.record()
        result = execute(n,tensors)
        if cuda:
            end.record()
            events.append((n.op_type,start,end))
        calls[n.op_type] += 1
        response = []
        for name,t in zip(n.output,result):
            values[name] = t
            if constant: persistent.add(name)
            response.append(descriptor(name))
        if constant: cache[q["node"]] = response
        for v in args:
            if v is not None and "ref" in v and v["ref"] not in persistent:
                name = v["ref"]
                remaining[name] = remaining.get(name,1)-1
                if remaining[name] <= 0: values.pop(name,None)
        return response
    if q["command"] == "download":
        torch.cuda.synchronize()
        t = values[q["ref"]]
        downloads += 1
        profile = Counter()
        for op,start,end in events: profile[op] += start.elapsed_time(end)
        return {"shape":list(t.shape), "data":t.cpu().flatten().tolist(), "cuda_event_span_ms":dict(profile), "calls":dict(calls), "peak_cuda_bytes":torch.cuda.max_memory_allocated(), "weight_uploads":uploads, "output_downloads":downloads}
    if q["command"] == "close": return {"closed":True}
    raise ValueError("Unknown kernel service command")


for line in sys.stdin:
    try:
        q = json.loads(line)
        response = {"id":q["id"], "result":request(q)}
    except Exception as error:
        traceback.print_exc(file=sys.stderr)
        response = {"id":q.get("id"), "error":str(error)}
    print(json.dumps(response,allow_nan=False),flush=True)
    if q.get("command")=="close": break
