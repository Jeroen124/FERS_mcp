// stdout is the JSON-RPC channel of a stdio MCP server: one stray console.log
// from any library corrupts the stream and the client drops the connection.
// main.ts imports this module first, before anything that could log.
const toStderr = (...args: unknown[]) => console.error(...args);
console.log = toStderr;
console.info = toStderr;
console.debug = toStderr;
console.warn = toStderr;

export {};
