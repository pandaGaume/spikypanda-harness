import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {startTestBroker} from '@cyanmycelium/mcp-broker/testing';
import {McpClient} from '@cyanmycelium/mcp-core/client';
import {StreamableHttpTransport} from '@cyanmycelium/mcp-core/node';
import {McpServerBuilder} from '@cyanmycelium/mcp-core/server';
import {McpAdapterBase,McpBehavior,McpToolResults} from '@cyanmycelium/mcp-core';
import assert from 'node:assert/strict';

export async function startFixtureBroker(){
 const require=createRequire(import.meta.resolve('@cyanmycelium/mcp-broker'));
 const {DirectTransport}=await import(pathToFileURL(require.resolve('@cyanmycelium/mcp-broker-provider')));
 const broker=await startTestBroker({callers:{harness:{}},providers:{'reasoner-fixture':{allowedResources:['/reasoner-fixture','/reasoner-fixture/**']}}});
 const received=[];
 class FixtureAdapter extends McpAdapterBase{
  constructor(){super('test://reasoner');}
  async executeToolAsync(_uri,tool,args){
   if(tool!=='reasoner_accept')return McpToolResults.error('Unknown fixture tool');
   received.push(structuredClone(args));return McpToolResults.json({accepted:true,...args});
  }
 }
 class FixtureBehavior extends McpBehavior{
  constructor(){super(new FixtureAdapter(),{namespace:'reasoner'});}
  _buildTools(){return [{name:'reasoner_accept',description:'Local fixture records the compressed prompt; no language model.',inputSchema:{type:'object',properties:{prompt:{type:'string'},correlation:{type:'string'}},required:['prompt','correlation'],additionalProperties:false}}];}
 }
 const transport=new DirectTransport(broker.providerUrl('reasoner-fixture'),{secret:broker.providerSecret('reasoner-fixture')});
 const server=new McpServerBuilder().withName('reasoner-fixture').withTransport(transport).register(new FixtureBehavior()).build();
 let discovery,reasoner;
 const close=async()=>{reasoner?.disconnect();discovery?.disconnect();try{await server.stop();}finally{await broker.stop();}};
 try{
  await server.start();
  const client=slot=>new McpClient({name:'harness-principle-test',version:'1'},new StreamableHttpTransport(broker.mcpUrl(slot),{headers:broker.bearer('harness')}));
  discovery=client('_broker');await discovery.connect();
  const providers=await discovery.callTool('providers_list',{});
  assert(!providers.isError);assert(JSON.stringify(providers).includes('reasoner-fixture'),'Provider absent from native discovery');
  reasoner=client('reasoner-fixture');await reasoner.connect();
  return {discovery,reasoner,providers,received,close};
 }catch(error){await close();throw error;}
}
