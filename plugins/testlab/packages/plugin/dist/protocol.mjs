import {storage,opened,policy} from './storage.mjs';
import {discoverNetwork,refreshPeer,status as networkStatus,configure as configureNetwork,queryNetwork,reportView} from './network.mjs';
import {catalog} from './catalog.mjs';
import {discover} from './discovery.mjs';
import {authoring,authoringPolicy,gettingStarted,purposes,briefReport} from './workflow.mjs';
import {appCheck,inventory,readiness} from './readiness.mjs';
import {categories,watermark,projectLessons,saveLesson,clearExperience} from './project-lessons.mjs';
import {guardTeam,mysqlAction} from './mysql-team.mjs';
import {reserveApi} from './write-guard.mjs';
import {isAbsolute, dirname, join, relative, resolve} from 'node:path';
import {realpathSync} from 'node:fs';
import manifest from '../dolina-plugin.json' with {type: 'json'};
import {dispatchJob} from './jobs.mjs';
import { createInterface } from 'node:readline';

import { deviceOptions,deviceAction,deleteSimulator,unregisterPhone } from './fleet.mjs';
import * as explore from './explore.mjs';
import {httpRequest} from './http.mjs';
import {environment,repair} from './environment.mjs';
import {prepareDevice} from './agent-device.mjs';
import { readWorkspace, readErrorCode, invalidateExperience } from './workspace.mjs';
import { initProject, prepareTeamDependencies } from './init.mjs';
import { doctor } from './devices.mjs';
import {startPreparation,preparationStatus,registeredSimulators} from './prepare.mjs';
import {detectXcodeTool} from './xcode-tools.mjs';
import {environmentSummary,accountFor,accountFile} from './http.mjs';
import {deviceVersion} from './agent-device.mjs';
import {toolchain,history} from './build-history.mjs';
import {installation} from './location.mjs';

