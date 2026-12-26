// Device discovery supplies evidence to the current conversation. Never attach
// to a page, change settings, or acquire another lease to read a past report.
import {webTargetSummary} from '../templates/project/kit/webview-hybrid.mjs';
import {androidWebViewProbe} from './webview-android.mjs';

const scope='仅在现有手段不足时查网页。授权内直接代办，否则只提示必要的一步，已拒绝不再问。';
const recheck='核实同一设备、应用和目标页，在有效探索会话用 explore_act 的 snapshot 复查。';
const bind='先确认唯一目标页面和 frame，已知来源、路径和目标时用 explore_act 的 inspectWebView 核实。';
const inspect='先用 chrome://inspect/#devices 核对当前应用的目标网页。';
const testBuild='确认未开放时先找可检查的同版本测试包。无合适包且已获应用改动授权时，仅在测试构建的目标进程启用 WebView.setWebContentsDebuggingEnabled(true)，否则请开发方提供可检查包。';

function androidNext({state,reason,webViewMajor,debuggable}){
  if(state==='detected')return '发现目标进程的调试监听线索，尚未核实 DOM。无需再开调试。'+bind;
  if(state==='not-detected'){
    const context=webViewMajor<113
      ? '此设备的系统 WebView 早于 113，不能依靠应用的 debuggable 标志自动开启网页调试。'
      : webViewMajor>113 && debuggable
        ? '较新系统 WebView 的可调试应用通常默认开放，先查应用是否显式关闭或使用其他内核。'
        : '';
    return '本次未发现匹配的监听，不能认定调试已关闭。'+inspect+context+testBuild+recheck;
  }
  if(reason==='ambiguous')return '有多个候选，不能任选一个。'+inspect+bind;
  if(['listeners-unavailable','process-unverified'].includes(reason))return '设备未提供足够的进程或监听信息。'+inspect;
  if(reason==='adb-unavailable')return '先核实这台设备的 ADB 连接及授权。'+recheck;
  return '检查前台应用和连接是否稳定，暂不建议改调试配置。'+recheck;
}

function iosNext(kind,host){
  if(host!=='darwin')return '使用已配对的受信任 Mac 核实 Safari「开发」菜单中的目标网页。';
  if(kind==='simulator')return '先核实 Mac 的 Safari「开发」菜单中该模拟器的目标网页和测试构建。';
  return '配对 Mac 已有目标信息时用 inspectWebView 核实，必要时查 Safari「开发」菜单。确认手机开关关闭才考虑在设置 → App → Safari → 高级中开启网页检查器。设备可见但目标页面缺失时，核对测试构建在 iOS 16.4 及以上是否为目标 WKWebView 设置 isInspectable = true。';
}

export async function exploreWebView({platform,serial,app,kind},snapshot,
  {probe=androidWebViewProbe,host=process.platform}={}){
  const {observation,permission}=snapshot;
  if(!observation.webViews)return;
  if(permission||observation.state!=='stable')return {
    state:'unknown',reason:'page-not-ready',next:'先核实当前页面、弹窗和加载进展，不据此判断调试状态。'+recheck
  };
  if(platform==='ios')return {state:'unknown',reason:'inspector-unverified',next:scope+iosNext(kind,host)};
  const result=await probe({serial,app},{timeoutMs:1800});
  return {...result,next:scope+androidNext(result)};
}

// A live binding failure can narrow the next check. It cannot establish that
// a device setting is off or that the application needs to be rebuilt.
export function inspectionAdvice({status,reason,networkState,network,scriptErrors}){
  const specific={
    ios_adapter_missing:'先核对测试工程的可选依赖 appium-ios-remotexpc@6.2.13，无需修改手机。',
    ios_inspector_unavailable:'在配对 Mac 的 Safari 开发菜单核实连接和手机网页检查器状态。',
    ios_app_not_listed:'检查目标应用是否在前台并出现在 Safari 开发菜单中。',
    ios_page_not_listed:'核对目标网页来源和路径。设备可见而网页缺失时，核查测试构建中该 WKWebView 的 isInspectable。',
    ios_inspector_busy:'已有检查器连接，保留原连接，在其中核实目标页。',
    ios_geometry_mismatch:'核对原生可见区域和目标网页视口，不按坐标代点。',
  };
  if(Object.hasOwn(specific,reason))return specific[reason];
  if(network?.documentFailures)return '主文档请求出现失败。核对页面是否完成加载及同一步的网络证据，保留原业务断言。';
  if(network?.resourceFailures)return '主页面有资源请求失败。先确认失败资源是否影响当前目标，不据此直接判定业务失败。';
  if(scriptErrors)return '主页面出现脚本异常。核实异常和目标功能的关联，保留原业务断言。';
  if(networkState==='unsupported')return '当前只支持 Android 主页面请求计数。可核对同一步已有的网络证据。';
  if(networkState==='unavailable')return '本次未取得可靠的请求计数，不能推断没有失败。';
  if(status==='unavailable')return '核对本机驱动和已有调试通道，不能据此推断手机设置关闭。';
  if(['changed','unbound','ambiguous'].includes(status))return '重新获取 snapshot，核对唯一页面、frame 和目标，不重放操作。';
}

