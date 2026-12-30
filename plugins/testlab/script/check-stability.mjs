// Developer-only, offline preflight for a local five-round Android batch.
// node script/check-stability.mjs < plan.json
// Never echo inputs, account records, paths, or errors from inspected files.
import {existsSync} from 'node:fs';
import {location} from '../packages/plugin/dist/location.mjs';
import {mysqlIdentity} from '../packages/plugin/dist/mysql-team.mjs';
import {configNames,testsDirectory} from '../packages/plugin/dist/source-config.mjs';
import {readSuite} from '../packages/plugin/dist/team-files.mjs';
import {targetOptions} from '../packages/plugin/dist/run-targets.mjs';
import {validateTrip} from '../packages/plugin/dist/unattended.mjs';
import {accountFile,accountSequence,readEnvironments} from '../packages/plugin/dist/http.mjs';

async function readPlan(){
  const parts=[];
  let bytes=0;
  for await(const chunk of process.stdin){
    bytes+=chunk.length;
    if(bytes>16384)throw Error();
    parts.push(chunk);
  }
  const plan=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)));
  const fields=['project','flowId','environment','androidDevice','appId'];
  const text=s=>typeof s==='string'&&!!s&&s.trim()===s&&!/[\x00-\x1f\x7f]/.test(s);
  if(!fields.every(k=>text(plan[k]))||plan.environment.length>128||
     !Array.isArray(plan.accountSequence)||!plan.accountSequence.every(text)||
     Object.keys(plan).length!==fields.length+1)throw Error();
  targetOptions({mobile:['android'],androidDevice:plan.androidDevice,appId:plan.appId});
  return plan;
}

function checkFlow({tests},{flowId,androidDevice,appId},gaps){
  let suite;
  try {suite=readSuite(tests,{complete:true});}
  catch {gaps.push('无法完整读取测试工程，请核对套件文件范围、用例和流程清单');return;}
  if(!suite.files.some(file=>configNames.includes(file.path)&&file.content.trim()))
    gaps.push('缺少 Playwright 配置');
  const flow=suite.flows.find(f=>f.id===flowId);
  if(!flow){gaps.push('未找到指定的已保存流程');return;}
  try {
    // Check only the declaration. The runtime must supply and verify the
    // catalog, conversation and write binding independently at run_start.
    const pending=Symbol('runtime');
    validateTrip({repeat:1,...flow,androidDevice,appId,unattended:true,
      catalogKey:pending,writeBinding:pending},pending);
    const count=(flow.requiredChecks?.length??0)+(flow.requiredChecksByProject?.android?.length??0);
    if(count<6||count>63)gaps.push('混合基线至少需要两组，单轮最多支持二十一组');
  } catch {
    gaps.push('流程须完整限定 Android、单次执行、零重试，合并后的必验项须每组三项且不重名');
  }
}

async function checkAccounts(service,plan,gaps){
  const {environment,accountSequence:names,androidDevice,appId}=plan;
  const present=existsSync(accountFile(service));
  if(!present)gaps.push('缺少当前本机工程的私有账号文件');
  const distinct=names.length===3&&new Set(names).size===3;
  if(!distinct)
    gaps.push('需要按混合、全空、全非空顺序指定三个不同的账号别名');
  try {
    const entries=await readEnvironments(service.tests);
    if(!entries||typeof entries!=='object'||Array.isArray(entries)||
       (Object.keys(entries).length&&!Object.hasOwn(entries,environment)))throw Error();
  } catch {gaps.push('请核对测试环境清单，纯移动工程可使用空对象');return;}
  if(!present||!distinct)return;
  try {
    // A single call validates all three entries. Never retain its private result.
    accountSequence(service,environment,names,1,androidDevice,appId);
  } catch {
    gaps.push('请核对私有文件权限、测试环境和设备绑定、版本与渠道、三个独立身份及登录许可');
  }
}

async function inspect(plan){
  let service;
  try {
    const paths=location(plan.project);
    if(mysqlIdentity(paths))return ['自动换号仅支持本机非团队工程'];
    service={...paths,tests:testsDirectory(paths.project)};
  } catch {return ['无法确认本机工程、团队状态或测试目录'];}
  const gaps=[];
  checkFlow(service,plan,gaps);
  await checkAccounts(service,plan,gaps);
  return gaps;
}

const pending=[
  '核实同一台已登记的 Android 真机、实际测试渠道、安装版本和构建号',
  '核实起始登录、三个账号的真实基线及项目换号能力，第三个账号每组至少有两个不同的合格候选',
  '同一会话内核实换号、测试写入和换回授权，保持工程、服务和运行配置一致',
  '由 Dolina 自主完成五轮，逐轮核实业务断言、原数据、原登录、设备释放及交付回执'
];
try {
  const plan=await readPlan();
  const gaps=await inspect(plan);
  console.log(JSON.stringify({status:gaps.length?'blocked':'pending',gaps,pending}));
  process.exitCode=gaps.length?1:0;
} catch {
  console.log(JSON.stringify({status:'invalid',gaps:['请从标准输入提供有效的本地批次计划'],pending:[]}));
  process.exitCode=2;
}
