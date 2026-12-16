import { isDeepStrictEqual } from 'node:util';
import {ruleChanges} from './rules.mjs';
import { fleet } from './fleet.mjs';
import { deviceList } from './devices.mjs';
import { deviceVersion } from './agent-device.mjs';

// Only the dashboard reads this projection. Evidence and attachments stay in the report.
export function history(service) {
  const runs = service.list();
  const query = service.db.prepare(`SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind') IN ('case.begin','case.end','check') ORDER BY seq`);
  const ruleMap = new Map();
  for (const run of runs) {
    const changes = ruleChanges(service.db,run.runId);
    const cases = new Map();
    for (const {body} of query.iterate(run.runId)) {
      const event = JSON.parse(body);
      if (event.kind === 'case.begin') {
        cases.set(event.caseId,{project:event.project,title:event.title,status:'running',checks:[]});
        continue;
      }
      const item = cases.get(event.caseId);
      if (!item) continue;
      if (event.kind === 'case.end') item.status = ({expected:'passed',unexpected:'failed'})[event.outcome] ?? event.outcome;
      if (event.kind === 'check' && event.data?.rule) item.checks.push(event.data);
    }
    run.platforms = run.projects.map(name => ({name, results:[], passed:0, failed:0, total:0}));
    run.flaky = [];
    for (const [id,item] of cases) {
      const platform = run.platforms.find(p => p.name === item.project);
      if (platform) {
        platform.total++;
        if (platform.results.length < 24) platform.results.push(item.status);
        if (item.status === 'passed' || item.status === 'flaky') platform.passed++;
        else if (item.status === 'failed') platform.failed++;
      }
      if (item.status === 'flaky') run.flaky.push(item.title);
      for (const check of item.checks) {
        let rule = ruleMap.get(check.rule);
        if (!rule) { rule = {id:check.rule, title:check.label, change:changes.get(check.rule), cases:new Set(), platforms:{}, history:new Map()}; ruleMap.set(check.rule,rule); }
        rule.cases.add(id);
        const passed = isDeepStrictEqual(check.actual,check.expected);
        const current = rule.platforms[item.project];
        if (!current || current.run === run.runId && !passed) rule.platforms[item.project] = {run:run.runId,passed};
        if (rule.history.has(run.runId) || rule.history.size<10) rule.history.set(run.runId,(rule.history.get(run.runId) ?? true) && passed);
      }
    }
  }
  return {runs,rules:Array.from(ruleMap.values(),r=>({...r,cases:r.cases.size,history:[...r.history.values()].reverse()}))};
}
export async function workspace(service, {refresh = false} = {}) {
  const cached=service.workspaceInventory;
  if (refresh || !cached || Date.now()-cached.at>30000) service.workspaceInventory={at:Date.now(),value:Promise.all([deviceList(),deviceVersion(service)])};
  const [inventory,driver] = await service.workspaceInventory.value;
  return {...history(service), ...await fleet(service,inventory), service:{label:'testlabd', ...(driver && {detail:`agent-device ${driver}`})}};
}
