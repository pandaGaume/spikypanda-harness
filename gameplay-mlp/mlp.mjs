/** Deterministic untrained fixture weights. Supply actual weights for gameplay. */
export function materializeModel(spec, weights = new Map()) {
 if(weights.size){
  const declared=new Set(spec.initializers.map(initializer=>initializer.name));
  for(const name of weights.keys())if(!declared.has(name))throw new Error(`Unknown weights ${name}`);
  for(const name of declared)if(!weights.has(name))throw new Error(`Missing weights ${name}`);
 }
 let seed=spec.weightSeed>>>0;
 const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
 return {...spec,initializers:spec.initializers.map(initializer=>{
  const count=initializer.dims.reduce((a,b)=>a*b,1);
  const scale=initializer.dims.length===2?Math.sqrt(2/initializer.dims[1]):0.05;
  const data=Float32Array.from(weights.get(initializer.name)??Float32Array.from({length:count},()=>Math.fround((random()*2-1)*scale)));
  if(data.length!==count||Array.from(data).some(value=>!Number.isFinite(value)))throw new Error(`Invalid weights ${initializer.name}`);
  return {...initializer,floatData:data,externalData:new Map()};
 }),nodes:spec.nodes.map(node=>({...node,attributes:new Map(Object.entries(node.attributes??{})),listAttributes:new Map()}))};
}

/** Native graph kernels with immutable resident weights and session-owned execution state. */
export async function createMlp({core,onnx,backend,model}) {
 const registry=onnx.createRegistry();onnx.registerDeviceOperators(registry,backend.id,['Gemm','Relu']);
 const built=new onnx.OnnxGraphBuilder(registry).build(model),graph=built.graph;
 const initializers=graph.nodes.filter(node=>node.nodeType==='onnx_initializer');
 const weights=new Map(),sessions=new Map();let closed=false;
 try{
  for(const node of initializers){
   weights.set(node,await backend.upload(node.execute()[0]));
   node.executeAsync=async(_inputs,context)=>[context.nodeState.residentInitializer];
  }
 }catch(error){for(const tensor of weights.values())await tensor.storage.dispose();throw error;}
 const protectedStorage=new Set([...weights.values()].map(tensor=>tensor.storage));
 const input=built.inputNodes.get('observations');
 const stateOf=session=>session.nodeStateOf(input);
 const allocations=session=>new Set(graph.nodes.flatMap(node=>(session.nodeStateOf(node).lastOutputs??[]).map(tensor=>tensor.storage)).filter(Boolean));
 return {graph,weightBytes:[...weights.values()].reduce((sum,tensor)=>sum+tensor.storage.byteLength,0),
  createSession(){
   if(closed)throw new Error('MLP is closed');
   const session=new core.Session(graph);
   for(const node of graph.nodes)session.nodeStateOf(node).sessionOwnedIO=true;
   for(const [node,tensor] of weights)session.nodeStateOf(node).residentInitializer=tensor;
   stateOf(session).mlpLease=false;
   sessions.set(session,onnx.attachComputeBackend(session,backend));
   return session;
  },
  async infer(session,observations){
   if(closed||!sessions.has(session))throw new Error('MLP session is unavailable');
   if(stateOf(session).mlpLease)throw new Error('Release the previous inference before reusing this session');
   if(observations.shape.length!==2||observations.shape[1]!==32||!Number.isSafeInteger(observations.shape[0])||observations.shape[0]<1)throw new Error('Expected observations [batch,32], batch >= 1');
   if(!observations.storage&&(observations.data.length!==observations.shape[0]*32||Array.from(observations.data).some(value=>!Number.isFinite(value))))throw new Error('Invalid observation data');
   stateOf(session).mlpLease=true;
   let feed;
   const release=async()=>{
    for(const storage of allocations(session))if(!protectedStorage.has(storage)&&storage!==observations.storage)await storage.dispose();
    if(feed&&!observations.storage)await feed.storage.dispose();
    stateOf(session).mlpLease=false;
   };
   try{
    feed=await backend.upload(observations);
    const output=(await graph.inferAsync(new Map([['observations',feed]]),session)).get('intentions');
    if(!output?.storage)throw new Error('MLP output is not GPU resident');
    let released=false;
    return {intentions:output,read:()=>{if(released)throw new Error('Inference result was released');return core.readTensor(output);},
     async release(){if(released)return;await release();released=true;}};
   }catch(error){await release();throw error;}
  },
  async close(){
   if(closed)return;
   if([...sessions.keys()].some(session=>stateOf(session).mlpLease))throw new Error('Release active MLP results before closing');
   closed=true;
   for(const detach of sessions.values())detach();sessions.clear();
   for(const tensor of weights.values())await tensor.storage.dispose();
   // The supplied backend/device remains owned by the caller, including a renderer.
  }
 };
}
