import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createServer,connect} from 'node:net';
import {duplexPair} from 'node:stream';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

const config = process.env.TESTLAB_MYSQL_TEST_CONFIG;
const root = process.env.TESTLAB_STAGED_PLUGIN;
const modulePath = name=>root ? pathToFileURL(join(root,'dist',name)) : '../packages/plugin/dist/'+name;
const {serveClient}=await import(modulePath('protocol.mjs'));
const {Runs}=await import(modulePath('runs.mjs'));

function privateDatabase() {
  const db=JSON.parse(readFileSync(config));
  assert.equal(db.host,'127.0.0.1');
  assert.ok(Number.isInteger(db.port)&&db.port>=1024&&db.port<=65535&&db.port!==3306);
  assert.ok(!db.socketPath);
  return db;
}

test('real MySQL: per-project team, first account administers, members, update merge and publish', {skip:!config}, async t=>{
  const mysql=(await import('../team/node_modules/mysql2/promise.js')).default;
  const {ssl,...db}=privateDatabase();
  const conn=await mysql.createConnection({...db,ssl});
  const tmp=mkdtempSync(join(tmpdir(),'testlab-team-'));
  const services=[];
  // Each run uses a private default database name through a dedicated MySQL account scope.
  await conn.query('DROP DATABASE IF EXISTS dolina_testlab');
  t.after(async()=>{
    for (const {client,socket,service} of services) {
      client.destroy();socket.destroy(); service.team?.close();service.db.close();
    }
    rmSync(tmp,{recursive:true,force:true});
    try {await conn.query('DROP DATABASE IF EXISTS dolina_testlab');} finally {await conn.end();}
  });
  async function open(project) {
    const path=join(tmp,project);
    mkdirSync(path);
    const service=new Runs(path,join(tmp,'profile'));
    const [client,socket]=duplexPair();
    services.push({client,socket,service});
    serveClient(socket,service);
    let id=0;
    async function rpc(method,params={}) {
      const result=once(client,'data');
      client.write(JSON.stringify({id:++id,jsonrpc:'2.0',method,params})+'\n');
      const {result:reply,error}=JSON.parse((await result)[0]);
      if (error) throw Error(error.message);
      return reply;
    }
    await rpc('initialize');
    async function call(name,args={},gesture=false) {
      const value=await rpc('tools/call',{name,arguments:args,_meta:{'dolina/userGesture':gesture,'dolina/managedRead':args.section==='experience'}});
      const text=value.content[0].text;
      if(value.isError) throw Error(text);
      assert(!text.includes(db.password));
      return JSON.parse(text);
    }
    return {service,call,rpc,action:(op,args={})=>call('team_bind',{op,...args},true)};
  }
  const shop=await open('商城');
  const adminPass=randomBytes(12).toString('hex');
  const member={username:'小明',password:randomBytes(12).toString('hex')};
  const local=await shop.call('team_status');
  assert.equal(local.step,'local');
  assert.equal(local.project,'商城');
  await assert.rejects(shop.call('team_bind',{op:'check',host:db.host,port:db.port,user:db.user,password:db.password}),/测试页/);
  // Put a disposable TCP relay in front of real MySQL to break selected connections.
  let drops=0,connections=0;
  const relay=createServer(client=>{
    connections++;
    if (drops>0) {drops--;client.destroy();return;}
    const upstream=connect(db.port,db.host);
    upstream.on('error',()=>client.destroy());
    client.on('error',()=>upstream.destroy());
    client.on('close',()=>upstream.destroy());
    client.pipe(upstream).pipe(client);
  });
  relay.listen(0,'127.0.0.1');
  await once(relay,'listening');
  t.after(()=>relay.close());
  const checked=await shop.action('check',{host:db.host,port:relay.address().port,user:db.user,password:db.password});
  assert.equal(checked.ready,false);
  assert.equal(checked.database,'dolina_testlab');
  assert.deepEqual(checked.projects,[]);
  assert.equal(checked.label,'127.0.0.1');
  assert.equal((await shop.call('team_status')).step,'local');
  await assert.rejects(shop.action('login',{connection:checked.connection,project:'商城',username:'weilai',password:'short'}),/密码/);
  const joined=await shop.action('login',{connection:checked.connection,project:'商城',username:'weilai',password:adminPass});
  assert.equal(joined.step,'active');
  assert.equal(joined.actor,'weilai');
  assert.equal(joined.admin,true);
  assert.equal(joined.project,'商城');
  assert.equal(joined.team.label,'127.0.0.1');
  // Members are managed by the first account.
  let members=(await shop.action('createUser',member)).members;
  assert.deepEqual(members.map(m=>[m.name,m.admin,m.firstLogin]),[['weilai',true,members[0].firstLogin],['小明',false,null]]);
  assert.ok(members[0].firstLogin);
  await assert.rejects(shop.action('createUser',member),/已存在/);
  members=(await shop.action('createUser',{username:'王五',password:randomBytes(12).toString('hex')})).members;
  assert.equal(members.length,3);
  members=(await shop.action('removeUser',{username:'王五'})).members;
  assert.deepEqual(members.map(m=>m.name),['weilai','小明']);
  await assert.rejects(shop.action('removeUser',{username:'weilai'}),/自己/);
  const flows=[{id:'order',title:'提交订单',projects:['api'],grep:'@order$'},{id:'pay',title:'支付',projects:['api'],grep:'@pay$'}];
  writeFileSync(join(shop.service.tests,'testlab.flows.json'),JSON.stringify(flows));
  writeFileSync(join(shop.service.tests,'order.spec.ts'),"test('提交 @order',async()=>{});\n");
  writeFileSync(join(shop.service.tests,'pay.spec.ts'),"test('支付 @pay',async()=>{});\n");
  let status=await shop.call('team_status');
  assert.equal(status.unpublished,2);
  assert.deepEqual(status.changes.map(c=>[c.path,c.kind]),[['order.spec.ts','new'],['pay.spec.ts','new'],['testlab.flows.json','new']]);
  let panel=await shop.call('workspace_snapshot',{section:'open'});
  assert.deepEqual(panel.catalog.map(c=>c.state),['draft','draft']);
  const v1=await shop.action('publish',{note:'第一版'});
  assert.equal(v1.version,1);
  assert.equal(v1.unpublished,0);
  panel=await shop.call('workspace_snapshot',{section:'open'});
  assert.deepEqual(panel.catalog.map(c=>c.state),['published','published']);
  // One dropped connection is retried with a fresh verification.
  drops=1;
  const cases=(await shop.call('workspace_snapshot',{section:'cases'})).teamCases;
  assert.equal(drops,0);
  assert.equal(cases.creators.order,'weilai');
  assert.equal(cases.creators.pay,'weilai');
  assert.equal(cases.head.version,1);
  assert.equal(cases.head.note,'第一版');
  // A second local project picks the team and project explicitly, not by folder name.
  const app=await open('mobile-app');
  const before=await app.call('team_status');
  assert.equal(before.teams.length,1);
  assert.deepEqual(before.teams[0].usedBy,['商城']);
  const known=await app.action('check',{connection:before.teams[0].connection});
  assert.deepEqual(known.projects,[{id:'商城',version:1}]);
  await assert.rejects(app.action('login',{connection:known.connection,project:'商城',username:'小明',password:adminPass}),/用户名或密码/);
  const second=await app.action('login',{connection:known.connection,project:'商城',...member});
  assert.equal(second.admin,false);
  assert.equal(second.version,1);
  await assert.rejects(app.action('members'),/只有管理员/);
  panel=await app.call('workspace_snapshot',{section:'open'});
  assert.deepEqual(panel.catalog.map(c=>[c.title,c.state]),[['提交订单','published'],['支付','published']]);
  // 小明 edits the order case while weilai publishes the payment case.
  writeFileSync(join(app.service.tests,'order.spec.ts'),"test('提交 @order',async()=>{ /* 小明 */ });\n");
  writeFileSync(join(shop.service.tests,'pay.spec.ts'),"test('支付 @pay',async()=>{ /* v2 */ });\n");
  assert.equal((await shop.action('publish',{})).version,2);
  status=await app.call('team_status');
  assert.equal(status.head.version,2);
  assert.deepEqual(status.head.what,['支付']);
  assert.deepEqual(status.newer,['pay']);
  assert.equal(status.unpublished,1);
  panel=await app.call('workspace_snapshot',{section:'open'});
  assert.deepEqual(panel.catalog.map(c=>c.state),['edited','published']);
  status=await app.action('update');
  assert.equal(status.version,2);
  assert.match(readFileSync(join(app.service.tests,'order.spec.ts'),'utf8'),/小明/);
  assert.match(readFileSync(join(app.service.tests,'pay.spec.ts'),'utf8'),/v2/);
  assert.equal(status.unpublished,1);
  // Publishing while behind merges first.
  writeFileSync(join(shop.service.tests,'pay.spec.ts'),"test('支付 @pay',async()=>{ /* v3 */ });\n");
  assert.equal((await shop.action('publish',{})).version,3);
  const v4=await app.action('publish',{note:'订单改了'});
  assert.equal(v4.version,4);
  assert.equal(v4.unpublished,0);
  assert.match(readFileSync(join(app.service.tests,'pay.spec.ts'),'utf8'),/v3/);
  // Both sides changing the same file keeps both between markers, like Git.
  await shop.action('update');
  writeFileSync(join(shop.service.tests,'order.spec.ts'),"test('提交 @order',async()=>{ /* A */ });\n");
  writeFileSync(join(app.service.tests,'order.spec.ts'),"test('提交 @order',async()=>{ /* B */ });\n");
  assert.equal((await shop.action('publish',{})).version,5);
  status=await app.action('update');
  assert.equal(status.version,5);
  assert.deepEqual(status.conflicts,['order.spec.ts']);
  const marked=readFileSync(join(app.service.tests,'order.spec.ts'),'utf8');
  assert.match(marked,/^<<<<<<< 你的改动\n.*B.*\n=======\n.*A.*\n>>>>>>> 团队 v5\n$/s);
  await assert.rejects(app.action('publish',{}),/order\.spec\.ts还留着冲突标记/);
  // Once merged, publishing works on top of the colleague's version.
  writeFileSync(join(app.service.tests,'order.spec.ts'),"test('提交 @order',async()=>{ /* A B */ });\n");
  status=await app.action('publish',{});
  assert.equal(status.version,6);
  assert.deepEqual(status.conflicts,[]);
  // Reset password signs the member out.
  await shop.action('resetPassword',{username:'小明',password:'new-password-1'});
  await assert.rejects(app.call('workspace_snapshot',{section:'open'}),/请先登录/);
  status=await app.call('team_status');
  assert.equal(status.step,'login');
  assert.equal(status.project,'商城');
  assert.equal(status.actor,'小明');
  assert.equal((await app.action('login',{connection:known.connection,project:'商城',username:'小明',password:'new-password-1'})).step,'active');
  // Going back to local affects only this project.
  const back=await app.action('local');
  assert.equal(back.step,'local');
  assert.equal(app.service.team,null);
  assert.equal((await shop.call('team_status')).step,'active');
  // A new team project starts from the tests already in the local project.
  const fresh=await open('门店');
  const localTests=join(fresh.service.project,'testlab');
  mkdirSync(localTests,{recursive:true});
  writeFileSync(join(localTests,'store.spec.ts'),"test('门店 @store',async()=>{});\n");
  const made=await fresh.action('login',{connection:known.connection,project:'门店',username:'weilai',password:adminPass});
  assert.equal(made.version,0);
  assert.deepEqual(made.changes.map(c=>c.path),['store.spec.ts']);
});

