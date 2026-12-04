// Run explicitly against the intended backend; no credentials or guest tokens are saved.
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
const url=process.env.SUPABASE_URL, key=process.env.SUPABASE_PUBLISHABLE_KEY;
if(!url||!key)throw Error('Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY for the intended project.');
const networkFetch=(input,init={})=>fetch(input,{...init,signal:AbortSignal.any([...(init.signal?[init.signal]:[]),AbortSignal.timeout(20000)])});
const clients=Array.from({length:3},()=>createClient(url,key,{global:{fetch:networkFetch},auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}}));
const names=['Smoke host','Smoke guest','Smoke outsider'];
const realtime=process.env.SMOKE_REALTIME!=='0';
const ids=[];let code='',room='',count=0,received;
function ok(result){if(result.error)throw result.error;return result.data;}
async function rpc(i,name,args){return ok(await clients[i].rpc(name,args));}
function check(name){count++;console.log(`PASS ${name}`);}
let chatChannel,keepAlive;
try{
  const settings=await fetch(`${url}/auth/v1/settings`,{headers:{apikey:key},signal:AbortSignal.timeout(15000)});
  assert.equal(settings.ok,true,'Auth settings endpoint unavailable');
  const config=await settings.json();assert.equal(config.disable_signup,false,'Guest signups disabled');
  check('Auth reachable');
  for(const db of clients){const data=ok(await db.auth.signInAnonymously());ids.push(data.user.id);}
  check('Three independent anonymous sessions');
  const created=await rpc(0,'baithak_command',{p_action:'create',p_name:names[0],p_title:'Baithak automated smoke test'});
  code=created.room.invite_code;room=created.room.id;
  const joined=await rpc(1,'baithak_command',{p_action:'join',p_code:code,p_name:names[1]});assert.equal(joined.members.length,2);
  check('Create and join');
  keepAlive=setInterval(()=>{for(let i=0;i<2;i++)void Promise.resolve(clients[i].rpc('baithak_command',{p_action:'heartbeat',p_code:code})).catch(()=>{});},15000);
  assert.equal(ok(await clients[2].from('baithak_rooms').select('id').eq('id',room)).length,0);
  assert.ok((await clients[2].rpc('baithak_watch',{p_code:code})).error);
  check('Outsider cannot read room or playback');
  assert.ok((await clients[1].rpc('baithak_watch',{p_code:code,p_action:'load',p_payload:{video_id:'M7lc1UVf-VE',title:'Unauthorized'}})).error);
  check('Guest cannot publish host commands');
  let event;
  if(realtime){
    let eventResolve;
    event=new Promise(resolve=>{eventResolve=resolve;});
    chatChannel=clients[1].channel(`smoke-chat-${crypto.randomUUID()}`).on('postgres_changes',{event:'INSERT',schema:'public',table:'baithak_chat',filter:`room_id=eq.${room}`},payload=>eventResolve(payload));
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Realtime subscribe timed out')),15000);
      chatChannel.subscribe(status=>{if(status==='SUBSCRIBED'){clearTimeout(timer);resolve();}else if(status==='CHANNEL_ERROR'||status==='TIMED_OUT'){clearTimeout(timer);reject(Error(`Realtime ${status}`));}});
    });
  }else console.log('SKIP Node WebSocket verification (explicit SMOKE_REALTIME=0; verify browser separately)');
  ok(await clients[0].from('baithak_chat').insert({room_id:room,sender_id:ids[0],body:'Smoke message',created_at:'2099-01-01'}));
  if(realtime){
    let deadline;
    try{received=await Promise.race([event,new Promise((_,reject)=>{deadline=setTimeout(()=>reject(Error('Realtime chat delivery timed out')),15000);})]);}finally{clearTimeout(deadline);}
  }else{
    const rows=ok(await clients[1].from('baithak_chat').select('body,created_at').eq('room_id',room));
    received={new:rows.at(-1)};
  }
  assert.equal(received.new.body,'Smoke message');assert.ok(new Date(received.new.created_at).getUTCFullYear()<2099);
  check(`${realtime?'Realtime':'API'} chat delivery and server timestamp`);
  assert.ok((await clients[1].from('baithak_chat').insert({room_id:room,sender_id:ids[0],body:'Spoof'})).error);
  check('Spoofed sender rejected');
  let state=await rpc(0,'baithak_watch',{p_code:code});
  state=await rpc(0,'baithak_watch',{p_code:code,p_action:'load',p_payload:{video_id:'M7lc1UVf-VE',title:'Smoke video'},p_revision:state.playback.revision,p_epoch:state.playback.host_epoch});
  const guestState=await rpc(1,'baithak_watch',{p_code:code});assert.equal(guestState.playback.video_id,'M7lc1UVf-VE');
  check('Guest receives authoritative playback snapshot');
  state=await rpc(1,'baithak_watch',{p_code:code,p_action:'enqueue',p_payload:{video_id:'aqz-KE-bpKQ',title:'Smoke queue'}});assert.equal(state.queue.length,1);
  state=await rpc(0,'baithak_watch',{p_code:code,p_action:'next',p_payload:{from_video_epoch:state.playback.video_epoch},p_revision:state.playback.revision,p_epoch:state.playback.host_epoch});assert.equal(state.queue.length,0);assert.equal(state.playback.video_id,'aqz-KE-bpKQ');
  check('Queue addition and atomic advancement');
  const oldEpoch=state.playback.host_epoch;
  state=await rpc(0,'baithak_watch',{p_code:code,p_action:'transfer',p_payload:{host_id:ids[1]},p_revision:state.playback.revision,p_epoch:oldEpoch});
  assert.equal(state.playback.host_id,ids[1]);assert.ok((await clients[0].rpc('baithak_watch',{p_code:code,p_action:'pause',p_revision:state.playback.revision,p_epoch:oldEpoch})).error);
  check('Host transfer revokes old authority');
  ok(await clients[0].from('baithak_signals').insert({room_id:room,sender_id:ids[0],receiver_id:ids[1],payload:{scope:'voice',session:crypto.randomUUID(),started:Date.now(),hello:true,mic:false}}));
  const signals=ok(await clients[1].from('baithak_signals').select('id').eq('room_id',room));assert.equal(signals.length,1);
  assert.equal(ok(await clients[0].from('baithak_signals').select('id').eq('room_id',room)).length,0);
  check('Voice signaling is recipient-only');
  assert.ok((await clients[0].from('baithak_signals').insert({room_id:room,sender_id:ids[0],receiver_id:ids[1],payload:{scope:'activity',kind:'typing',active:true,draft:'not allowed'}})).error);
  check('Unexpected signal content rejected');
  const burst=await clients[0].from('baithak_chat').insert(Array.from({length:9},(_,i)=>({room_id:room,sender_id:ids[0],body:`Rate smoke ${i}`})));
  assert.match(burst.error?.message||'',/Too many actions/,'Bulk chat insert bypassed its budget');
  check('Direct API chat burst limited');
  await rpc(0,'baithak_command',{p_action:'end',p_code:code});
  assert.ok((await clients[1].rpc('baithak_watch',{p_code:code})).error);
  assert.ok((await clients[1].from('baithak_chat').insert({room_id:room,sender_id:ids[1],body:'After closure'})).error);
  check('Closed room rejects playback and writes');
  console.log(JSON.stringify({passed:count,roomEnded:true,realtimeTested:realtime,audioTested:false}));
}finally{
  clearInterval(keepAlive);
  if(code){
    try{
      const ended=await clients[0].rpc('baithak_command',{p_action:'end',p_code:code});
      if(/session expired/i.test(ended.error?.message||'')){
        const renewed=await clients[0].rpc('baithak_command',{p_action:'join',p_code:code,p_name:names[0]});
        if(!renewed.error)await clients[0].rpc('baithak_command',{p_action:'end',p_code:code});
      }
    }catch{/* Best-effort cleanup; failures remain visible in the smoke result. */}
  }
  for(const db of clients){await db.removeAllChannels();await db.auth.signOut({scope:'local'}).catch(()=>{});}
}
