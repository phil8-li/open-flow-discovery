import test from 'node:test'
import assert from 'node:assert/strict'
import {discover} from './index.js'
const config={scope:'one',expected:['a','b','c'],complete:true}
const a={stream:'one',id:1,step:'a',seq:1}
const c={...a,id:3,step:'c',seq:3}
test('sort, deduplicate and distinguish incomplete coverage',()=>{
  assert.deepEqual(discover([c,a,a],config),{path:['a','c'],complete:true,findings:[{kind:'unobserved',step:'b'}]})
  assert.equal(discover([a],{...config,complete:false}).findings[0].kind,'coverage_unknown')
})
test('identify unexpected steps and rework',()=>{
  assert.deepEqual(discover([c,{...a,id:4,seq:4,step:'other'},{...a,id:5,seq:5},a],config)
    .findings.map(f=>f.kind),['unexpected','repeat','backtrack','unobserved'])
})
test('reject mixed streams, ambiguous order and conflicting replays',()=>{
  for (const x of [{...a,stream:'two'},{...a,id:4},{...a,step:'b'}])
    assert.throws(()=>discover([a,x],config))
})

import {inspect} from './index.js'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtempSync, writeFileSync, openSync, closeSync, unlinkSync, rmdirSync, readFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
const {events,policy}=JSON.parse(readFileSync(new URL('./example.json',import.meta.url)))
test('parallel prerequisites and reset per occurrence',()=>{
  const {checks}=inspect([...events].reverse(),policy)
  assert.deepEqual(checks.map(c=>c.status),['observed','gap'])
  assert.deepEqual(checks[1],{rule:'release',trigger:6,reset:4,evidence:[{step:'test',id:5}],missing:['review'],status:'gap'})
})
test('a later review never retroactively fixes a gap',()=>{
  const extra={...events[0],id:7,seq:7}
  assert.equal(inspect([...events,extra],policy).checks[1].status,'gap')
})
test('incomplete coverage never passes even with evidence',()=>{
  assert.deepEqual(inspect(events,{...policy,complete:false}).checks.map(c=>c.status),['unknown','unknown'])
})
test('no checkpoint is distinct from a successful check',()=>{
  assert.deepEqual(inspect([],policy).untriggered,['release'])
})
test('rules sharing a trigger can have independent reset boundaries',()=>{
  const other={id:'once',before:'deploy',require:['review']}
  assert.deepEqual(inspect(events,{...policy,rules:policy.rules.concat(other)}).checks.map(c=>c.status),
    ['observed','observed','gap','observed'])
})
test('reject duplicate and contradictory rule definitions',()=>{
  for (const delta of [{reset:'test'},{before:'test'},{require:[]},{require:['a','a']},{id:''}])
    assert.throws(()=>inspect(events,{...policy,rules:[{...policy.rules[0],...delta}]}))
  assert.throws(()=>inspect(events,{...policy,rules:policy.rules.concat(policy.rules)}))
})
test('replay is idempotent and payloads are not copied',()=>{
  const input=events.map(e=>({...e,body:'EXCLUDE'}))
  assert.deepEqual(inspect(input.concat(input),policy),inspect(events,policy))
  assert(!JSON.stringify(inspect(input,policy)).includes('EXCLUDE'))
})
test('CLI has separate success, review, and invalid outcomes',()=>{
  const cli=input=>{
    const dir=mkdtempSync(join(tmpdir(),'flow-'))
    const path=join(dir,'input.json')
    writeFileSync(path,input)
    const fd=openSync(path,'r')
    try {
      return spawnSync(process.execPath,['cli.js'],{
        stdio:[fd,'pipe','pipe'],timeout:5000,encoding:'utf8',cwd:new URL('.',import.meta.url)
      })
    } finally {
      closeSync(fd)
      unlinkSync(path)
      rmdirSync(dir)
    }
  }
  assert.equal(cli(JSON.stringify({events:events.slice(0,3),policy})).status,0)
  assert.equal(cli(JSON.stringify({events,policy})).status,1)
  const invalid=cli('EXCLUDE')
  assert.equal(invalid.status,2)
  assert(!invalid.stderr.includes('EXCLUDE'))
})
test('reset after last checkpoint leaves the current cycle pending',()=>{
  const report=inspect(events.slice(0,4),policy)
  assert.equal(report.checks[0].status,'observed')
  assert.deepEqual(report.untriggered,['release'])
})
test('typos cannot silently disable reset',()=>{
  assert.throws(()=>inspect(events,{...policy,rules:[{...policy.rules[0],resett:'edit'}]}))
})
test('compare all short histories with an independent reverse scan',()=>{
  const codes=['test','review','change','deploy']
  for(let word=0; word<4096; word++){
    const steps=Array.from({length:6},(_,i)=>codes[(word>>(2*i))&3])
    const report=inspect(steps.map((step,i)=>({...events[i],step})),policy)
    const expected=[]
    steps.forEach((s,i)=>{
      if(s!=='deploy') return
      const earlier=steps.slice(0,i)
      const cycle=earlier.slice(earlier.lastIndexOf('change')+1)
      expected.push(['test','review'].filter(step=>!cycle.includes(step)))
    })
    assert.deepEqual(report.checks.map(c=>c.missing),expected)
    assert.equal(report.untriggered.length,Number(steps.lastIndexOf('deploy')<=steps.lastIndexOf('change')))
  }
})
