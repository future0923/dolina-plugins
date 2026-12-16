// Private binding and explicit publishing. Never put secrets in process arguments.
import {readFileSync, unlinkSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {location} from './location.mjs';
import {bindTeam,openTeam} from './team.mjs';
import {readSuite} from './team-files.mjs';
import {readReport} from './runs.mjs';

async function main([action,project,a,b]) {
  if (!project) throw Error('用法：node admin.mjs <命令> <本机对话项目目录> [参数]');
  const paths=location(project);
  if (action==='bind') {
    let input;
    try { input=JSON.parse(readFileSync(0,'utf8')); } catch { throw Error('请从标准输入提供团队连接配置'); }
    bindTeam(paths,input,a==='--agent-publish');
    return {bound:true,agentPublish:a==='--agent-publish'};
  }
  if (action==='unbind') {
    unlinkSync(join(paths.dir,'team.local.json'));
    return {bound:false,retainedLocalData:true};
  }
  const team=openTeam(paths);
  if (!team) throw Error('请先绑定团队项目');
  try {
    switch(action) {
      case 'status': return team.status();
      case 'import':
        if (!a || team.current.version || existsSync(team.directory)) throw Error('只能从专用测试目录导入到空白工作副本');
        return team.use(readSuite(a));
      case 'publish': return await team.publish({base:Number(a),digest:b});
      case 'keep': return team.keepConflict(a);
      case 'history': return await team.browse('history',{before:Number(a??0)});
      case 'preview': return await team.preview({version:Number(a),file:b});
      case 'checkout': return await team.checkout({version:Number(a),digest:b});
      case 'reports': return await team.browse('reports',{before:Number(a??0)});
      case 'report': return await team.browse('readReport',{runId:a});
      case 'sync': {
        // Don't initialize a daemon, acquire the project writer or expire files just to retry uploads.
        const file=join(paths.dir,'runs.sqlite');
        if (!existsSync(file)) return await team.sync();
        const db=new DatabaseSync(file,{readOnly:true});
        try {
          return await team.sync({db,report:id=>readReport(db,paths.dir,id)});
        } finally {db.close();}
      }
      default: throw Error('命令支持 bind、unbind、status、import、publish、keep、history、preview、checkout、sync、reports、report');
    }
  } finally {team.close();}
}
main(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result,null,2)),error=>{
  console.error(error.message);process.exitCode=1;
});
