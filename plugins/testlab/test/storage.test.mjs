import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync,mkdirSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openTeam} from '../packages/plugin/dist/team.mjs';
import {bindTeam} from './team-helper.mjs';
import {Runs} from '../packages/plugin/dist/runs.mjs';
import {storage,opened} from '../packages/plugin/dist/storage.mjs';
import {history} from '../packages/plugin/dist/workspace.mjs';

const DAY=86400000;
function fixture(t) {
 const root=mkdtempSync(join(tmpdir(),'testlab-retention-'));
 const s=new Runs(root,join(root,'data'));
 const now=Date.now();
 t.after(()=>{s.db.close();rmSync(root,{recursive:true,force:true});});
 const add=(age,purpose='debug',scope=null,id=randomUUID(),extra={})=>{
   const ended=new Date(now-age*DAY).toISOString();
   const params={projects:['api'],environment:'qa',purpose,...(scope&&{team:{scope}}),...extra};
   s.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(id,id,JSON.stringify(params),age===0?'running':'passed',process.pid,ended,age===0?null:ended);
   const append=event=>s.append(id,{caseId:'c',...event});
   append({kind:'case.begin',project:params.projects[0],title:'returns price'});
   append({kind:'artifact',body:Buffer.from('image bytes').toString('base64'),contentType:'image/png',name:'shot.png'});
   append({kind:'case.end',result:'passed',outcome:'expected'});
   return id;
 };
 return {s,now,add,call:(args,gesture=true)=>storage(s,args,gesture,now)};
}
function mobileFixture(t) {
 const f=fixture(t);
 const root=join(dirname(f.s.dir),'test-data-locks');
 mkdirSync(root,{recursive:true});
 const file=key=>join(root,key.repeat(64)+'.sqlite');
 const addWrite=(age=9,purpose='debug',writeOriginal)=>f.add(age,purpose,null,randomUUID(),{
   projects:['android'],writeBinding:randomUUID(),writeOriginal
 });
 function guard(key,run){
   const db=new DatabaseSync(file(key));
   try{
     db.exec('CREATE TABLE pending(run TEXT,target TEXT)');
     if(run)db.prepare('INSERT INTO pending VALUES (?,?)').run(run,'fixture');
   }finally{db.close();}
 }
 return {...f,root,file,addWrite,guard};
}
test('daily startup skips attachment scans and preview shares one size summary across runs and traces',t=>{
 const {s,now,add,call}=fixture(t);
 const run=add(1),empty=add(1),trace=randomUUID();
 const insert=s.db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?)');
 insert.run(randomUUID(),run,'image/png',null,0);
 insert.run(randomUUID(),empty,'image/png',Buffer.alloc(0),0);
 insert.run(randomUUID(),'explore:'+trace,'image/png',Buffer.alloc(23),0);
 s.db.prepare('INSERT INTO explorations VALUES(?,?)').run(trace,JSON.stringify({
   state:'ended',ended:now-DAY,image:'abcd',actions:[]
 }));
 const prepare=s.db.prepare.bind(s.db);
 const scans=[];
 s.db.prepare=sql=>{
   if(/FROM\s+artifacts\b/i.test(sql))scans.push(sql);
   return prepare(sql);
 };
 opened(s,now+DAY);
 assert.equal(scans.length,0);
 const view=call();
 const row=id=>view.items.find(i=>i.id===id);
 assert.equal(scans.length,1);
 assert.equal(row(run).files,Buffer.byteLength('image bytes'));
 assert.equal(row(run).purged,true);
 assert.equal(row(empty).purged,false);
 assert.equal(row(trace).files,27);
 assert.equal(call().token,view.token);
});
test('retention protects both interrupted baselines while unrelated reports still expire',t=>{
 const {call,file,guard,addWrite}=mobileFixture(t);
 const original=addWrite(),latest=addWrite(),other=addWrite();
 guard('a',original);
 const db=new DatabaseSync(file('a'));
 try{db.prepare('INSERT INTO pending(rowid,run,target) VALUES(0,?,?)').run(latest,'fixture');}
 finally{db.close();}
 const view=call();
 for(const id of [original,latest])assert.ok(view.items.find(r=>r.id===id).recoveryPending);
 assert.ok(view.items.find(r=>r.id===other).expired);
});
test('retention waits for account and data claims even without a final runner event',t=>{
 const {s,now,call,root,file,guard,addWrite}=mobileFixture(t);
 const original=addWrite(),recovery=addWrite(8,'debug',original),other=addWrite();
 const formal=addWrite(20,'regression');
 // A crash can leave nothing in the project database except an interrupted run.
 s.db.prepare("UPDATE runs SET state='interrupted' WHERE id=?").run(original);
 s.db.prepare('DELETE FROM events WHERE run=?').run(original);
 const token=call().token;
 guard('a',original);
 guard('b',formal);
 writeFileSync(join(root,'a'.repeat(64)+'.runner.sqlite'),'independent lease');
 writeFileSync(join(root,'api-operations.sqlite'),'independent ledger');
 assert.throws(()=>call({action:'clean',token}),/重新预览/);
 const preview=call();
 for(const id of [original,recovery,formal]){
   const row=preview.items.find(r=>r.id===id);
   assert.ok(row.recoveryPending&&row.pending&&!row.expired&&!row.purge&&!row.keep);
   assert.equal(row.release,0);
 }
 assert.ok(preview.items.find(r=>r.id===other).expired);
 opened(s,now+DAY);
 assert.ok(s.report(other).run.archived);
 assert.ok(!s.report(original).run.archived);
 for(const id of [recovery,formal])assert.equal(s.report(id).screenshots.available,1);
 for(const key of ['a','b']){
   const db=new DatabaseSync(file(key));
   try{db.exec('DELETE FROM pending');}finally{db.close();}
 }
 opened(s,now+2*DAY);
 for(const id of [original,recovery])assert.ok(s.report(id).run.archived);
 assert.equal(s.report(formal).screenshots.purged,1);
 assert.ok(!s.report(formal).run.archived);
});
test('a busy, corrupt or redirected guard defers writes only and never changes the lock',t=>{
 const {s,now,add,call,root,file,guard,addWrite}=mobileFixture(t);
 const write=addWrite(),plain=add(10);
 guard('a',write);
 const db=new DatabaseSync(file('a'));
 try{
   db.exec('BEGIN EXCLUSIVE');
   opened(s,now+DAY);
   assert.ok(s.report(plain).run.archived);
   assert.ok(!s.report(write).run.archived);
   assert.equal(db.prepare('SELECT run FROM pending').get().run,write);
   db.exec('DELETE FROM pending; COMMIT');
 }finally{db.close();}
 writeFileSync(file('b'),'damaged');
 assert.ok(call().items.find(r=>r.id===write).recoveryPending);
 rmSync(file('b'));
 const elsewhere=join(root,'elsewhere');
 mkdirSync(elsewhere);
 symlinkSync(elsewhere,file('c'),process.platform==='win32'?'junction':'dir');
 assert.ok(call().items.find(r=>r.id===write).recoveryPending);
 rmSync(file('c'));
 const preview=call();
 assert.ok(preview.items.find(r=>r.id===write).expired);
 call({action:'clean',token:preview.token});
 assert.ok(s.report(write).run.archived);
});
test('guard lookups are lazy and bounded by lock files rather than the number of reports',t=>{
 const {call,guard,addWrite}=mobileFixture(t);
 guard('a');
 guard('b');
 addWrite(1);
 let reads=0;
 const prepare=DatabaseSync.prototype.prepare;
 t.mock.method(DatabaseSync.prototype,'prepare',function(sql){
   if(/FROM pending\b/.test(sql))reads++;
   return prepare.call(this,sql);
 });
 call();
 assert.equal(reads,0);
 for(let i=0;i<20;i++)addWrite();
 assert.equal(call().items.filter(r=>r.expired).length,20);
 assert.equal(reads,2);
});
test('retention distinguishes debug runs, attachments, active runs, protected reports and other scopes',t=>{
 const {s,now,add,call}=fixture(t);
 const recent=add(6), debug=add(7), formal=add(14,'regression'), old=add(90,'regression'), pinned=add(150), busy=add(0), team=add(200,'debug','other');
 const html=join(s.dir,debug,'html');
 mkdirSync(html,{recursive:true});writeFileSync(join(html,'index.html'),'data');
 const pin={action:'pin',runId:pinned,keep:true};
 assert.throws(()=>call(pin,false));
 assert.throws(()=>call({...pin,runId:busy}));
 assert.throws(()=>call({...pin,runId:team}));
 const stale=call().token;
 const data=call(pin);
 assert.deepEqual(data.days,{debug:7,regression:90,files:14});
 assert.equal(data.items.length,6);
 assert.throws(()=>call({action:'clean',token:stale}),/重新预览/);
 assert.throws(()=>call({action:'clean',token:data.token},false));
 assert.throws(()=>s.purge(pinned),/取消保留/);
 const next=call({action:'clean',token:data.token});
 assert.equal(next.items.length,4);
 assert.ok(next.items.find(r=>r.id===formal).purged);
 assert.ok(!existsSync(html));
 for(const id of [debug,old]){
   const report=s.report(id);
   assert.equal(report.run.archived,true);
   assert.equal(report.summary.passed,1);
   assert.equal(report.cases.length,0);
   assert.equal(s.row(id).request,id);
   assert.throws(()=>s.retry({runId:id}),/清理/);
 }
 assert.equal(s.report(formal).screenshots.purged,1);
 assert.equal(s.report(formal).summary.total,1);
 assert.equal(s.list().length,4);
 assert.equal(history(s).runs.length,1);
 for(const id of [team,pinned,recent,busy])assert.equal(s.report(id).screenshots.available,1);
 opened(s,now+DAY);
 assert.equal(s.report(recent).run.archived,true);
 assert.equal(s.report(pinned).run.kept,true);
 call({...pin,keep:false});
 opened(s,now+DAY);
 assert.equal(s.report(pinned).screenshots.available,1);
 opened(s,now+2*DAY);
 assert.equal(s.report(pinned).run.archived,true);
});
test('days persist, save does not sweep, and file cleanup does not follow redirected output',t=>{
 const {s,now,add,call}=fixture(t);
 const id=add(3), other=add(4,'regression');
 const outside=join(s.dir,'unrelated');
 mkdirSync(join(outside,'html'),{recursive:true});writeFileSync(join(outside,'html','index.html'),'keep');
 symlinkSync(outside,join(s.dir,id),process.platform==='win32'?'junction':'dir');
 const days={files:2,debug:3,regression:5};
 for(const value of [0,'7',1.1,3651,null])assert.throws(()=>call({action:'save',days:{...days,debug:value}}));
 const saved=call({action:'save',days});
 assert.deepEqual(saved.days,days);
 assert.equal(s.report(id).screenshots.available,1);
 const second=new Runs(s.project,join(s.project,'data'));
 try {
   assert.deepEqual(storage(second).days,days);
   assert.equal(second.report(id).screenshots.available,1);
   opened(second,now+DAY);
   assert.equal(second.report(id).run.archived,true);
   assert.equal(second.report(other).run.archived,true);
   assert.ok(existsSync(join(outside,'html','index.html')));
 }finally{second.db.close();}
});
test('ended explorations follow the debug policy without losing findings, live traces or other scopes',t=>{
 const {s,now,call}=fixture(t);
 const insert=(age,extra={})=>{
   const id=randomUUID();
   const trace={sessionId:id,state:'ended',ended:now-age*DAY,actions:[{action:'tap'}],
     findings:['verified'],app:'demo',image:'preview',...extra};
   s.db.prepare('INSERT INTO explorations VALUES(?,?)').run(id,JSON.stringify(trace));
   return id;
 };
 const read=id=>JSON.parse(s.db.prepare('SELECT body FROM explorations WHERE id=?').get(id).body);
 const old=insert(7), recent=insert(4), live=insert(60,{state:'active'}), other=insert(100,{scope:'elsewhere'});
 const pin={action:'pin',runId:old,keep:true};
 assert.throws(()=>call({...pin,runId:other}));
 assert.throws(()=>call({...pin,runId:live}));
 call(pin);
 const saved=call({action:'save',days:{debug:7,files:3,regression:90}});
 assert.equal(saved.items.length,3);
 assert.equal(saved.items.filter(r=>r.purge).length,1);
 call({action:'clean',token:saved.token});
 assert.equal(read(recent).image,undefined);
 assert.equal(read(recent).actions.length,1);
 assert.equal(read(old).image,'preview');
 call({...pin,keep:false});
 opened(s,now+DAY);
 assert.equal(read(old).archived,true);
 assert.deepEqual(read(old).actions,[]);
 assert.equal(read(old).actionCount,1);
 assert.deepEqual(read(old).findings,['verified']);
 for(const id of [other,live])assert.equal(read(id).image,'preview');
 assert.throws(()=>call(pin));
});

