// Run the three database regressions against a new loopback-only MySQL 8.4.
// No service installation, existing configuration or shared data directory.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import mysql from '../team/node_modules/mysql2/promise.js';

const [, , binary,plugin]=process.argv;
if(!binary||!plugin)throw Error('Usage: node script/check-mysql.mjs /path/to/bin/mysqld /path/to/staged-plugin');
const mysqld=realpathSync(binary);
const staged=realpathSync(plugin);
console.log('Driver:',realpathSync(join(staged,'dist/mysql-driver.mjs')));
console.log(execFileSync(mysqld,['--no-defaults','--version'],{encoding:'utf8'}).trim());
const host='127.0.0.1';
const listener=createServer();
listener.listen(0,host);
await once(listener,'listening');
const {port}=listener.address();
listener.close();
await once(listener,'close');
assert.ok(port>1023&&port!==3306);
const root=realpathSync(mkdtempSync(join(tmpdir(),'tl-db-')));
const data=join(root,'data'),init=join(root,'init.sql'),config=join(root,'db.json');
const windows=process.platform==='win32';
const args=['--no-defaults','--basedir='+dirname(dirname(mysqld)),'--datadir='+data,'--mysqlx=OFF',
  '--log-error='+join(root,'mysql.err'),'--pid-file='+join(root,'mysql.pid'),'--tmpdir='+root,
  '--secure-file-priv=NULL','--skip-log-bin','--bind-address='+host,'--port='+port,
  ...(windows?[]:['--socket='+join(root,'mysql.sock')])];
const db={host,port,user:'testlab',password:randomBytes(24).toString('hex'),database:'testlab_qa'};
let server,connection,stopped;
try {
  mkdirSync(data);
  execFileSync(mysqld,[...args,'--initialize-insecure'],{timeout:90000});
  const serverPublicKey=readFileSync(join(data,'public_key.pem'),'utf8');
  writeFileSync(init,[
    "ALTER USER 'root'@'localhost' ACCOUNT LOCK;",
    "CREATE USER 'testlab'@'127.0.0.1' IDENTIFIED BY '"+db.password+"';",
    "GRANT ALL ON *.* TO 'testlab'@'127.0.0.1';",
    'CREATE DATABASE testlab_qa;'
  ].join('\n')+'\n',{mode:0o600});
  server=spawn(mysqld,[...args,'--skip-name-resolve','--init-file='+init],{stdio:'ignore'});
  stopped=once(server,'close');
  await once(server,'spawn');
  for(let attempt=0;attempt<300&&!connection;attempt++){
    if(server.exitCode!==null)throw Error('Private mysqld failed to start');
    try { connection=await mysql.createConnection({...db,serverPublicKey,connectTimeout:1000}); }
    catch(error){ if(error.code!=='ECONNREFUSED')throw error; await pause(100); }
  }
  assert.ok(connection,'Private mysqld startup timed out');
  const [[identity]]=await connection.query('SELECT @@datadir AS path, @@port AS port');
  assert.equal(realpathSync(identity.path),data);
  assert.equal(identity.port,port);
  writeFileSync(config,JSON.stringify(db),{mode:0o600});
  const env={...process.env,DOLINA_NO_KEYCHAIN:'1',DOLINA_DATA_DIR:join(root,'profile'),
    TESTLAB_MYSQL_TEST_CONFIG:config,TESTLAB_MYSQL_TEST_CA:join(data,'ca.pem'),TESTLAB_STAGED_PLUGIN:staged};
  delete env.NODE_EXTRA_CA_CERTS;
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  execFileSync(process.execPath,['--test','test/mysql-team.test.mjs'],{
    cwd:resolve(dirname(fileURLToPath(import.meta.url)),'..'),env,stdio:'inherit',timeout:180000
  });
}finally{
  if(connection){
    await connection.query('SHUTDOWN').catch(()=>{});
    connection.destroy();
  }
  if(server?.pid){
    if(connection)await Promise.race([stopped,pause(10000,null,{ref:false})]);
    if(server.exitCode===null&&server.signalCode===null)server.kill();
    await stopped;
  }
  rmSync(root,{recursive:true,maxRetries:3});
}
