import {mutation} from './writer.mjs';
import {createHash} from 'node:crypto';
import {lstatSync, readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

// The generated test project keeps one rule per JSON file under rules/.
export function projectRules(project) {
  const dir = join(project, 'rules');
  if (!lstatSync(dir, {throwIfNoEntry:false})?.isDirectory()) return [];
  const rules = [];
  for (const entry of readdirSync(dir, {withFileTypes:true})) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const path = join(dir,entry.name);
    try {
      if (lstatSync(path).size > 1024*1024) continue;
      const rule = JSON.parse(readFileSync(path,'utf8'));
      if (typeof rule?.id !== 'string' || !rule.id) continue;
      const stable = JSON.stringify(rule, (_,v) => v && typeof v==='object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
      rules.push({id:rule.id, digest:createHash('sha256').update(stable).digest('hex'),
        source:typeof rule.source==='string' ? rule.source.slice(0,256) : ''});
    } catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
    }
  }
  return rules;
}

export function recordRules(db, run, started, rules) {
  const last = db.prepare('SELECT digest, changed FROM rule_snapshots WHERE rule=? ORDER BY rowid DESC LIMIT 1');
  const insert = mutation(db, 'rule');
  for (const rule of rules) {
    const prior=last.get(rule.id);
    const changed=prior && prior.digest!==rule.digest ? started : prior?.changed ?? null;
    insert.run(run,rule.id,rule.digest,rule.source,changed);
  }
}

export function ruleChanges(db, run) {
  return new Map(db.prepare('SELECT rule,changed,source FROM rule_snapshots WHERE run=? AND changed IS NOT NULL').all(run).map(row=>[row.rule,{at:row.changed,source:row.source}]));
}