test('team cleanup waits for the latest receipt and includes records beyond the visible page',t=>{
 const {s,now,add,call}=fixture(t);
 bindTeam(s.paths);
 s.team=openTeam(s.paths);
 t.after(()=>s.team.close());
 const scope=s.team.scope;
 const id=add(100,'regression',scope);
 const old=add(100,'debug',scope);
 for(let i=0;i<101;i++)add(2,'debug',scope);
 assert.equal(s.list().length,100);
 const preview=call();
 assert.equal(preview.items.length,103);
 assert.ok(preview.items.find(r=>r.id===id).pending);
 call({action:'clean',token:preview.token});
 assert.ok(s.report(old).run.archived);
 assert.ok(!s.report(id).run.archived);
 s.team.db.prepare('INSERT INTO sent VALUES(?,?,?)').run(id,1,'ok');
 opened(s,now+DAY);
 assert.ok(s.report(id).run.archived);
});

test('saved step images resolve only in their own exploration and are reclaimed with previews',async t=>{
 const {status}=await import('../packages/plugin/dist/explore.mjs');
 const {s,now,call}=fixture(t);
 const sessionId=randomUUID(),frameId=randomUUID();
 const trace={sessionId,state:'ended',ended:now-5*DAY,actions:[{action:'tap',result:{frameId}}]};
 s.db.prepare('INSERT INTO explorations VALUES(?,?)').run(sessionId,JSON.stringify(trace));
 s.db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?)').run(frameId,'explore:'+sessionId,'image/jpeg',Buffer.from('bytes'),8640000000000000);
 assert.throws(()=>s.artifact('explore:'+sessionId,frameId));
 assert.equal(status(s,{sessionId,frameId}).body,Buffer.from('bytes').toString('base64'));
 assert.throws(()=>status({...s,team:{scope:'another'}},{sessionId,frameId}));
 assert.throws(()=>status(s,{sessionId,frameId:randomUUID()}));
 const saved=call({action:'save',days:{debug:7,files:3,regression:90}});
 assert.equal(saved.items[0].files,5);
 call({action:'clean',token:saved.token});
 assert.equal(s.db.prepare('SELECT count(*) AS n FROM artifacts WHERE id=?').get(frameId).n,0);
 assert.throws(()=>status(s,{sessionId,frameId}));
});