const string = {type: 'string'};
const integer = {type: 'integer', minimum: 0};
const object = (properties, required = Object.keys(properties)) => ({type: 'object', properties, required, additionalProperties: false});
const buildInput=object({device:string,app:string,revision:string,scheme:string,retry:{type:'boolean'}},['device']);
const checks={type:'array',items:string,maxItems:64,uniqueItems:true};
const descriptors = [
  ['case_discover','在当前测试工程加载 Playwright 配置和声明以枚举动态用例，不会执行测试体。编写或核对用例数量时使用。',object({projects:{type:'array',items:string,minItems:1,maxItems:16,uniqueItems:true}})],
  ['app_prepare','在已登记 iOS 模拟器上启动系统、构建并校验安装。device 为模拟器 ID；app 是 sourceApps 项目名，不是 Bundle ID。默认按平台测试分支隔离构建，未指定时跟随 HEAD，不包含未提交改动。返回 next。',buildInput],
  ['iphone_prepare','按已授权的目标真机安装，缺少授权才问。使用工程现有签名配置构建并安装到已登记的 iPhone。device 为真机 UDID，默认使用平台测试分支，未指定时跟随 HEAD。',buildInput],
  ['app_prepare_status','查看应用准备阶段，按 next 等待。就绪后使用回执中的 Bundle ID 探索。',object({id:string,waitMs:{type:'integer',minimum:0,maximum:25000}},['id'])],
  ['app_prepare_cancel','取消当前会话的应用准备任务。',object({id:string})],
  ['workspace_snapshot', '用 section=overview 查看首页 catalog。正式交付时同时传 catalogKey 和 runId 核实同一入口和验收范围。', object({catalogKey:string,runId:string,refresh:{type:'boolean'},section:{enum:['open','overview','devices','deviceStatus','experience','cases']}},[])],
  ['network_status','读取指定设备的代理状态，连接检查不代表 App 一定使用代理。',object({platform:string,id:string,discover:{type:'boolean'}},['platform','id'])],
  ['network_list','查看本次运行的设备网络摘要，按请求发起时间关联，不能仅凭时间判定因果。每页 50 条。',object({runId:string,caseId:string,stepId:string,attempt:integer,offset:integer},['runId'])],
  ['network_detail','查看本项目本次运行中的一条脱敏网络记录。',object({runId:string,id:string})],
  ['network_configure','仅允许在指定设备的菜单中手动启动或停止本机代理。',object({action:{enum:['start','stop']},platform:string,id:string,bind:string,peer:string,domains:string},['action','platform','id'])],
  ['device_options','列出可登记设备和可创建的模拟器配置。',object({})],
  ['storage_status','查看当前项目的本地保留设置和清理预览。',object({})],
  ['storage_manage','设置本机保留期限、标记保留或确认清理已预览的到期记录。',object({action:{enum:['save','pin','clean']},runId:string,keep:{type:'boolean'},token:string,days:object({debug:integer,regression:integer,files:integer})},['action'])],
  ['experience_clear','用户确认后删除指定经验或清空当前工作副本的经验。',object({token:string,id:string},['token'])],
  ['app_check','按 Bundle ID 或包名检查已登记设备的安装状态。不会启动、安装或验证版本。',object({platform:{enum:['ios','android']},app:string,device:string},['platform','app'])],
  ['device_unregister','仅限用户在设备页确认后移除当前项目的真机登记，保留手机数据及历史报告。',object({platform:{enum:['ios','android']},id:string})],
  ['simulator_delete','仅限用户在设备页确认后删除 Test Lab 创建的 iOS 模拟器。',object({id:string})],
  ['device_manage','登记设备、创建或启动模拟器、安装应用（传绝对路径 path）或重置受管模拟器。启动用 start。',object({action:{enum:['register','create','start','install','reset','preview']},platform:{enum:['ios','android']},id:string,path:string},['action','platform','id'])],
  ['device_list', '仅在用户要求查设备或准备实际操作时使用，草稿不调用。列出 iOS 和 Android 真机、模拟器及连接状态。登记、检查和运行使用 id。Android 模拟器的 id 是 AVD 名称，serial 是当前连接的临时串号。', object({})],
  ['doctor', '检查运行工具版本和缺失项。只写草稿时用 project_inspect({draft:true}) 即可。', object({})],
  ['agent_device_prepare', '在插件数据目录安装和校验 agent-device，探索与回归共用。若返回 running，稍后调用 doctor 查看进度。', object({})],
  ['project_init', '空目录生成测试工程。已取回团队套件时传入审阅过的版本 digest，只安装依赖，不覆盖已有文件，不执行测试。', object({digest:string},[])],
  ['source_target','用户明确说出安装分支、测试分支或按某分支测试时，按实际存在该分支的平台调用。按当前项目和平台记住分支，不切换本地工作区。branch 为分支名或远端跟踪名，HEAD 恢复跟随本地。找不到分支时报告缺口，不能回退到 master。成功后复查 project_inspect。',object({platform:{enum:['ios','android']},branch:string})],
  ['source_bind', '保存用户在项目卡片上选的业务源码目录，或某个平台用哪个目录构建。只能由用户点击触发。', object({directory:string,platform:{enum:['ios','android']}},['directory'])],
  ['helper_extract','仅在授权编写的测试工程内使用。传 preflight.reuse.matches 中的方法 helper 和 extract.key，将完全相同且无外部依赖的函数移到共享文件并改原调用。先核对文件范围，完成后复测受影响用例。',object({helper:string,key:string})],
  ['project_inspect', '仅在检查现状或有具体任务时调用。关联项目询问当前能否写、跑或支持测试时传 draft:true 和 readiness:true，一次返回项目、工具、环境、设备和团队状态，不要求用户确认。涉及实际工程时按 platformStatus、platforms 和 directories 核对相关目标。源码缺失或歧义只影响依赖该源码的工作，已装应用可独立验证。先看 preflight.gettingStarted。源码查询优先按 targets 中各平台的 ref 和 commit，缺省跟随本地，issue 未解决前不要退回本地。只看编写条件时传 draft:true，不能把 draft 检查当成环境检查。识别与工程文件不符时先核实模块及配置，不以未识别断定工程不存在。按 preflight.readiness 核实所需测试途径和缺口。识别发起对话的项目：每个目录的 Git 仓库、分支、提交、标签和 iOS、Android 工程，测试代码位置和已记住的选择。结果会以项目卡片显示给用户。编写前检查。按目标传 lessons.query 自动推荐 preflight.reuse 中的方法。可传 reuse.helper 看依赖、调用处和受影响用例，reuse.query 搜索，reuse.offset 翻页。具体编写、接手或排障时首次检查就传目标名称 lessons.query 或确切 lessons.caseId，可和 draft:true 同传。用已知平台与环境筛选，核实适用条件后复用 preflight.lessons，recheck 须先复验。', object({draft:{type:'boolean'},readiness:{type:'boolean'},reuse:object({query:string,helper:string,offset:integer,platform:string,environment:string,app:string,revision:string},[]),lessons:object({query:string,caseId:string,platform:string,environment:string,app:string,revision:string,category:{enum:categories}},[])},[])],
  ['project_list', '列出 Test Lab 记住的项目。', object({})],
  ['project_forget', '忘记一个项目的源码目录和平台选择，运行记录保留。只能由用户点击触发。', object({root:string})],
  ['team_bind','连接团队、成员管理、更新和发布。只能由用户在测试页操作，不能由对话发起。',object({
    op:{enum:['check','login','local','members','createUser','resetPassword','removeUser','update','publish']},
    connection:string,host:string,port:integer,user:string,password:string,project:string,username:string,note:string,
  },['op'])],
  ['team_status','读取当前项目连接的团队、你的账号、团队最新版本、本机还没发布的改动。',object({})],
  ['team_history','查看本项目的团队版本、发布者和说明，游标为上页最后一个版本号。',object({before:integer},[])],
  ['team_preview','查看指定团队版本的文件清单，指定 file 则返回该文件源码，均不执行。',object({version:integer,file:string},['version'])],
  ['team_reports','团队最近的运行，游标为上页最后一条的 seq。',object({before:integer},[])],
  ['team_report','查看团队运行的结构化断言、步骤、版本与诊断摘要。',object({runId:string})],
  ['run_start', '编写、排错、试跑一律 debug。用户要求正式运行才传 regression。必验项分为各端都要的 requiredChecks 和各端独有的 requiredChecksByProject。优先用 select.step 指定 debugStep 的 ID 复用现场单步验证，独立用例用 select.caseTag（不含 @）或 select.grep。单步只用 debug，涉及写入用独立的 withTestData 和本次 writeScope。运行用例条目时传 catalogKey、environment、purpose、projects、设备和 appId，涉及已授权的测试账号变更时加 writeScope。筛选、必验项和重试取自条目，不要再传 flow、select 或 requiredChecks。flow 只用于团队编排。已装应用用 appId 或按端 appIds。已授权的增删改与清理使用 writeScope。新写入可传本次可用别名 accountPool 自动分配，或按平台传 accountTags，单账号用 accountTag。dataTags 标记共享数据。各端账号和数据摘要均独立时自动并行，否则核实设备、账号和数据独立后才传 independentDevices:true，冲突时传 false。接口项目可用 apiAccount 指定独立本机别名。恢复失败后单平台指定原运行 recoverRunId 配合 lab.recoverTestData 清理并复核，仅核对用 verifyRunId。进度自动更新到运行卡。需要最终结果时按回执的 nextForResult 调用；同一请求 ID 和参数只启动一次。', object({
    purpose:{enum:purposes}, requiredChecks:checks,requiredChecksByProject:{type:'object',additionalProperties:checks},
    skipCapture:{type:'boolean'},androidDevice:string,appIds:object({ios:string,android:string},[]),catalogKey:string,
    independentDevices:{type:'boolean'},apiAccount:string,
    writeScope:object({accountTag:string,accountPool:{type:'array',items:string,minItems:1,maxItems:32,uniqueItems:true},
      accountTags:object({ios:string,android:string},[]),dataTags:object({ios:string,android:string},[]),verifyRunId:string,recoverRunId:string,projects:{type:'array',items:{enum:['android','ios']},minItems:1,uniqueItems:true}},['projects']),
    flow:string, requestId: string, projects: {type: 'array', items: string, minItems: 1}, environment: string, iosDevice:string,appId:string,
    source: object({app:string,revision:string},['app']), select: object({grep: string, step:string, caseTag:string}, []), repeat: {...integer, minimum: 1, maximum: 100}, retries: {...integer, maximum: 10},
  }, ['requestId', 'projects', 'environment'])],
  ['run_status', '等待最终结果时沿用启动回执中的参数。先推进独立工作，再用 completion 等待宿主通知，省略 waitMs，勿反复轮询。人工步骤会提前返回。收到 userAnswer 先核实或排查，暂停时先协助用户，准备恢复时再查状态。仅在需要消费逐条事件时使用 afterSeq。', object({runId: string, waitFor:{enum:['completion','events','progress']}, afterSeq: integer, waitMs: {...integer, maximum: 30000}}, ['runId'])],
  ['runtime_configure','选择本项目的运行能否在 Dolina 退出后继续。',object({background:{type:'boolean'}})],
  ['environment_check','检查运行环境及后台修复状态。写草稿无需调用。',object({})],
  ['environment_repair','安装 agent-device 或 Android 系统镜像。',object({id:string,action:string})],
  ['artifact_purge','删除已结束运行的附件并保留结构化报告。',object({runId:string})],
  ['artifact_get','按运行和附件 ID 读取步骤截图或日志。',object({runId:string,id:string})],
  ['project_lesson_save','同一测试先失败、修复后正式复验通过，传 failedRunId 和 runId 更新可复用做法。首次直接通过的独特做法须有 fullRegression、命名断言，传 runId、caseId 和 issueKey，省略 failedRunId。相同问题沿用 issueKey，已有公共方法用 helper 指向相对路径#方法名。不得含凭据或命令。',object({failedRunId:string,runId:string,caseId:string,issueKey:string,helper:string,problem:string,solution:string,category:{enum:categories}},['runId','problem','solution'])],
  ['diagnosis_delete','用户在运行报告中确认删除单条 Agent 诊断。',object({runId:string,id:string})],
  ['diagnosis_save','保存本次对话对运行的诊断，分别记录已验证、推断和缺少的证据。',object({
    runId:string, caseId:string, category:{enum:['product','test','environment','data','flaky','unknown']},
    ...Object.fromEntries(['verified','inferred','missing'].map(key=>[key,{type:'array',maxItems:12,items:{type:'string',minLength:1,maxLength:1000}}])),
  },['runId','category','verified'])],
  ['run_report', '先传 brief:true 看逐平台验收和缺口，需详细证据再省略。acceptance.fullRegression 只覆盖声明的断言，missingChecks 列出遗漏，unresolved 表示恢复未确认。按 acceptance 和 verification 核对本次所选范围，另查原要求中未覆盖的场景。', object({runId:string,brief:{type:'boolean'},card:{type:'boolean'},historyOnly:{type:'boolean'}},['runId'])],
  ['run_list', '查看本项目最近 100 次运行，可按用途筛选。探索记录单独通过 explore_status 查看。', object({purpose:{enum:purposes}},[])],
  ['explore_start','在已登记设备的已安装 App 上开始探索。',object({platform:string,device:string,app:string,activity:string,budget:object({maxMinutes:integer,maxActions:integer},[])},['platform','device','app'])],
  ['explore_status','查看保存的探索轨迹、截图和租约。',object({sessionId:string,frameId:string},['sessionId'])],
  ['explore_act','读取快照或操作设备。tap、type、clear 传当前 snapshotId 和 ref。scroll 传 direction（up、down、left、right）翻动页面，back 执行系统返回，二者不需要 ref。',object({sessionId:string,action:{enum:['snapshot','tap','type','clear','scroll','back']},snapshotId:string,ref:string,text:string,direction:{enum:['up','down','left','right']}},['sessionId','action'])],
  ['explore_control','延长租约或结束探索。结束时可记录实际观察到的疑点。',object({
    sessionId:string,
    action:{enum:['end','extend']},
    findings:{type:'array',maxItems:16,items:{type:'string',minLength:1,maxLength:512}},
  },['sessionId','action'])],
  ['explore_export','将轨迹导出为 TypeScript 代码草稿。',object({sessionId:string})],
  ['http_request','向已配置的环境发送 GET 或 HEAD 请求。authenticated=true 时可用 account 选择同环境本机别名。',object({environment:string,path:string,account:string,authenticated:{type:'boolean'},method:{type:'string',enum:['GET','HEAD']}},['environment','path'])],
  ['http_mutate','向已配置的测试环境提交合成数据，在已有授权内执行，authenticated=true 时可用 account 选择本机别名。禁止传密码或令牌。',object({environment:string,path:string,account:string,authenticated:{type:'boolean'},method:{enum:['POST','PUT','PATCH','DELETE']},body:{type:'object'}},['environment','path','method'])],
  ['run_retry','重跑所选运行的失败用例或中断的运行。',object({runId:string,requestId:string,skipCapture:{type:'boolean'}},['runId','requestId'])],
  ['run_cancel', '停止正在进行的测试，保留已收集的结果。', object({runId: string})],
].map(([name, description, inputSchema]) => {
  const category = manifest.contributes.tools.testlab[name]?.category;
  if (!category) throw Error(`清单缺少工具类别 ${name}`);
  return {name, description, inputSchema, annotations: {...((category==='destructive'||name==='http_mutate') && {destructiveHint:true}),readOnlyHint: category === 'read', dolina: {category,...(name==='run_status' && {userInput:true,completionWait:true})}}};
});

