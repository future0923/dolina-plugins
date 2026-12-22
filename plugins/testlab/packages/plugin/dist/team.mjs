import {mysqlIdentity,mysqlRequest} from './mysql-team.mjs';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {readSuite, suiteDigest, materializeSuite, validateSuite} from './team-files.mjs';
import {hash, sharedReport} from './team-report.mjs';

const key = (c) => hash(JSON.stringify([c.url,c.team,c.project,c.actor]));
const validNum = n => Number.isSafeInteger(n) && n>=0;
const flowFile = 'testlab.flows.json';
function privateDirectory(dir) {
  mkdirSync(dir,{recursive:true,mode:0o700});
  const s=lstatSync(dir);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid!==process.getuid() || s.mode & 0o077) throw Error('团队配置目录必须为私有目录');
  return realpathSync(dir);
}
export function readPrivate(file,limit=8192) {
  const s=lstatSync(file,{throwIfNoEntry:false});
  if (!s) return null;
  if (!s.isFile() || s.isSymbolicLink() || s.nlink!==1 || s.size>limit || s.uid!==process.getuid() || s.mode & 0o077) throw Error('团队配置必须为私有文件');
  try { const text=readFileSync(file,'utf8'); return {text,value:JSON.parse(text)}; }
  catch { throw Error('团队配置损坏'); }
}
export function writePrivate(dir,name,value) {
  privateDirectory(dir);
  const file=join(dir,name);
  const existing=lstatSync(file,{throwIfNoEntry:false});
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink!==1 || existing.uid!==process.getuid() || existing.mode & 0o077)) {
    throw Error('团队配置必须为私有文件');
  }
  const tmp=join(dir,randomUUID()+'.tmp');
  try {
    writeFileSync(tmp,JSON.stringify(value)+'\n',{mode:0o600,flag:'wx'});
    renameSync(tmp,file);
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}
const post = (c,action,args) => mysqlRequest(c.paths,action,args,c);

