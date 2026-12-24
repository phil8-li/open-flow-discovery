import type {FlowStore, StoredFlow} from './index.js'

/**
 * Files for openFlow, Node.js only. Each record is synced before append resolves. One process may
 * write a stream at a time; there is no lock and `expectedBatch` is ignored (no compare-and-set).
 * Call close when done.
 */
export function createFileStore(directory: string): FlowStore & Readonly<{
  load(stream: string): Promise<StoredFlow>
  append(stream: string, record: string): Promise<void>
  checkpoint(stream: string, text: string): Promise<void>
  close(): Promise<void>
}>
