import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const modulePath=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','templates/project/kit/webview-timeline.mjs');
const {summarizeFrames}=await import(pathToFileURL(modulePath));
const white=at=>({at,state:'white'});
const content=at=>({at,state:'nonwhite'});
const empty=status=>({status,samples:0,whiteSamples:0,spanMs:0});

test('only separated all-white observations count as repeated samples',()=>{
  assert.deepEqual(summarizeFrames([white(0)]),
    {status:'white-sample',samples:1,whiteSamples:1,spanMs:0});
  assert.deepEqual(summarizeFrames([white(10.5),white(10.5),white(510.49)]),
    {status:'white-sample',samples:3,whiteSamples:3,spanMs:499});
  assert.deepEqual(summarizeFrames([white(10.5),white(180),white(510.5)]),
    {status:'repeated-white',samples:3,whiteSamples:3,spanMs:500});
});

test('white then nonwhite or nonwhite then white indicates a change only',()=>{
  assert.deepEqual(summarizeFrames([content(0),content(1000)]),
    {status:'content-sample',samples:2,whiteSamples:0,spanMs:1000});
  for(const frames of [[white(0),white(750),content(2000)],[content(0),white(750),white(2000)]])
    assert.deepEqual(summarizeFrames(frames),{status:'changed',samples:3,whiteSamples:2,spanMs:2000});
});

test('loading, incomplete evidence and unavailable reads separate observation segments',()=>{
  for(const state of ['loading','unknown','unavailable','timeout','unbound']){
    const first=[white(0),white(720),{at:1000,state}];
    assert.deepEqual(summarizeFrames(first),empty(state));
    assert.deepEqual(summarizeFrames([...first,white(2000)]),
      {status:'white-sample',samples:1,whiteSamples:1,spanMs:0});
    assert.deepEqual(summarizeFrames([...first,white(2000),white(2700)]),
      {status:'repeated-white',samples:2,whiteSamples:2,spanMs:700});
    assert.equal(summarizeFrames([...first,content(2000)]).status,'content-sample');
  }
});

test('malformed frames and non-monotonic clocks cannot manufacture evidence',()=>{
  for(const frames of [undefined,null,{},[],[null],[white(-1)],[white(0),white(Infinity)],
    [white(0),white(NaN)],[white('10')],[white(0),white(800),white(760)],
    [white(1),{at:600,state:'arbitrary'},white(1100)]])
    assert.deepEqual(summarizeFrames(frames),empty('unknown'));
});

test('returns only evidence counts and sampling span without retaining page or screen data',()=>{
  const frames=Object.freeze([Object.freeze({...white(100),page:'secret',body:Buffer.from('secret')}),
    Object.freeze({...white(73112.2),blankSince:0,limitMs:1000})]);
  assert.deepEqual(summarizeFrames(frames),
    {status:'repeated-white',samples:2,whiteSamples:2,spanMs:73012});
});