// Match only the Kit's own failure marker, never arbitrary titles or content.
// A successful retry supersedes the old hint without erasing its evidence.
const webFailure=/\b(?:WAIT_TIMEOUT|LOCATOR_[A-Z]+) · [^\r\n]*原生快照含 WebView，网页内容需另行核实/;
// Observations originate in project code. Only copy the summary fields
// for the last explicit diagnostic. An invalid record supersedes old ones.
function sampleSummary(observations){
  const last=observations?.findLast(item=>item?.kind==='webViewSample');
  if(!last)return;
  const {status,samples,whiteSamples,spanMs}=last;
  if(![samples,whiteSamples,spanMs].every(n=>Number.isSafeInteger(n)&&n>=0)||
     whiteSamples>samples||(samples<2&&spanMs!==0))return;
  if(!samples){
    if(!['loading','timeout','unknown','unavailable','unbound'].includes(status))return;
  }else{
    const expected=!whiteSamples?'content-sample':whiteSamples!==samples?'changed':
      spanMs>=500?'repeated-white':'white-sample';
    if(status!==expected)return;
  }
  return {status,samples,whiteSamples,spanMs};
}

export function reportWebViews(cases){
  const webView={};
  for(const [caseIndex,{project,attempts}] of cases.entries()){
    if(!['ios','android'].includes(project))continue;
    const last=attempts.at(-1);
    const facts=sampleSummary(last?.observations);
    const historical=['failed','timedOut'].includes(last?.status)&&webFailure.test(last.error);
    // Link by the reporter's actual step, not a guessed timestamp, proxy
    // request, or a case/step identifier supplied in the observation.
    for(const step of last?.steps??[]){
      if(step.category!=='test.step'||typeof step.stepId!=='string'||!/^[1-9]\d{0,14}$/.test(step.stepId))continue;
      for(const item of step.evidence??[]){
        if(item?.kind!=='observe'||item.data?.kind!=='webViewTarget')continue;
        const target=webTargetSummary(item.data);
        if(!target)continue;
        const entry=webView[project]??={};
        const rows=entry.targets??=[];
        if(rows.length<12)rows.push({caseIndex,attempt:attempts.length-1,stepId:step.stepId,...target});
        else entry.truncated=true;
      }
    }
    if(!facts&&!historical)continue;
    const entry=webView[project]??={};
    if(historical){
      const line=last.error.split('\n',1)[0];
      const clue=line.includes(' · 原位置仍可见同名同类控件')?'原位置仍可见同名同类控件。':
        line.includes(' · 点击前后原生画面一致')?'最后观察到的原生画面与点击前一致。':'';
      Object.assign(entry,{state:'unknown',reason:'historical',next:clue?
        clue+'先查同一步截图、实际可点击控件及其归属，回读业务结果，勿重复点击。单靠画面不能判断操作成败。只有目标位于网页内才查网页。'+recheck+bind:
        '失败时原生快照含 WebView，未核实网页内容。先查同一步画面和资源错误。曾抓包时核对手机 Wi-Fi 的 PAC 和 network_status，停止采集或跳过本次采集不会清除手机代理。不要仅凭超时建议开调试。确需复现时等设备释放，'+recheck});
    }
    if(facts){
      const rows=entry.diagnostics??=[];
      if(rows.length<12)rows.push({caseIndex,attempt:attempts.length-1,...facts});
      else entry.truncated=true;
    }
  }
  return Object.keys(webView).length?{webView}:{};
}
