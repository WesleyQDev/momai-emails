// Global host helpers available to the worker runtime.
// Node.js globals (process, require, module, __dirname) come from @types/node.

declare const momai: {
  readonly [key: string]: unknown
}
