export type Key = string | number
export type Event = {id: Key; stream: string; step: string; seq: number}
export type Base = {scope: string; complete: boolean}
export type Rule = {id: string; before: string; require: readonly string[]; reset?: string}
export type Policy = Base & {rules: readonly Rule[]}
export type Check = {
  rule: string; trigger: Key; reset: Key | null
  evidence: {step: string; id: Key}[]; missing: string[]
  status: 'unknown' | 'gap' | 'observed'
}
export type Report = {complete: boolean; checks: Check[]; untriggered: string[]}
export function inspect(events: readonly Event[], policy: Policy): Report
export function discover(events: readonly Event[], options: Base & {expected: readonly string[]}): {
  complete: boolean; path: string[]
  findings: {kind:'repeat'|'backtrack'|'unexpected'|'unobserved'|'coverage_unknown'; step:string}[]
}
