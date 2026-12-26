// Diagnostic only. Never return screenshot bytes, text or a page verdict.
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {promisify} from 'node:util';
import {crc32,inflate} from 'node:zlib';

const unpack=promisify(inflate);
const signature=Buffer.from('89504e470d0a1a0a','hex');

// Only single-frame, non-interlaced 8-bit RGB/RGBA device captures. Reject
// unsupported transparency, orientation and animation rather than misread them.
function parse(bytes) {
  if(!(bytes instanceof Uint8Array)||bytes.byteLength>15e6)return;
  const png=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(!png.subarray(0,8).equals(signature))return;
  let width,height,channels,ended=false;
  const data=[];
  for(let offset=8,count=0;offset+12<=png.length&&count<4096;count++){
    const start=offset+8,end=start+png.readUInt32BE(offset);
    if(end+4>png.length||crc32(png.subarray(offset+4,end))!==png.readUInt32BE(end))return;
    const type=png.toString('latin1',offset+4,start);
    offset=end+4;
    if(!count){
      if(type!=='IHDR'||end-start!==13)return;
      width=png.readUInt32BE(start);
      height=png.readUInt32BE(start+4);
      if(!width||!height||width>8192||height>8192||width*height>12e6)return;
      if(png[start+8]!==8||![2,6].includes(png[start+9])||png[start+10]||png[start+11]||png[start+12])return;
      channels=png[start+9]===2?3:4;
    }else if(type==='IDAT'){
      if(ended)return;
      data.push(png.subarray(start,end));
    }else if(type==='IEND'){
      if(end!==start||offset!==png.length||!data.length)return;
      return {width,height,channels,compressed:Buffer.concat(data)};
    }else{
      if(!/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(type)||['tRNS','acTL','fcTL','fdAT','eXIf'].includes(type))return;
      if(data.length)ended=true;
    }
  }
}

function paeth(left,above,corner) {
  const a=Math.abs(above-corner),b=Math.abs(left-corner),c=Math.abs(left+above-2*corner);
  return a<=b&&a<=c?left:b<=c?above:corner;
}

// Reconstruct in place up to the right edge. Filters can depend on bytes
// outside the requested rectangle, including every preceding row.
function reconstruct(raw,offset,filter,channels,stride,right) {
  if(!filter)return;
  const previous=offset-stride;
  for(let i=0;i<right;i++){
    const left=i>=channels?raw[offset+i-channels]:0;
    const above=previous>0?raw[previous+i]:0;
    let predictor;
    if(filter===1)predictor=left;
    else if(filter===2)predictor=above;
    else if(filter===3)predictor=(left+above)>>>1;
    else predictor=paeth(left,above,previous>0&&i>=channels?raw[previous+i-channels]:0);
    raw[offset+i]+=predictor;
  }
}

// Normalized coordinates. Exclude partially covered edge pixels, allowing
// for rounding when integer device coordinates were divided by the viewport.
export async function sampleRegion(png,region) {
  const {x,y,width:w,height:h}=region??{};
  if(![x,y,w,h].every(Number.isFinite)||x<0||y<0||w<=0||h<=0||x+w>1||y+h>1)return 'unknown';
  const frame=parse(png);
  if(!frame)return 'unknown';
  const {width,height,channels,compressed}=frame;
  const left=Math.ceil(x*width-1e-9)*channels,right=Math.floor((x+w)*width+1e-9)*channels;
  const top=Math.ceil(y*height-1e-9),bottom=Math.floor((y+h)*height+1e-9);
  if(left>=right||top>=bottom)return 'unknown';
  const stride=width*channels+1,size=height*stride;
  let raw;
  try {
    const {buffer,engine}=await unpack(compressed,{info:true,maxOutputLength:size});
    if(buffer.length!==size||engine.bytesWritten!==compressed.length)return 'unknown';
    raw=buffer;
  }catch{return 'unknown';}

  let white=true,nextYield=performance.now()+4;
  for(let row=0;row<height;row++){
    const offset=row*stride+1,filter=raw[offset-1];
    if(filter>4)return 'unknown';
    if(row>=bottom)continue;
    if(performance.now()>=nextYield){
      await yieldTurn();
      nextYield=performance.now()+4;
    }
    reconstruct(raw,offset,filter,channels,stride,right);
    if(row<top)continue;
    for(let i=offset+left;i<offset+right;i+=channels){
      if(channels===4&&raw[i+3]!==255)return 'unknown';
      if(raw[i]!==255||raw[i+1]!==255||raw[i+2]!==255)white=false;
    }
  }
  return white?'white':'nonwhite';
}
