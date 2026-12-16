import manifest from '../dolina-plugin.json' with {type: 'json'};
import {dispatchJob} from './jobs.mjs';
import { createInterface } from 'node:readline';

import { deviceOptions,deviceAction } from './fleet.mjs';
import * as explore from './explore.mjs';
import {httpRequest} from './http.mjs';
import {environment,repair} from './environment.mjs';
import {prepareDevice} from './agent-device.mjs';
import { workspace } from './workspace.mjs';
import { initProject, prepareTeamDependencies } from './init.mjs';
import { deviceList, doctor } from './devices.mjs';

const string = {type: 'string'};
const integer = {type: 'integer', minimum: 0};
const object = (properties, required = Object.keys(properties)) => ({type: 'object', properties, required, additionalProperties: false});
const descriptors = [
  ['workspace_snapshot', '读取工作区的运行统计、规则矩阵和设备状态。', object({refresh:{type:'boolean'}},[])],
  ['device_options','列出可登记设备和可创建的模拟器配置。',object({})],
  ['device_manage','登记设备、创建模拟器、安装构建或重置受管模拟器。',object({action:string,platform:string,id:string,path:string},['action','platform','id'])],
  ['device_list', '列出本机可用的 iOS 模拟器及已连接的 Android 设备。', object({})],
  ['doctor', '读取当前环境的工具版本及缺失项。', object({})],
  ['agent_device_prepare', '在插件数据目录安装和校验 agent-device，探索与回归共用。若返回 running，稍后调用 doctor 查看进度。', object({})],
  ['project_init', '空目录生成测试工程。已取回团队套件时传入审阅过的版本 digest，只安装依赖，不覆盖已有文件，不执行测试。', object({digest:string},[])],
  ['source_bind', '保存用户在项目卡片上选的业务源码目录，或某个平台用哪个目录构建。只能由用户点击触发。', object({directory:string,platform:{enum:['ios','android']}},['directory'])],
  ['project_inspect', '识别发起对话的项目：每个目录的 Git 仓库、分支、提交、标签和 iOS、Android 工程，测试代码位置和已记住的选择。结果会以项目卡片显示给用户。', object({})],
  ['project_list', '列出 Test Lab 记住的项目。', object({})],
  ['project_forget', '忘记一个项目的源码目录和平台选择，运行记录保留。只能由用户点击触发。', object({root:string})],
  ['team_status','读取当前项目的团队工作副本、文件列表、内容摘要、编排和待同步状态。',object({})],
  ['team_history','查看本项目的团队版本和发布者，游标为上页最后一个版本号。',object({before:integer},[])],
  ['team_preview','查看指定团队版本的文件清单，指定 file 则返回该文件源码，均不执行。',object({version:integer,file:string},['version'])],
  ['team_checkout','把核对过摘要的团队版本取到新工作副本。保留原目录，不安装依赖或运行代码。',object({version:integer,digest:string})],
  ['team_publish','发布已审阅的用例、规则、编排和测试代码，断网时保存待传副本。',object({environment:{enum:['team']},base:integer,digest:string})],
  ['team_reports','团队最近的运行，游标为上页最后一条的 seq。',object({before:integer},[])],
  ['team_report','查看团队运行的结构化断言、步骤、版本与诊断摘要。',object({runId:string})],
  ['run_start', '执行当前项目的测试代码。进度自动更新到运行卡。需要最终结果时按回执的 nextForResult 调用；同一请求 ID 和参数只启动一次。', object({
    flow:string, requestId: string, projects: {type: 'array', items: string, minItems: 1}, environment: string,
    source: object({app:string,revision:string}), select: object({grep: string}, []), repeat: {...integer, minimum: 1, maximum: 100}, retries: {...integer, maximum: 10},
  }, ['requestId', 'projects', 'environment'])],
  ['run_status', '等待最终结果时沿用启动回执中的参数。completion 最长等待 30 秒，中途步骤由运行卡显示；若仍在运行，原样再次等待。仅在需要消费逐条事件时使用 afterSeq。', object({runId: string, waitFor:{enum:['completion','events','progress']}, afterSeq: integer, waitMs: {...integer, maximum: 30000}}, ['runId'])],
  ['runtime_configure','选择本项目的运行能否在 Dolina 退出后继续。',object({background:{type:'boolean'}})],
  ['environment_check','检查当前项目运行环境及后台修复状态。',object({})],
  ['environment_repair','安装 agent-device 或 Android 系统镜像。',object({id:string,action:string})],
  ['artifact_purge','删除已结束运行的附件并保留结构化报告。',object({runId:string})],
  ['artifact_get','按运行和附件 ID 读取步骤截图或日志。',object({runId:string,id:string})],
  ['diagnosis_save','保存本次对话对运行的诊断，分别记录已验证、推断和缺少的证据。',object({
    runId:string, caseId:string, category:{enum:['product','test','environment','data','flaky','unknown']},
    ...Object.fromEntries(['verified','inferred','missing'].map(key=>[key,{type:'array',maxItems:12,items:{type:'string',minLength:1,maxLength:1000}}])),
  },['runId','category','verified'])],
  ['run_report', '读取测试结果、步骤、断言证据和失败原因。', object({runId: string})],
  ['run_list', '查看当前项目最近 100 次测试运行。', object({})],
  ['explore_start','在已登记设备的已安装 App 上开始探索。',object({platform:string,device:string,app:string,activity:string,budget:object({maxMinutes:integer,maxActions:integer},[])},['platform','device','app'])],
  ['explore_status','查看保存的探索轨迹、截图和租约。',object({sessionId:string})],
  ['explore_act','读取快照或根据当前引用操作设备。',object({sessionId:string,action:{enum:['snapshot','tap','type','clear']},snapshotId:string,ref:string,text:string},['sessionId','action'])],
  ['explore_control','延长租约或结束探索。结束时可记录实际观察到的疑点。',object({
    sessionId:string,
    action:{enum:['end','extend']},
    findings:{type:'array',maxItems:16,items:{type:'string',minLength:1,maxLength:512}},
  },['sessionId','action'])],
  ['explore_export','将轨迹导出为 TypeScript 代码草稿。',object({sessionId:string})],
  ['http_request','向已配置的环境发送 GET 或 HEAD 请求。',object({environment:string,path:string,method:{type:'string',enum:['GET','HEAD']}},['environment','path'])],
  ['run_retry','重跑所选运行的失败用例或中断的运行。',object({runId:string,requestId:string})],
  ['run_cancel', '停止正在进行的测试，保留已收集的结果。', object({runId: string})],
].map(([name, description, inputSchema]) => {
  const category = manifest.contributes.tools.testlab[name]?.category;
  if (!category) throw Error(`清单缺少工具类别 ${name}`);
  return {name, description, inputSchema, annotations: {...(category==='destructive' && {destructiveHint:true}),readOnlyHint: category === 'read', dolina: {category}}};
});

