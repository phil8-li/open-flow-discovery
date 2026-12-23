import {inspect, inspectWindow, createSnapshot, resumeInspect, encodeReport} from './index.js'
const events=['review','publish','edit','publish'].map((step,seq)=>
  ({stream:'demo',id:seq+1,step,seq}))
const policy={scope:'demo',complete:true,
  rules:[{id:'publish-check',before:'publish',require:['review'],reset:'edit'}]}
console.log(inspect(events,policy))

// FL-05: sequences 4 and 5 were lost. A hidden edit could have reset the cycle, so publish 7 (seq 6)
// is unknown, not observed. The explicit edit and fresh review after it restore publish 10 only.
const late=[...events,
  ...[[6,'publish'],[7,'edit'],[8,'review'],[9,'publish']].map(([seq,step])=>({stream:'demo',id:seq+1,step,seq}))]
const window=inspectWindow(late,policy,{missing:[[4,5]]})
console.log('window', window.checks.map(c=>`${c.trigger}:${c.status}${c.hidden?` hidden ${c.hidden}`:''}`).join(', '),
  '| coverage missing', JSON.stringify(window.coverage.missing))

// FL-07: replay in two calls. The snapshot is plain JSON, stored as text between calls.
let snapshot=createSnapshot(policy)
const checks=[]
for (const [chunk,missing] of [[late.slice(0,5),[[4,5]]],[late.slice(5),[]]]) {
  const step=resumeInspect(snapshot,chunk,policy,{missing})
  checks.push(...step.report.checks)
  snapshot=JSON.parse(JSON.stringify(step.snapshot))
}
console.log('incremental equals batch:', JSON.stringify(checks)===JSON.stringify(window.checks),
  '| lastSeq', snapshot.lastSeq)

// FL-06: encode within an explicit byte budget, or fail before building the text.
const text=encodeReport(window,{maxOutputBytes:4096,space:2})
console.log('encoded bytes', Buffer.byteLength(text))
try { encodeReport(window,{maxOutputBytes:64}) } catch (error) { console.log('budget 64:', error.code) }

// FL-08: review 2 is replayed after the edit, in a later call. It cannot count as a fresh approval.
const before=[['review',2],['review',5],['edit',3]].map(([step,id],seq)=>({stream:'demo',id,step,seq}))
const replayed=[{stream:'demo',id:2,step:'review',seq:3},{stream:'demo',id:4,step:'publish',seq:4}]
const held=resumeInspect(createSnapshot(policy),before,policy).snapshot
try { resumeInspect(held,replayed,policy) } catch (error) { console.log('replayed review:', error.code) }
// With no room to remember it, the check is unknown and names the review. It is never observed.
const tiny=resumeInspect(createSnapshot(policy,{maxIdentityEntries:0}),before,policy).snapshot
const doubt=resumeInspect(tiny,replayed,policy).report.checks[0]
console.log('beyond the horizon:', doubt.status, JSON.stringify(doubt.identity.unverified))
