// Read a whole list that may be split across pages. Evidence, not transport:
// the caller supplies one frame reader and this helper never clicks, scrolls,
// retries a failed read or guesses that a short page means the end.
//
// A frame is complete only when the reader says so: {rows, complete:true}.
// `atEnd` confirms that an empty frame (or the last non-empty one) is the end.
// A loading placeholder, a partial frame, a row without an identity, a read
// error or an unconfirmed end all finish as status:'incomplete'. Callers must
// treat that as "do not write", never as an empty list.
//
// Overlap between adjacent pages is recognised only when the frame's leading
// rows repeat the tail already collected; those rows count once. Any other
// repeated identity stays in the result and is listed in `duplicates`, so a
// genuine duplicate is still visible to selection and membership comparison.
const LIMIT=50;

export async function collectPages({read,maxPages=10,key=row=>row?.id}={}) {
  if(typeof read!=='function')throw TypeError('collectPages needs read(page)');
  if(!Number.isInteger(maxPages)||maxPages<1||maxPages>LIMIT)
    throw TypeError(`collectPages maxPages must be 1..${LIMIT}`);
  if(typeof key!=='function')throw TypeError('collectPages key must be a function');
  const ids=[],rows=[],duplicates=[];
  const seen=new Set();
  let overlap=0,stalled=0,pages=0;
  const incomplete=(reason,error)=>({status:'incomplete',reason,pages,ids:[...ids],
    ...(error===undefined?{}:{error})});
  while(pages<maxPages){
    pages++;
    let frame;
    try{frame=await read(pages);}catch(error){return incomplete('error',error);}
    if(!frame||typeof frame!=='object')return incomplete('frame');
    if(frame.loading===true)return incomplete('loading');
    if(frame.complete!==true||!Array.isArray(frame.rows))return incomplete('partial');
    const keys=[];
    for(const row of frame.rows){
      const id=key(row);
      if(typeof id!=='string'||!id.trim())return incomplete('identity');
      keys.push(id);
    }
    if(!keys.length){
      if(frame.atEnd===true)return {status:'complete',ids,rows,duplicates,overlap,pages};
      return incomplete('empty');
    }
    // Longest prefix of this frame that repeats the tail already collected.
    let skip=0;
    const tail=Math.min(keys.length,ids.length);
    for(let length=tail;length>=1&&!skip;length--){
      let same=true;
      for(let i=0;i<length;i++)
        if(ids[ids.length-length+i]!==keys[i]){same=false;break;}
      if(same)skip=length;
    }
    let added=0;
    for(let i=skip;i<keys.length;i++){
      const id=keys[i];
      if(seen.has(id))duplicates.push(id);
      else{seen.add(id);added++;}
      ids.push(id);
      rows.push(frame.rows[i]);
    }
    overlap+=skip;
    if(frame.atEnd===true)return {status:'complete',ids,rows,duplicates,overlap,pages};
    // Two frames in a row that reveal nothing new: the list is not advancing.
    stalled=added===0?stalled+1:0;
    if(stalled>=2)return incomplete('stalled');
  }
  return incomplete('limit');
}

// Arrival and visible content are independent. A missing list is not an empty
// state, and a visible empty state says nothing about the server's response.
// Use the selection from this exact batch. No action is dispatched here.
export function classifyCandidatePage(batch,selection) {
  const {page,rows,complete}=batch??{};
  const unknown={status:'unknown',action:'inspect'};
  if(page?.fresh!==true)return unknown;
  if(page.arrived===false)return {status:'not-arrived',action:'check-navigation'};
  if(page.arrived!==true)return unknown;
  const {loading=false,loadFailed=false,empty=false}=page;
  if(![loading,loadFailed,empty].every(value=>typeof value==='boolean')||
    (loading&&loadFailed))return unknown;
  if(loadFailed)return {status:'load-failed',action:'diagnose'};
  if(loading)return {status:'loading',action:'wait'};
  if(!Array.isArray(rows))return unknown;
  if(empty)return rows.length||selection?.status==='selected'?unknown:{status:'empty',action:'block'};
  if(complete!==true||!rows.length)return unknown;
  if(selection===undefined)return {status:'candidates',action:'select'};
  if(selection?.status==='none')return {status:'no-candidate',action:'block'};
  if(selection?.status==='selected'&&typeof selection.id==='string'&&selection.id.trim()&&
    rows.includes(selection.row))return {status:'ready',action:'verify'};
  return unknown;
}