// Re-evaluate on each tools/list, including the host’s post-approval check.
// Only report a selector. The reviewed manifest owns both directory and file.
function projectTools(service) {
  const dir = manifest.contributes.tools.testlab.http_request.target.subdirectory;
  const tests = service.tests;
  let root = 'unavailable';
  if (service.project) root = tests === service.project ? 'project'
    : tests === join(service.project, dir) ? 'subdirectory' : 'unavailable';
  let directory;
  if (root === 'unavailable' && service.team && tests === service.team.directory && process.env.DOLINA_DATA_DIR) {
    try {
      const profile = realpathSync(process.env.DOLINA_DATA_DIR);
      const path = relative(profile, resolve(tests)).replaceAll('\\', '/');
      if (path && !isAbsolute(path) && path !== '..' && !path.startsWith('../') && path.startsWith('testlab/')) {
        root = 'plugin-data';
        directory = path;
      }
    } catch {}
  }
  return descriptors.map(tool => ['http_request','http_mutate'].includes(tool.name)
    ? {...tool, _meta: {'dolina/environmentRoot': root, ...(directory && {'dolina/environmentDirectory': directory})}} : tool);
}

export function serveClient(socket, service, admission) {
  function team() {
    if (!service.team) throw Error('此项目未启用团队共享');
    return service.team;
  }
  const handlers = {
    case_discover:args=>discover(service,args),
    network_status:(args,_s,_b,_g,_h,_p,desktop)=>desktop&&args.discover===true?discoverNetwork(service,args):networkStatus(service,args),
    network_configure:(args,_s,_b,gesture)=>configureNetwork(service,args,gesture),
    network_list:args=>queryNetwork(service,args),network_detail:args=>queryNetwork(service,args,true),
    team_bind:(args,_source,_binding,gesture)=>{
      if (gesture !== true) throw Error('请在 Test Lab 的测试页操作团队');
      return mysqlAction(service,args);
    },
    team_status:async()=>({...await service.teamStatus(),workspaceSections:true}),
    team_history:args=>team().browse('history',args), team_preview:args=>team().preview(args),
    team_reports:args=>team().browse('reports',args), team_report:args=>team().browse('readReport',args),
    explore_start:(args,source)=>explore.start(service,args,source),explore_status:args=>explore.status(service,args),explore_export:args=>explore.draft(service,args),
    explore_act:(args,source)=>{if(!['snapshot','tap','type','clear','scroll','back'].includes(args.action))throw Error('无效的探索动作');return explore.manage(service,args,source);},
    explore_control:(args,source,_binding,gesture)=>{if(!['end','extend'].includes(args.action))throw Error('无效的租约操作');return explore.manage(service,args,source,gesture===true);},
    storage_status:()=>storage(service),
    storage_manage:(args,_s,_b,gesture)=>storage(service,args,gesture),
    experience_clear:({token,id},_s,_b,gesture)=>clearExperience(service,token,gesture,id),
    app_check:(args,source)=>appCheck(service,args,source),
    device_unregister:(args,_source,_binding,gesture)=>unregisterPhone(service,args,gesture),
    simulator_delete:({id},_source,_binding,gesture)=>deleteSimulator(service,id,gesture),
    device_options:()=>deviceOptions(service), device_manage:(args,_source,_binding,gesture)=>deviceAction(service,args,gesture),
    doctor:()=>doctor(service), device_list:()=>(service.inventory??inventory)(),
    agent_device_prepare:()=>prepareDevice(service),
    project_init:args=>{
      if (args.digest !== undefined || service.team?.current.version) return prepareTeamDependencies(team(),args.digest);
      service.team?.auth();
      return initProject(service.tests);
    },
    runtime_configure:args=>service.configure(args),environment_check:()=>environment(service),environment_repair:(args,_s,_b,gesture)=>repair(service,args,gesture===true),
    app_prepare:(args,owner,_b,_g,_h,project)=>startPreparation(service,{...args,physical:false},owner,project),
    iphone_prepare:(args,owner,_b,_g,_h,project)=>startPreparation(service,{...args,physical:true},owner,project),
    app_prepare_status:(args,owner)=>preparationStatus(service,args,owner),
    app_prepare_cancel:(args,owner)=>preparationStatus(service,args,owner,true),
    http_request:(args,_source,binding)=>{
      if(!['GET','HEAD'].includes(args.method??'GET'))throw Error('此工具只接受 GET 或 HEAD');
      return httpRequest(service.tests,args,binding,accountFor(service,args.environment,undefined,args.account));
    },
    http_mutate:async(args,_source,binding)=>{
      if(!binding||!['POST','PUT','PATCH','DELETE'].includes(args.method))throw Error('需要审批有效的写入请求');
      const profile=accountFor(service,args.environment,undefined,args.account);
      const release=args.authenticated&&profile?reserveApi(dirname(service.dir),profile):undefined;
      try {return await httpRequest(service.tests,args,binding,profile);}
      finally {release?.();}
    },
    artifact_purge: args => service.purge(args.runId),
    artifact_get: args => service.artifact(args.runId,args.id),
    source_target: (args,_source,_binding,_gesture,_host,project) => service.setTarget(args,project),
    source_bind: (args, _source, _binding, gesture, _host, project) => {
      if (gesture !== true) throw Error('请让用户在对话里的项目卡片上选择目录');
      return service.bindSource(args, project);
    },
    helper_extract: async (args,source)=>{
      if(!source)throw Error('请在当前工程会话中提取公共测试方法');
      const {tests,team}=service;
      const {extract}=await import('./code-index.mjs');
      await guardTeam(service);
      if(tests!==service.tests||team?.scope!==service.team?.scope)throw Error('REUSE_CHANGED · 测试工程已切换');
      return extract(service,args);
    },
    project_inspect: async (args, _source, _binding, _gesture, _host, project) => {
      const info=service.inspect(true,project);
      const files=authoring(info.tests);
      let reuse;
      if((args.reuse||args.lessons?.query||args.lessons?.caseId)&&info.tests===service.tests) {
        const {lookup}=await import('./code-index.mjs');
        await guardTeam(service);
        try {
          if(info.tests!==service.tests)throw Error('REUSE_CHANGED · 测试工程已切换');
          reuse=lookup(service,{...args.lessons,...args.reuse,...(args.reuse&&{caseId:undefined}),after:watermark(service)});
        } catch(error) {
          if(error.code!=='ENOENT')throw error;
          reuse={methods:0,matches:[],total:0};
        }
      }
      const writing={...projectLessons(service,args.lessons,{targeted:true}),authoring:files,
        gettingStarted:gettingStarted(info,files),
        authoringPolicy,...(reuse&&{reuse}),
        ...(args.lessons?.query && {selections:catalog(service).catalog.filter(item=>item.title.includes(args.lessons.query)).slice(0,8)})};
      const complete=args.readiness===true || args.draft!==true;
      if(args.draft===true && !complete) return {...info,preflight:{...writing,
        scope:'draft',next:'只查能否开写就回答结论和下一步。用户要草稿时按其范围给前提、步骤和预期，注明未实测。按需给代码，无需查设备或安装依赖。'}};
      const ios=info.platforms?.ios||info.sourceRepository?.origin==='selected';
      const [environments,tool,simulators,runtime,tooling,devices]=await Promise.all([
        environmentSummary(info.tests,service),
        ios?detectXcodeTool(service):null,
        ios?registeredSimulators(service):[],
        complete?environment(service):null,
        complete?doctor(service):null,
        complete?(service.inventory??inventory)():null
      ]);
      const setup=info.state!=='ready';
      const source=info.directories?.find(d=>d.directory===info.platforms?.ios?.directory && d.repository)??info.sourceRepository;
      const builds=ios&&source?.head?history(service,source.repository,info.targets.ios?.commit ?? source.head,toolchain()):[];
      const android=info.directories?.find(d=>d.directory===info.platforms?.android?.directory && d.repository)??info.sourceRepository;
      if(android?.head)builds.push(...history(service,android.repository,info.targets.android?.commit ?? android.head,process.platform));
      const knownIssues=builds.filter(b=>b.code!=='installed');
      const verifiedBuilds=builds.filter(b=>b.code==='installed');
      const preflight={...writing,knownIssues,verifiedBuilds,
        runner:setup?'setup_required':'ready',agentDevice:deviceVersion(service)?'installed':'missing',
        environments,simulators,accountFile:accountFile(service),
        ...(complete&&{readinessCheck:{runtime,tooling,devices,team:info.team??null}}),
        ...(ios && {xcodeBuildMCP:tool?{state:'available',version:tool.version,origin:tool.origin}:
          {state:'optional',fallback:'xcodebuild',prompt:'可在设置 → 插件 → Test Lab → 环境检查中安装 XcodeBuildMCP，跳过也可继续。'}}),
        ...(ios&&{onExplore:'先用 app_check 查询已安装的目标应用，指定版本按构建回执核对。沿用用户已选真机，未选定才问。构建失败后核对诊断并尝试安全替代方案。'})
      };
      preflight.readiness=readiness(service,preflight);
      return {...info,preflight};
    },
    project_list: () => service.remembered(),
    project_forget: (args, _source, _binding, gesture) => {
      if (gesture !== true) throw Error('请在插件设置里忘记项目');
      return service.forget(args.root);
    },
    run_list: ({purpose}) => service.list(purpose), run_start: (args, source,_b,_g,host,project) => service.start({purpose:source&&_g!==true?'debug':'regression',...args}, undefined, source,host,project,undefined,undefined,undefined,_g===true),
    project_lesson_save: args=>saveLesson(service,args),
    diagnosis_delete: (args,_source,_binding,gesture) => service.deleteDiagnosis(args,gesture),
    diagnosis_save: (args,source) => service.saveDiagnosis(args,source),
    run_report: (args,_s,_b,_g,_h,_p,desktop) => {
      if(desktop&&args.historyOnly===true){
        return {history:service.debugHistory(args.runId,true),retention:policy(service).debug};
      }
      const report=service.report(args.runId);
      if(args.brief)return briefReport(report);
      if(desktop&&report.run.purpose==='debug'&&service.debugHistory) {
        report.history=service.debugHistory(args.runId);
        report.retention=policy(service).debug;
      }
      // Conversation cards only need step titles, outcome and artifact identifiers.
      // Never put request payloads, device trees or the full notebook in a scroll cache.
      if(desktop&&args.card===true){
        const {run,history,retention,summary,planned,plannedByProject,errors,cases}=report;
        return {run,history,retention,summary,planned,plannedByProject,errors:errors.slice(0,1),cases:cases.map(item=>({
          ...item,attempts:item.attempts.map(a=>({
            durationMs:a.durationMs,error:a.error,artifacts:a.artifacts,observations:[],
            checks:a.checks.filter(c=>JSON.stringify(c.actual)!==JSON.stringify(c.expected)).slice(0,1),
            steps:a.steps.map(step=>({...step,evidence:step.evidence?.map(e=>e.kind==='check'?e:{kind:e.kind,data:{label:e.data?.label}})}))
          }))
        }))};
      }
      return reportView(report,desktop);
    },
    run_retry:(args, source,_b,_g,host)=>service.retry(args, source,host,_g===true), run_cancel: args => service.cancel(args.runId),
  };
  const input = createInterface({input: socket, terminal: false, crlfDelay: Infinity});
  const send = body => socket.write(JSON.stringify({jsonrpc: '2.0', ...body}) + '\n');
  let ready = false;
  input.on('line', async line => {
    let frame;
    try { frame = JSON.parse(line); } catch { return send({id: null, error: {code: -32700, message: 'Invalid JSON'}}); }
    if (!frame || frame.jsonrpc !== '2.0' || typeof frame.method !== 'string') return send({id: null, error: {code: -32600, message: 'Invalid request'}});
    const {id, method, params = {}} = frame;
    if (id === undefined) return;
    // Local relay check only. No initialization, authorization or daemon control.
    if (method==='testlab/matchesInstallation') return send({id,result:params?.installation===installation});
    const request=method==='tools/call' || method.startsWith('jobs.');
    let release, readOnly=false;
    try {
      if (request) release=admission?.(method,params.name,params.arguments?.action);
      if (method === 'initialize') {
        ready = true;
        return send({id, result: {protocolVersion: '2025-03-26', capabilities: {tools: {}}, serverInfo: {name: 'testlab', version: manifest.version}}});
      }
      if (ready && method.startsWith('jobs.')) {
        try { await guardTeam(service); return send({id,result:await dispatchJob(service, method.slice(5), params)}); }
        catch (error) { return send({id,error:{code:-32001,message:error.message}}); }
      }
      if (!['ping', 'tools/list', 'tools/call'].includes(method)) {
        return send({id, error: {code: -32601, message: 'Method not found'}});
      }
      if (!ready) return send({id, error: {code: -32002, message: 'Server not initialized'}});
      if (method === 'ping') return send({id, result: {}});
      if (method === 'tools/list') return send({id, result: {tools: projectTools(service)}});
      const descriptor = descriptors.find(t => t.name === params.name);
      const args = params.arguments ?? {};
      if (!descriptor || !args || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).some(k => !Object.hasOwn(descriptor.inputSchema.properties, k)) ||
          descriptor.inputSchema.required.some(k => !Object.hasOwn(args, k))) throw Error('Invalid tool arguments');
      readOnly=descriptor.annotations.readOnlyHint;
      const meta = params._meta ?? {};
      // readWorkspace verifies the session on every attempt, including the first.
      if (!(params.name==='network_configure'&&args.action==='stop') && !['workspace_snapshot','team_status','team_bind','project_list','environment_check','runtime_configure','doctor','run_cancel'].includes(params.name))
        await guardTeam(service);
      if (service.paths && args.runId && typeof args.runId==='string') {
        const run=service.db.prepare('SELECT params FROM runs WHERE id=?').get(args.runId);
        if (run && JSON.parse(run.params).team?.scope !== service.team?.scope) throw Error('RUN_NOT_FOUND');
      }
      if (params.name==='run_status') {
        const source=meta['dolina/sourceConversation'], context=meta['dolina/userInput'];
        const budget=meta['dolina/completionWaitMs'];
        const follow=args.waitFor==='completion' && args.waitMs===undefined && !context?.probe &&
          Number.isInteger(budget) && budget>0 && budget<=30000 && !!source &&
          service.db.prepare('SELECT conversation FROM run_origins WHERE run=?').get(args.runId)?.conversation===source;
        const {value,input}=await service.interactiveStatus(follow?{...args,waitMs:budget}:args,source,context);
        const pending=follow && !input && !value.userWait && ['queued','running','building'].includes(value.state);
        return send({id,result:{content:[{type:'text',text:JSON.stringify(value)}],
          ...(input ? {_meta:{'dolina/userInput':input}} : pending && {_meta:{'dolina/pending':true}})}});
      }
      if(meta['dolina/userGesture']===true && ['run_start','run_retry'].includes(params.name) && service.network)
        await refreshPeer(service,args);
      if(service.db && params.name==='workspace_snapshot')opened(service);
      const value = params.name==='workspace_snapshot'
        ? await readWorkspace(service,args,meta['dolina/managedRead']===true)
        : await handlers[params.name](args, meta["dolina/sourceConversation"], meta["dolina/environmentDigest"], meta["dolina/userGesture"], meta["dolina/hostProcess"], meta["dolina/project"], meta["dolina/managedRead"]===true);
      if(params.name==='project_lesson_save'||params.name==='experience_clear')invalidateExperience(service);
      // Only the desktop page may browse the whole local notebook.
      // Agents use project_inspect with task terms, even after a UI cache hit.
      if(params.name==='workspace_snapshot' && meta['dolina/managedRead']!==true) {
        delete value.experience;
        delete value.hasExperience;
      }
      // Let the Agent see the same screen preview the card shows, on every page.
      const screen=['explore_start','explore_act'].includes(params.name) && value?.sessionId && explore.screenPreview(value.sessionId);
      send({id, result: {content: [{type: 'text', text: JSON.stringify(value)},
        ...(screen?[{type:'image',mimeType:'image/jpeg',data:screen}]:[])]}});
    } catch (error) {
      const code=readOnly && readErrorCode(error);
      send({id, result: {isError: true, ...(code && {_meta:{'dolina/readError':code}}),
        content: [{type: 'text', text: error.message}]}});
    } finally { release?.(); }
  });
}
