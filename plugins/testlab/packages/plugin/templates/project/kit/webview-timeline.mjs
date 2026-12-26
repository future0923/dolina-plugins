// The caller binds each frame to the same target before sampling. A gap
// resets the segment. Its span measures sample spacing only, never a
// continuous blank duration, a rendering deadline or an assertion result.
const gaps=new Set(['loading','unknown','unavailable','timeout','unbound']);
const empty=status=>({status,samples:0,whiteSamples:0,spanMs:0});

export function summarizeFrames(frames){
  if(!Array.isArray(frames))return empty('unknown');
  let first,previous=0,samples=0,whiteSamples=0,gap='unknown';
  for(const frame of frames){
    const {at,state}=frame??{};
    if(!Number.isFinite(at)||at<previous)return empty('unknown');
    previous=at;
    if(gaps.has(state)){
      gap=state;
      samples=whiteSamples=0;
      continue;
    }
    if(state!=='white'&&state!=='nonwhite')return empty('unknown');
    if(!samples)first=at;
    samples++;
    if(state==='white')whiteSamples++;
  }
  if(!samples)return empty(gap);
  const spanMs=Math.floor(previous-first);
  const status=!whiteSamples?'content-sample':
    whiteSamples!==samples?'changed':
    samples>=2&&spanMs>=500?'repeated-white':'white-sample';
  return {status,samples,whiteSamples,spanMs};
}
