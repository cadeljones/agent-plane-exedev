import {exedev} from '@exedev/sdk';
import fs from 'node:fs';
import {randomBytes,randomUUID} from 'node:crypto';
import {hostGuest} from '../guest-host.mjs';
import {setTimeout as delay} from 'node:timers/promises';
const api=exedev({token:fs.readFileSync(process.env.AP_TEST_TOKEN,'utf8').trim()});
const meta=JSON.parse(fs.readFileSync(process.env.AP_HOST_TEMPLATE));
const source=(await api.ls()).find(v=>v.name===meta.name&&v.info.createdAt===meta.created&&v.info.comment===meta.marker&&v.tags.includes("ap-harness-template"));
const images=meta.images;
if(process.env.AP_EXE_LIVE!=='1'||!source)throw Error('Requires live opt-in and template');
for(const pair of process.argv.slice(2)){
 const [h,mode]=pair.split(':');
 if(!images[h])throw Error("No template image for "+h);
 const vm=await source.cp({name:'ap-probe-'+randomBytes(6).toString('hex'),cpu:1,memory:'2048M',standalone:true,egress:'integrations',waitUntil:'ssh'});
 try{
 const spec={image:images[h],harness:h,interface:mode,expires:Math.floor(Date.now()/1000)+90,sockets:['control','model'],
 files:{'session.json':JSON.stringify({session_id:randomUUID(),model_url:'http://127.0.0.1:18267'+(h==='claude'?'':'/v1'),model_id:'gpt-4o',sandbox:false})}};
 let text='',error='',exit;
 try {
 const guest=await hostGuest(vm,spec,{output(b){text+=b.toString()},exit(code){exit=code},diagnostic(b){error+=b},connection(k,s){s.end()}},AbortSignal.timeout(70000));
 if(pair==='pi:rpc') await guest.input('{"type":"get_state","id":"1"}\n');
 await delay(4500);
 if(exit!==undefined || (pair==='pi:rpc' && !text.includes('get_state'))) throw Error('not ready'); console.log(pair,'ready');
 await guest.stop();await guest.run;
 }catch(e){console.error(pair,'failed',text.slice(-150),error.slice(-170)); process.exitCode=1}

 }finally{await vm.rm()}
}