export function serveClient(socket, service, admission) {
  function team() {
    if (!service.team) throw Error('此项目未启用团队共享');
    return service.team;
  }
  const handlers = {
    team_status:()=>service.team ? team().status() : {enabled:false},
    team_history:args=>team().browse('history',args), team_preview:args=>team().preview(args),
    team_reports:args=>team().browse('reports',args), team_report:args=>team().browse('readReport',args),
    team_checkout:args=>team().checkout(args),
    team_publish:(args,_source,binding)=>{
      team().verifyTarget(args.environment,binding);
      return team().publish(args);
    },
    explore_start:(args,source)=>explore.start(service,args,source),explore_status:args=>explore.status(service,args),explore_export:args=>explore.draft(service,args),
    explore_act:(args,source)=>{if(!['snapshot','tap','type','clear'].includes(args.action))throw Error('无效的探索动作');return explore.manage(service,args,source);},
    explore_control:(args,source,_binding,gesture)=>{if(!['end','extend'].includes(args.action))throw Error('无效的租约操作');return explore.manage(service,args,source,gesture===true);},
    device_options:deviceOptions, device_manage:args=>deviceAction(service,args), workspace_snapshot: args => workspace(service,args), doctor:()=>doctor(service), device_list: deviceList,
    agent_device_prepare:()=>prepareDevice(service),
    project_init:args=>{
      if (args.digest !== undefined || service.team?.current.version) return prepareTeamDependencies(team(),args.digest);
      service.team?.auth();
      return initProject(service.tests);
    },
    runtime_configure:args=>service.configure(args),environment_check:()=>environment(service),environment_repair:args=>repair(service,args),
    http_request:(args,_source,binding)=>httpRequest(service.tests,args,binding),
    artifact_purge: args => service.purge(args.runId),
    artifact_get: args => service.artifact(args.runId,args.id),
    source_bind: (args, _source, _binding, gesture, _host, project) => {
      if (gesture !== true) throw Error('请让用户在对话里的项目卡片上选择目录');
      return service.bindSource(args, project);
    },
    project_inspect: (_args, _source, _binding, _gesture, _host, project) => service.inspect(true, project),
    project_list: () => service.remembered(),
    project_forget: (args, _source, _binding, gesture) => {
      if (gesture !== true) throw Error('请在插件设置里忘记项目');
      return service.forget(args.root);
    },
    run_list: () => service.list(), run_start: (args, source,_b,_g,host,project) => service.start(args, undefined, source,host,project),
    diagnosis_save: (args,source) => service.saveDiagnosis(args,source),
    run_status: args => args.waitFor==='progress' ? service.progress(args.runId) : service.status(args), run_report: args => service.report(args.runId), run_retry:(args, source,_b,_g,host)=>service.retry(args, source,host), run_cancel: args => service.cancel(args.runId),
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
    const request=method==='tools/call' || method.startsWith('jobs.');
    let release;
    try {
      if (request) release=admission?.(method,params.name,params.arguments?.action);
      if (method === 'initialize') {
        ready = true;
        return send({id, result: {protocolVersion: '2025-03-26', capabilities: {tools: {}}, serverInfo: {name: 'testlab', version: manifest.version}}});
      }
      if (ready && method.startsWith('jobs.')) {
        try { return send({id,result:await dispatchJob(service, method.slice(5), params)}); }
        catch (error) { return send({id,error:{code:-32001,message:error.message}}); }
      }
      if (!['ping', 'tools/list', 'tools/call'].includes(method)) {
        return send({id, error: {code: -32601, message: 'Method not found'}});
      }
      if (!ready) return send({id, error: {code: -32002, message: 'Server not initialized'}});
      if (method === 'ping') return send({id, result: {}});
      if (method === 'tools/list') return send({id, result: {tools: descriptors}});
      const descriptor = descriptors.find(t => t.name === params.name);
      const args = params.arguments ?? {};
      if (!descriptor || !args || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).some(k => !Object.hasOwn(descriptor.inputSchema.properties, k)) ||
          descriptor.inputSchema.required.some(k => !Object.hasOwn(args, k))) throw Error('Invalid tool arguments');
      const meta = params._meta ?? {};
      const value = await handlers[params.name](args, meta["dolina/sourceConversation"], meta["dolina/environmentDigest"], meta["dolina/userGesture"], meta["dolina/hostProcess"], meta["dolina/project"]);
      send({id, result: {content: [{type: 'text', text: JSON.stringify(value)}]}});
    } catch (error) {
      send({id, result: {isError: true, content: [{type: 'text', text: error.message}]}});
    } finally { release?.(); }
  });
}
