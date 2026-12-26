import {execFileSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

// The Android kit uses execFile directly. A .cmd wrapper would need a
// shell on Windows. Compile a native, serial-bound probe in the temporary
// SDK so all three platforms run the same parser without a system adb.
export function stageAdb(sdk,serial,app,log='') {
  const tools=join(sdk,'platform-tools');
  mkdirSync(tools,{recursive:true});
  const stub=join(tools,process.platform==='win32'?'adb.exe':'adb');
  const source=fileURLToPath(new URL('./testlab_qa_adb.rs',import.meta.url));
  execFileSync('rustc',['--edition=2024',source,'-o',stub],{
    cwd:tools,timeout:60000,windowsHide:true,
    env:{...process.env,TESTLAB_QA_SERIAL:serial,TESTLAB_QA_APP:app,TESTLAB_QA_LOG:log}
  });
  return stub;
}