// MySQL's auto-generated test certificate has a private CA and no 127.0.0.1 IP SAN.
test('TLS modes distinguish untrusted CA from wrong identity without silent fallback', {
  skip:!config || !process.env.TESTLAB_MYSQL_TEST_CA,
}, async()=>{
  const {request}=await import(modulePath('mysql-driver.mjs'));
  const db=privateDatabase();
  for (const tls of ['verify_identity','verify_ca']) {
    await assert.rejects(request({...db,tls},null,'check'),/证书不受信任/);
  }
  for (const tls of ['required','disabled']) {
    assert.equal((await request({...db,tls},null,'check')).database,db.database);
  }
  const {execFileSync}=await import('node:child_process');
  const url=new URL(modulePath('mysql-driver.mjs'),import.meta.url);
  execFileSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {readFileSync} from 'node:fs';
    import {request} from ${JSON.stringify(url.href)};
    const db=JSON.parse(readFileSync(process.env.TESTLAB_MYSQL_TEST_CONFIG));
    assert.equal((await request({...db,tls:'verify_ca'},null,'check')).database,db.database);
    await assert.rejects(request({...db,tls:'verify_identity'},null,'check'),/不匹配/);
  `],{env:{...process.env,NODE_EXTRA_CA_CERTS:process.env.TESTLAB_MYSQL_TEST_CA}});
});

test('real MySQL: a team database from an earlier build upgrades on sign-in', {skip:!config}, async t=>{
  const mysql=(await import('../team/node_modules/mysql2/promise.js')).default;
  // Reload the actual driver, not the source re-export when testing a signed package.
  const driver=new URL(root ? modulePath('mysql-driver.mjs') : '../team/desktop.mjs',import.meta.url);
  const {request}=await import(driver);
  const {ssl,...db}=privateDatabase();
  const conn=await mysql.createConnection({...db,ssl});
  const database='tl_upgrade_'+randomBytes(4).toString('hex');
  await conn.query('CREATE DATABASE '+database);
  t.after(async()=>{ try {await conn.query('DROP DATABASE IF EXISTS '+database);} finally {await conn.end();} });
  const target={host:db.host,port:db.port,user:db.user,password:db.password,database,tls:'disabled'};
  const password=randomBytes(12).toString('hex');
  await request(target,null,'login',{username:'admin',password});
  // Strip what earlier builds did not have.
  await conn.query(`ALTER TABLE ${database}.testlab_users DROP COLUMN is_admin, DROP COLUMN first_login_at`);
  await conn.query(`ALTER TABLE ${database}.testlab_suite_versions DROP COLUMN note`);
  // A restarted service loads the driver afresh.
  driver.searchParams.set('restart','1');
  const fresh=(await import(driver)).request;
  assert.notEqual(fresh,request);
  const session=await fresh(target,null,'login',{username:'admin',password});
  const verified=await fresh(target,{...session,project:'旧项目'},'verify');
  assert.equal(verified.admin,true);
  const [cols]=await conn.query(`SELECT COLUMN_NAME AS c FROM information_schema.columns WHERE TABLE_SCHEMA=? ORDER BY c`,[database]);
  for (const c of ['is_admin','first_login_at','note']) assert(cols.some(r=>r.c===c),c);
});
