import assert from 'node:assert/strict';
import test from 'node:test';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {crc32,deflateSync} from 'node:zlib';

const file=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','templates/project/kit/webview-pixels.mjs');
const {sampleRegion}=await import(pathToFileURL(file));
const full={x:0,y:0,width:1,height:1};

function chunk(type,data=Buffer.alloc(0)) {
  const bytes=Buffer.alloc(12+data.length);
  bytes.writeUInt32BE(data.length);
  bytes.write(type,4,'ascii');
  data.copy(bytes,8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4,-4)),bytes.length-4);
  return bytes;
}

const signature=Buffer.from('89504e470d0a1a0a','hex');
function png(raw,{width=1,height=1,depth=8,color=2,interlace=0,before=[],after=[],data}={}) {
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height,4);
  header[8]=depth;
  header[9]=color;
  header[12]=interlace;
  return Buffer.concat([signature,chunk('IHDR',header),...before,
    ...(data??[chunk('IDAT',deflateSync(Buffer.from(raw)))]),...after,chunk('IEND')]);
}

const rgb=[255,255,255];
const white=[0,...rgb];
test('strict white excludes a single off-white channel and excludes transparency',async()=>{
  assert.equal(await sampleRegion(png(white),full),'white');
  assert.equal(await sampleRegion(new Uint8Array(png([0,...rgb,255],{color:6})),full),'white');
  for(const row of [[0,254,255,255],[0,255,254,255],[0,255,255,254]])
    assert.equal(await sampleRegion(png(row),full),'nonwhite');
  for(const alpha of [0,127,254])
    assert.equal(await sampleRegion(png([0,...rgb,alpha],{color:6}),full),'unknown');
  assert.equal(await sampleRegion(png(white,{before:[chunk('tRNS',Buffer.alloc(6))]}),full),'unknown');
});

test('decodes all five filters including predictions from outside the sampled region',async()=>{
  // First pixel is gray 100. Second pixel is white, on every row.
  const image=png([
    0,100,100,100,255,255,255,
    1,100,100,100,155,155,155,
    2,0,0,0,0,0,0,
    3,50,50,50,78,78,78,
    4,0,0,0,0,0,0
  ],{width:2,height:5});
  assert.equal(await sampleRegion(image,{...full,x:0.5,width:0.5}),'white');
  assert.equal(await sampleRegion(image,full),'nonwhite');
  const encoded=deflateSync(Buffer.from([4,255,255,255,255,0,0,0,0]));
  const split=png([],{color:6,width:2,data:[chunk('IDAT',encoded.subarray(0,3)),chunk('IDAT',encoded.subarray(3))]});
  assert.equal(await sampleRegion(split,full),'white');
});

test('samples only fully enclosed pixels and never clips invalid rectangles',async()=>{
  const image=png([0,1,2,3,0,1,2,3,...white,0,1,2,3],{height:4});
  assert.equal(await sampleRegion(image,{...full,y:0.26,height:0.5}),'white');
  assert.equal(await sampleRegion(image,{...full,y:0.25,height:0.5}),'nonwhite');
  for(const region of [null,{},undefined,{...full,x:NaN},{...full,width:Infinity},
    {...full,y:-0.1},{...full,x:0.01},{...full,width:'1'},{...full,height:0.01},{...full,height:0}])
    assert.equal(await sampleRegion(image,region),'unknown');
});

test('unsupported, corrupt, truncated and oversized frames never yield color evidence',async()=>{
  const ok=png(white);
  const damaged=Buffer.from(ok);
  damaged[30]^=1;
  const raw=deflateSync(Buffer.from(white));
  const metadata=chunk('tEXt',Buffer.from('comment\0test'));
  assert.equal(await sampleRegion(png(white,{before:[metadata]}),full),'white');
  for(const bad of [
    undefined,null,'',[],ok.subarray(1),ok.subarray(0,-1),damaged,Buffer.concat([ok,ok]),
    png(white,{color:3}),png(white,{interlace:1}),png(white,{depth:16}),
    png(white,{width:0}),png(white,{width:0xffffffff}),png(white,{width:6000,height:6000}),
    png(white,{before:[chunk('acTL')]}),png(white,{before:[chunk('ABCD')]}),
    png(white,{after:[chunk('IHDR')]}),png([],{data:[]}),
    png([],{data:[chunk('IDAT',raw),metadata,chunk('IDAT')]}),
    png([],{data:[chunk('IDAT',Buffer.concat([raw,raw]))]}),
    png([5,...rgb]),png([...white,5,...rgb],{height:2}),png([...white,0]),png([0,...rgb.slice(1)]),
    png(Buffer.alloc(1024*1024,255))
  ])assert.equal(await sampleRegion(bad,full),'unknown');
});