const empty = {files:[],flows:[]};
const byPath = suite => new Map(suite.files.map(f=>[f.path,f.content]));
// Line counts for the review list. Exact hunks are not needed, only an honest size.
function lineDelta(before='',after='') {
  const count=text=>{const m=new Map();for(const l of text.split('\n'))m.set(l,(m.get(l)??0)+1);return m;};
  const a=count(before),b=count(after);
  let add=0,del=0;
  for(const [l,n] of b) add+=Math.max(0,n-(a.get(l)??0));
  for(const [l,n] of a) del+=Math.max(0,n-(b.get(l)??0));
  if(!before) del=0;
  if(!after) add=0;
  return {add,del};
}
export function suiteChanges(base,mine) {
  const a=byPath(base),b=byPath(mine);
  const files=[];
  for(const path of new Set([...a.keys(),...b.keys()])) {
    if(a.get(path)===b.get(path)) continue;
    files.push({path,kind:!a.has(path)?'new':!b.has(path)?'deleted':'modified',...lineDelta(a.get(path),b.get(path))});
  }
  return files.sort((x,y)=>x.path<y.path?-1:1);
}
// A flow's Playwright tag is the anchored grep. Files carrying that tag belong to it.
const tagOf = flow => typeof flow.grep==='string' ? flow.grep.replace(/^\^/,'').replace(/\$$/,'').replace(/\\(.)/g,'$1') : '';
export function flowOwner(flow,path,content) {
  if (flow.file) return flow.file===path;
  const tag=tagOf(flow);
  return !!tag && tag.length>2 && typeof content==='string' && content.includes(tag);
}
// What each case looks like compared with another version of the suite.
export function flowStates(base,mine) {
  const a=byPath(base),b=byPath(mine);
  const changed=suiteChanges(base,mine).map(f=>f.path).filter(p=>p!==flowFile);
  const before=new Map(base.flows.map(f=>[f.id,f]));
  return new Map(mine.flows.map(flow=>{
    const old=before.get(flow.id);
    if(!old) return [flow.id,'draft'];
    const edited=JSON.stringify(old)!==JSON.stringify(flow) ||
      changed.some(p=>flowOwner(flow,p,b.get(p))||flowOwner(old,p,a.get(p)));
    return [flow.id,edited?'edited':'published'];
  }));
}
function mergeFlows(base,mine,theirs,conflicts) {
  const parse=t=>{try{return t===undefined?[]:JSON.parse(t);}catch{return null;}};
  const [b,m,t]=[base,mine,theirs].map(parse);
  if(!b||!m||!t) { conflicts.push(flowFile); return mine; }
  const ids=[...new Set([...t.map(f=>f.id),...m.map(f=>f.id)])];
  const find=(list,id)=>list.find(f=>f.id===id);
  const out=[];
  for(const id of ids) {
    const [x,y,z]=[find(b,id),find(m,id),find(t,id)].map(v=>v&&JSON.stringify(v));
    let pick;
    if(y===z) pick=y;
    else if(y===x) pick=z;
    else if(z===x) pick=y;
    else { conflicts.push(flowFile+' · '+id); pick=y; }
    if(pick) out.push(JSON.parse(pick));
  }
  return JSON.stringify(out,null,2)+'\n';
}
// Files that still carry conflict markers from an update.
const marker=/^(<{7}|>{7}) /m;
export function markedFiles(suite) {
  return suite.files.filter(f=>marker.test(f.content)).map(f=>f.path);
}
function markConflict(mine='',theirs='',version) {
  const end=t=>!t || t.endsWith('\n') ? t : t+'\n';
  return `<<<<<<< 你的改动\n${end(mine)}=======\n${end(theirs)}>>>>>>> 团队 v${version}\n`;
}
// Three-way merge by file. Your unpublished edits win only where the team left the file alone.
export function mergeSuites(base,mine,theirs) {
  const b=byPath(base),m=byPath(mine),t=byPath(theirs);
  const conflicts=[],files=[];
  for(const path of new Set([...b.keys(),...m.keys(),...t.keys()])) {
    const [x,y,z]=[b.get(path),m.get(path),t.get(path)];
    let content;
    if(y===z) content=y;
    else if(y===x) content=z;
    else if(z===x) content=y;
    else if(path===flowFile) content=mergeFlows(x,y,z,conflicts);
    else { conflicts.push(path); content=y; }
    if(content!==undefined) files.push({path,content});
  }
  return {files,conflicts};
}

