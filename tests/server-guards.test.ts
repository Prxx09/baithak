import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { beforeAll, afterAll, beforeEach, expect, it } from 'vitest';
const db=new PGlite();
const ids=Array.from({length:3},(_,i)=>`00000000-0000-4000-8000-00000000002${i}`);
let room:string,code:string;
async function user(i:number){await db.exec(`reset role;set "request.jwt.claim.sub"='${ids[i]}';set role authenticated;`);}
async function admin(){await db.exec('reset role');}
async function chat(body='Hi',sender=ids[0]){return db.query('insert into public.baithak_chat(room_id,sender_id,body,created_at) values($1,$2,$3,$4) returning created_at',[room,sender,body,'2099-01-01']);}
async function signal(payload:unknown,receiver=ids[1]){return db.query('insert into public.baithak_signals(room_id,sender_id,receiver_id,payload,created_at) values($1,$2,$3,$4,$5)',[room,ids[0],receiver,payload,'2099-01-01']);}
beforeAll(async()=>{
  await db.exec(`create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid; $$;grant usage on schema auth to authenticated;grant execute on function auth.uid() to authenticated;create publication supabase_realtime;`);
  for(const id of ids)await db.query('insert into auth.users values($1)',[id]);
  for(const file of ['supabase/setup.sql','supabase/migrations/20261204051925_server_guards.sql'])await db.exec(readFileSync(file,'utf8'));
  await user(0);const created=await db.query<any>("select public.baithak_command('create','','Host','Guard test') as data");
  room=created.rows[0].data.room.id;code=created.rows[0].data.room.invite_code;
  await user(1);await db.query("select public.baithak_command('join',$1,'Friend')",[code]);
},30000);
beforeEach(async()=>{
  await admin();await db.exec('delete from baithak_private.rate_limits;delete from public.baithak_chat;delete from public.baithak_signals;delete from public.baithak_queue;');
  await db.query('update public.baithak_members set last_seen=now() where room_id=$1',[room]);await user(0);
});
afterAll(()=>db.close());
it('limits direct chat inserts and does not permit budget resets',async()=>{
  for(let i=0;i<8;i++)await chat();
  await expect(chat()).rejects.toThrow('Too many actions');
  await expect(db.query("select baithak_private.consume_budget('chat_burst',999999,1)")).rejects.toThrow('permission denied');
  await expect(db.query('delete from baithak_private.rate_limits')).rejects.toThrow('permission denied');
});
it('resets an elapsed window, isolates identities, and preserves sender checks',async()=>{
  for(let i=0;i<8;i++)await chat();await expect(chat()).rejects.toThrow('Too many actions');
  await user(1);await chat('Hello',ids[1]);await expect(chat('Spoof',ids[0])).rejects.toThrow('denied');
  await admin();await db.exec("update baithak_private.rate_limits set window_started=now()-interval '6 seconds' where bucket='chat_burst'");
  await user(0);await chat();
});
it('enforces a sustained limit across multiple burst windows',async()=>{
  for(let i=0;i<60;i++){
    if(i%8===0){await admin();await db.exec("update baithak_private.rate_limits set window_started=now()-interval '6 seconds' where bucket='chat_burst'");await user(0);}
    await chat();
  }
  await admin();await db.exec("update baithak_private.rate_limits set window_started=now()-interval '6 seconds' where bucket='chat_burst'");await user(0);
  await expect(chat()).rejects.toThrow('Too many actions');
});
it('overwrites client timestamps on chat and valid voice/activity signals',async()=>{
  const c=await chat();expect(new Date(String(c.rows[0].created_at)).getUTCFullYear()).toBeLessThan(2099);
  for(const payload of [{scope:'activity',kind:'typing',active:true},{scope:'activity',kind:'reaction',emoji:'🔥'},
    {scope:'voice',session:'voice-session',started:100,hello:true,mic:false},
    {scope:'voice',session:'voice-session',started:100,description:{type:'offer',sdp:'v=0'}},
    {scope:'voice',session:'voice-session',started:100,candidate:{candidate:'candidate:example'}}]){
    await signal(payload);
    await user(1);const result=await db.query('select created_at from public.baithak_signals order by id desc limit 1');
    expect(new Date(String(result.rows[0].created_at)).getUTCFullYear()).toBeLessThan(2099);await user(0);
  }
});
it('rejects malformed or unexpected signal data and unauthorized recipients',async()=>{
  for(const payload of [null,[],{scope:'other'},{scope:'activity',kind:'typing',active:'true'},
    {scope:'activity',kind:'reaction',emoji:'no'}, {scope:'activity',kind:'typing',active:true,draft:'private text'},
    {scope:'voice',session:'x',started:'100'}, {scope:'voice',session:'x',started:100,mic:'yes'},
    {scope:'voice',session:'x',started:100,description:{type:'arbitrary',sdp:'data'}}]){
    await expect(signal(payload)).rejects.toThrow('Invalid');
  }
  await expect(signal({scope:'activity',kind:'typing',active:true},ids[2])).rejects.toThrow('denied');
});
it('limits signal rows and bytes independently without blocking normal ICE bursts',async()=>{
  const payload={scope:'voice',session:'voice-session',started:100,candidate:{candidate:'x'.repeat(60000)}};
  for(let i=0;i<34;i++)await signal(payload);
  await expect(signal(payload)).rejects.toThrow('Too many actions');
  await admin();await db.exec('delete from baithak_private.rate_limits');await user(0);
  for(let i=0;i<100;i++)await signal({scope:'activity',kind:'typing',active:true});
  await expect(signal({scope:'activity',kind:'typing',active:true})).rejects.toThrow('Too many actions');
});
it('limits room creation even when previous rooms are ended',async()=>{
  for(let i=0;i<5;i++){
    const r=await db.query<any>("select public.baithak_command('create','','Host','Short test') as data");
    await db.query("select public.baithak_command('end',$1)",[r.rows[0].data.room.invite_code]);
  }
  await expect(db.query("select public.baithak_command('create','','Host','Too many')")).rejects.toThrow('Too many actions');
});
it('applies queue budgets inside playlist batches and rolls back oversized writes',async()=>{
  await db.query("select public.baithak_watch($1)",[code]);
  await admin();await db.query("insert into baithak_private.rate_limits values($1,'queue_add',now(),59)",[ids[0]]);await user(0);
  await db.query("select public.baithak_watch($1,'enqueue',$2)",[code,{video_id:'M7lc1UVf-VE',title:'One'}]);
  await expect(db.query("select public.baithak_watch($1,'enqueue',$2)",[code,{video_id:'M7lc1UVf-VE',title:'Two'}])).rejects.toThrow('Too many actions');
  expect((await db.query('select * from public.baithak_queue')).rows).toHaveLength(1);
});
it('allows maintenance only to its owner and leaves auth users and active rooms intact',async()=>{
  await expect(db.query('select baithak_private.maintenance()')).rejects.toThrow('permission denied');
  await admin();const result=await db.query<any>('select baithak_private.maintenance() as result');
  expect(result.rows[0].result.rooms).toBe(0);expect((await db.query('select * from auth.users')).rows).toHaveLength(3);
  expect((await db.query('select * from public.baithak_rooms where id=$1',[room])).rows).toHaveLength(1);
});
