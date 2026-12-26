#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createBridge, pappaiCall } from '../src/bridge.mjs';

const USAGE = 'Usage: pappai-mcp-bridge --node NODE [--lease LEASE] [--method mcp.use] [--tools JSON]';
let values, input = {};
try {
  ({values} = parseArgs({options: {node: {type: 'string'}, lease: {type: 'string'}, method: {type: 'string'}, tools: {type: 'string'}}}));
  if (!values.node) throw new Error('--node is required');
  if (values.tools) input = {tools: JSON.parse(values.tools)};
} catch (e) {
  console.error(`error: ${e.message}\n${USAGE}`);
  process.exit(2);
}
const log = message => console.error(`[pappai-mcp-bridge] ${message}`);
const {exitCode, error} = await createBridge({input: process.stdin, output: process.stdout, log,
  connect: pappaiCall({lease: values.lease, node: values.node, method: values.method, input})});
if (error) log(`${error.code}: ${error.message ?? ''}`);
process.stdout.write('', () => process.exit(exitCode));