export function conflictText(paths) {
  return paths.slice(0,3).join('、')+(paths.length>3?' 等 '+paths.length+' 个文件':'');
}
export function openTeam(paths) {
  const c=mysqlIdentity(paths);
  return c ? new Team(paths,c) : null;
}
class Team {
  constructor(paths,c) {
    this.paths=paths;
    this.post=post; // Tests replace the transport.
    this.scope=key(c);
    this.root=join(paths.dir,'teams',this.scope);
    mkdirSync(this.root,{mode:0o700,recursive:true});
    this.root=realpathSync(this.root);
    this.db=new DatabaseSync(join(this.root,'local.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS working(id INTEGER PRIMARY KEY CHECK(id=1),folder TEXT,version INTEGER,digest TEXT);
      INSERT OR IGNORE INTO working VALUES(1,'draft',0,NULL);
      CREATE TABLE IF NOT EXISTS pending(id INTEGER PRIMARY KEY CHECK(id=1),request TEXT,base INTEGER,digest TEXT,body TEXT);
      CREATE TABLE IF NOT EXISTS sent(run TEXT PRIMARY KEY,revision INTEGER,digest TEXT);
      CREATE TABLE IF NOT EXISTS snapshots(version INTEGER PRIMARY KEY,digest TEXT,body TEXT);`);
  }
  auth() {
    const c=mysqlIdentity(this.paths);
    if (!c || key(c)!==this.scope) throw Error('团队绑定已更改，请重启项目服务');
    return {...c,paths:this.paths};
  }
  get current() {return this.db.prepare('SELECT * FROM working').get();}
  get directory() {return join(this.root,this.current.folder);}
  status() {
    const {version,digest}=this.current;
    const pending=this.db.prepare('SELECT base,digest FROM pending').get();
    let local,issue;
    let draftState;
    try { local=readSuite(this.directory); } catch (e) {
      if(!version && (!existsSync(this.directory) || !readdirSync(this.directory).length))draftState='empty';
      else if(!version && e.code==='NO_TEST_CASES')draftState='awaiting_first_case';
      else issue=e.message;
    }
    const {url,team,project,actor}=this.auth();
    return {url,team,project,actor,directory:this.directory,version,digest,localDigest:local && suiteDigest(local),
      files:local?.files.map(f=>f.path),flows:local?.flows,draftState,issue,pending,pendingReports:this.dirty.size,lastSyncError:this.error};
  }
  async browse(action,args={}) {
    if (!['get','history','readReport','reports'].includes(action)) throw Error('无效的团队操作');
    return this.post(this.auth(),action,args);
  }
  async get(version) {
    if (!validNum(version)||version===0) throw Error('请指定套件版本号');
    let row=this.db.prepare('SELECT * FROM snapshots WHERE version=?').get(version);
    if (!row) {
      const remote=await this.browse('get',{version});
      if (!remote || remote.version!==version) throw Error('版本不存在');
      const suite=validateSuite(remote.suite);
      if (suiteDigest(suite)!==remote.digest) throw Error('版本摘要不一致');
      row={version,digest:remote.digest,body:JSON.stringify(suite)};
      this.db.prepare('INSERT OR IGNORE INTO snapshots VALUES (?,?,?)').run(version,row.digest,row.body);
    }
    const suite=validateSuite(JSON.parse(row.body));
    if (suiteDigest(suite)!==row.digest) throw Error('缓存摘要不一致');
    return {version,digest:row.digest,suite};
  }
  async preview({version,file}) {
    const {digest,suite}=await this.get(version);
    const {files,flows}=suite;
    if (file!==undefined) {
      const found=files.find(f=>f.path===file);
      if (!found) throw Error('文件不在指定套件内');
      return {version,digest,...found};
    }
    return {version,digest,flows,files:files.map(f=>({path:f.path,sha256:hash(f.content)}))};
  }
  // Never overwrite a local draft. A checkout is a new private working tree.
  async checkout({version,digest}) {
    const remote=await this.get(version);
    if (digest!==remote.digest) throw Error('请先核对本次取回版本的摘要');
    return this.use(remote.suite,version,digest);
  }
  use(suite,version=0,digest=null) {
    this.auth();
    const folder=randomUUID();
    const previous=this.directory;
    materializeSuite(join(this.root,folder),suite);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT 1 FROM pending').get()) throw Error('先同步或保留冲突草稿再切换');
      if (this.directory!==previous) throw Error('当前副本已变化');
      this.db.prepare('UPDATE working SET folder=?,version=?,digest=?').run(folder,version,digest);
      this.db.exec('COMMIT');
    } catch(e) {this.db.exec('ROLLBACK');throw e;}
    return {version,digest,directory:this.directory,previous,dependenciesInstalled:false};
  }
  // Synchronous view of the published base. Undefined when it was never cached here.
  cachedBase() {
    const {version}=this.current;
    if (!version) return empty;
    const row=this.db.prepare('SELECT body FROM snapshots WHERE version=?').get(version);
    try { return row ? validateSuite(JSON.parse(row.body)) : undefined; } catch { return undefined; }
  }
  // The published snapshot this working copy is based on.
  async baseSuite() {
    const {version}=this.current;
    return version ? (await this.get(version)).suite : empty;
  }
  localSuite() {
    try { return readSuite(this.directory); }
    catch(e) {
      if (!existsSync(this.directory) || !readdirSync(this.directory).length || e.code==='NO_TEST_CASES') return empty;
      throw e;
    }
  }
  // Bring the latest team version in, keeping unpublished edits where the team did not touch them.
  async update() {
    const [head]=await this.browse('history');
    const current=this.current;
    if (!head || head.version<=current.version) return {version:current.version,updated:false};
    const theirs=(await this.get(head.version)).suite;
    const base=await this.baseSuite();
    const mine=this.localSuite();
    const merge=mergeSuites(base,mine,theirs);
    // Like Git, a file both sides changed keeps both versions between markers.
    // The base moves on, and publishing waits until the markers are merged away.
    const theirsBy=byPath(theirs),mineBy=byPath(mine);
    const marked=merge.conflicts.filter(path=>path!==flowFile && !path.startsWith(flowFile+' · '));
    const files=merge.files.filter(f=>!marked.includes(f.path));
    for (const path of marked) files.push({path,content:markConflict(mineBy.get(path),theirsBy.get(path),head.version)});
    const merged={files,flows:[]};
    const flows=files.find(f=>f.path===flowFile);
    merged.flows=flows ? JSON.parse(flows.content) : [];
    const suite=validateSuite(merged);
    if (this.db.prepare('SELECT 1 FROM pending').get()) throw Error('上次发布还没完成，请稍后再试');
    // Write into the existing copy so installed test dependencies stay usable.
    const dir=this.directory;
    mkdirSync(dir,{recursive:true,mode:0o700});
    const next=byPath(suite);
    for (const path of byPath(mine).keys()) if (!next.has(path)) { try { unlinkSync(join(dir,path)); } catch {} }
    for (const {path,content} of suite.files) {
      const file=join(dir,path);
      if (!file.startsWith(dir+'/')) throw Error('套件路径无效');
      mkdirSync(dirname(file),{recursive:true,mode:0o700});
      const tmp=file+'.'+randomUUID()+'.tmp';
      writeFileSync(tmp,content,{mode:0o600,flag:'wx'});
      renameSync(tmp,file);
    }
    this.db.prepare('UPDATE working SET version=?,digest=?').run(head.version,head.digest);
    return {version:head.version,updated:true,kept:suiteChanges(theirs,suite).length,conflicts:marked,
      keptFlows:merge.conflicts.filter(path=>!marked.includes(path))};
  }
  async publish({base,digest,note}) {
    const c=this.current;
    if (base!==c.version) throw Error('VERSION_CONFLICT');
    const suite=readSuite(this.directory);
    const marks=markedFiles(suite);
    if (marks.length) throw Error(conflictText(marks)+'还留着冲突标记，请让 Agent 合并后再发布');
    if (suiteDigest(suite)!==digest) throw Error('工作副本已变化，请重新核对');
    this.auth();
    const body=JSON.stringify({suite,...(note && {note})});
    const result=this.db.prepare(`INSERT OR IGNORE INTO pending SELECT 1,?,?,?,? FROM working
      WHERE version=? AND folder=?`).run(randomUUID(),base,digest,body,base,c.folder);
    if (!result.changes) throw Error('工作副本已变化或有待同步版本');
    try {return await this.flushSuite();}
    catch(e) {
      // Nothing was published. Drop the attempt so the copy can be edited and retried.
      this.db.prepare('DELETE FROM pending').run();
      throw e;
    }
  }
  async flushSuite() {
    const row=this.db.prepare('SELECT * FROM pending').get();
    if (!row) return null;
    const {base,digest,request}=row;
    const {suite,note}=JSON.parse(row.body);
    const body=JSON.stringify(suite);
    const ack=await this.post(this.auth(),'publish',{requestId:request,base,digest,suite,note});
    if (ack.digest!==digest||ack.version!==base+1) throw Error('发布回执与版本不匹配');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('DELETE FROM pending WHERE request=?').run(request).changes) {
        this.db.prepare('INSERT OR IGNORE INTO snapshots VALUES(?,?,?)').run(ack.version,digest,body);
        this.db.prepare('UPDATE working SET version=?,digest=?').run(ack.version,digest);
      }
      this.db.exec('COMMIT');
    } catch(e) {this.db.exec('ROLLBACK');throw e;}
    return ack;
  }
  keepConflict(digest) {
    const row=this.db.prepare('SELECT * FROM pending WHERE digest=?').get(digest);
    if (!row) throw Error('没有匹配的待同步草稿');
    const saved=join(this.root,'saved-'+randomUUID());
    materializeSuite(saved,JSON.parse(row.body).suite);
    this.db.prepare('DELETE FROM pending WHERE request=?').run(row.request);
    return {saved};
  }
  capture(flow) {
    this.auth();
    const {version,digest}=this.current;
    const suite=readSuite(this.directory);
    const actual=suiteDigest(suite);
    return {suite,ref:{scope:this.scope,version:actual===digest ? version : null,digest:actual,flow}};
  }
  freeze(output,suite,tests) {
    const dir=join(output,'suite');
    mkdirSync(output,{recursive:true,mode:0o700});
    materializeSuite(dir,suite);
    symlinkSync(realpathSync(join(tests,'node_modules')),join(dir,'node_modules'),'dir');
    return dir;
  }
  // The terminal rows of the original run DB are the durable queue, including
  // after a crash between finish() and HTTP delivery. Never re-run Playwright.
  dirty = new Set();
  scan = false;
  reportQueue(runs) {
    const local=runs.db.prepare(`SELECT params,
       -- One deletion drops the live count by one, so add two for a net revision of +1.
       1+(SELECT COUNT(*) FROM diagnoses WHERE run=r.id)
        +2*coalesce((SELECT value FROM runtime_options WHERE name='diagnosisDeletes:'||r.id),0)
        +(SELECT COUNT(*) FROM artifacts WHERE run=r.id AND bytes IS NULL) AS revision
       FROM runs r WHERE r.id=? AND ended IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM runtime_options WHERE name='archived:'||r.id)`);
    const seen=this.db.prepare('SELECT revision FROM sent WHERE run=?');
    return {local,seen};
  }
  async sendReports(runs) {
    // Reconcile once after startup/reconnect. Normal events touch only changed runs.
    if (this.scan) {
      const rows=runs.db.prepare(`SELECT id FROM runs WHERE ended IS NOT NULL
        AND json_extract(params,'$.team.scope')=? ORDER BY rowid`).all(this.scope);
      for (const row of rows) this.dirty.add(row.id);
      this.scan=false;
    }
    const {local,seen}=this.reportQueue(runs);
    let failure;
    for (const id of [...this.dirty]) {
      this.dirty.delete(id);
      const row=local.get(id);
      if (!row || seen.get(id)?.revision>=row.revision) continue;
      const {team:binding,purpose}=JSON.parse(row.params);
      if (purpose==='debug') continue;
      if (binding?.scope!==this.scope) continue;
      try {
        const report=sharedReport(runs.report(id),binding);
        const digest=hash(JSON.stringify(report));
        const revision=row.revision;
        const ack=await this.post(this.auth(),'saveReport',{runId:id,revision,digest,report});
        if (ack.runId!==id||ack.revision!==revision||ack.digest!==digest) throw Error('报告回执不匹配');
        this.db.prepare(`INSERT INTO sent VALUES(?,?,?) ON CONFLICT(run)
          DO UPDATE SET revision=excluded.revision,digest=excluded.digest WHERE sent.revision<excluded.revision`).run(id,revision,digest);
      } catch(e) {
        this.dirty.add(id);
        if (e.mysqlCode || e.message==='请先登录 Test Lab') throw e;
        failure=e;
      }
    }
    if (failure) throw failure;
  }
  async sync(runs,id) {
    if (runs && id) this.dirty.add(id);
    if (runs && !id) this.scan=true;
    if (this.busy) {this.again=true;return this.busy;}
    this.busy=(async()=>{
      do {
        this.again=false;
        let issue;
        try {await this.flushSuite();} catch(e) {issue=e;}
        if (runs) await this.sendReports(runs);
        if (issue) throw issue;
      } while(this.again);
      this.error=undefined;
      return {synced:true};
    })().catch(e=>{this.error=e.message;throw e;}).finally(()=>{this.busy=null;});
    return this.busy;
  }
  close() {this.db.close();}
}
