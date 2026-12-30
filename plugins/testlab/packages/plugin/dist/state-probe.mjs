// Copy into a trusted project's support/ directory for offline tests. No
// device, service, credentials or permission model is needed by this module.
import {isDeepStrictEqual} from 'node:util';

// Replay the real business function against a scripted, offline action
// boundary. An unexpected action fails even if the function catches it.
// This intentionally has no platform parameter: a business scenario can
// require different routes on two devices when their starting facts differ.
export async function probeSharedFlow({flow,cases}={}){
  if(typeof flow!=='function'||!Array.isArray(cases)||!cases.length)
    throw Error('FLOW_PROBE_INVALID');
  let actions=0;
  for(const [i,row] of cases.entries()){
    if(!row||!Object.hasOwn(row,'goal')||!Object.hasOwn(row,'expected')||
      !Array.isArray(row.steps)||!row.steps.length||row.steps.some(s=>
        !s||typeof s.action!=='string'||!s.action.trim()||!Array.isArray(s.args)))
      throw Error('FLOW_PROBE_INVALID · sample '+i);
    let pos=0,unexpected=false,result;
    const call=async(action,args)=>{
      const step=row.steps[pos];
      if(!step||step.action!==action||!isDeepStrictEqual(step.args,args)){
        unexpected=true;
        throw Error('FLOW_PROBE_UNEXPECTED');
      }
      pos++;
      return structuredClone(step.reply);
    };
    const adapter=new Proxy(Object.create(null),{
      get:(_,key)=>typeof key==='string'&&key!=='then'?(...args)=>call(key,args):undefined
    });
    let threw=false;
    try{result=await flow(structuredClone(row.goal),adapter);}
    catch{threw=true;}
    const where=' · sample '+i+' / step '+pos;
    if(unexpected)throw Error('FLOW_PROBE_UNEXPECTED'+where);
    if(threw)throw Error('FLOW_PROBE_ERROR'+where);
    if(pos!==row.steps.length)throw Error('FLOW_PROBE_MISSING'+where);
    if(!isDeepStrictEqual(result,row.expected))throw Error('FLOW_PROBE_RESULT'+where);
    actions+=pos;
  }
  return {samples:cases.length,actions};
}

// Provide synthetic frames and independent expected facts/decisions. The
// project owns its goals, capacity, permitted actions and business semantics.
// Evaluation uses the same pure reader and policy that the live paths import.
export async function probeSharedPolicy({readers,decide,cases}={}){
  const entries=Object.entries(readers??{});
  if(entries.length<2||entries.some(([,read])=>typeof read!=='function')||
    typeof decide!=='function'||!Array.isArray(cases)||!cases.length)
    throw Error('STATE_PROBE_INVALID · 需要至少两个读法、同一判断函数和独立样本');
  for(const [i,row] of cases.entries()){
    if(!row?.frames||!Object.hasOwn(row,'facts')||row.facts===undefined||
      !Object.hasOwn(row,'goal')||row.goal===undefined||!Object.hasOwn(row,'expected')||row.expected===undefined||
      Object.keys(row.frames).length!==entries.length)
      throw Error('STATE_PROBE_INVALID · sample '+i);
    for(const [j,[key,read]] of entries.entries()){
      const where=' · sample '+i+' / reader '+j;
      if(!Object.hasOwn(row.frames,key)||row.frames[key]===undefined)
        throw Error('STATE_PROBE_INVALID'+where);
      let facts,result;
      try{facts=await read(structuredClone(row.frames[key]));}
      catch{throw Error('STATE_PROBE_READ'+where);}
      if(!isDeepStrictEqual(facts,row.facts))throw Error('STATE_PROBE_FACTS'+where);
      try{result=await decide(structuredClone(row.goal),structuredClone(facts));}
      catch{throw Error('STATE_PROBE_DECIDE'+where);}
      if(!isDeepStrictEqual(result,row.expected))throw Error('STATE_PROBE_DECISION'+where);
    }
  }
  return {samples:cases.length,readers:entries.length,checked:cases.length*entries.length};
}
