/**
 * @file src/mcp/mcpServer.ts
 * Causyne Agent — Governed General MCP Stdio Server (`causyne mcp serve`)
 *
 * Exposes workspace file, search, diff, repo-map, edit, patch, and policy inspection tools
 * over standard JSON-RPC 2.0 MCP stdio framing (supports both newline-delimited NDJSON and
 * LSP/MCP Content-Length framing). Every tool invocation enforces Sandbox workspace boundaries,
 * Enterprise Policy rules, and tamper-evident AuditLog recording.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getPackageVersion } from '../version.js';
import { Sandbox } from '../sandbox.js';
import { evaluateEnterprisePolicy, formatEnterprisePolicyReport } from '../enterprisePolicy.js';
import { auditLog } from '../auditLog.js';
import { fsRead } from '../tools/fsRead.js';
import { fsList } from '../tools/fsList.js';
import { fsFind } from '../tools/fsFind.js';
import { fsEdit } from '../tools/fsEdit.js';
import { applyPatch } from '../tools/applyPatch.js';
import { codeSearcher } from '../tools/codeSearcher.js';
import { collectWorkingTreeDiff } from '../diffReview.js';
import { buildRepoMap } from '../codebase/repoMap.js';
const MCP_PROTOCOL_VERSION = '2024-11-05';
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const SERVER_TOOLS = [
    {
        name: 'fs_read',
        description: 'Read a file inside the Causyne workspace with optional startLine and endLine.',
        readOnly: true,
        inputSchema: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Workspace-relative or absolute path inside the workspace.' },
                startLine: { type: 'integer' },
                endLine: { type: 'integer' }
            },
            required: ['path']
        }
    },
    {
        name: 'fs_list',
        description: 'List files and directories inside the Causyne workspace.',
        readOnly: true,
        inputSchema: {
            type: 'object',
            properties: { path: { type: 'string' } }
        }
    },
    {
        name: 'fs_find',
        description: 'Find files by glob pattern inside the Causyne workspace.',
        readOnly: true,
        inputSchema: {
            type: 'object',
            properties: {
                pattern: { type: 'string' },
                path: { type: 'string' }
            },
            required: ['pattern']
        }
    },
    {
        name: 'code_search',
        description: 'Search text or symbols across workspace files.',
        readOnly: true,
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                path: { type: 'string' }
            },
            required: ['query']
        }
    },
    {
        name: 'git_diff',
        description: 'Inspect structured Git working-tree or staged diff.',
        readOnly: true,
        inputSchema: {
            type: 'object',
            properties: {
                staged: { type: 'boolean' },
                file: { type: 'string' }
            }
        }
    },
    {
        name: 'repo_map',
        description: 'Generate a PageRank-ranked repository architecture and symbol map.',
        readOnly: true,
        inputSchema: {
            type: 'object',
            properties: { maxChars: { type: 'integer' } }
        }
    },
    {
        name: 'enterprise_policy_status',
        description: 'Inspect active enterprise governance policy rules for the workspace.',
        readOnly: true,
        inputSchema: { type: 'object', properties: {} }
    },
    {
        name: 'fs_edit',
        description: 'Perform a surgical text replacement in a workspace file (subject to enterprise policy).',
        readOnly: false,
        inputSchema: {
            type: 'object',
            properties: {
                path: { type: 'string' },
                oldText: { type: 'string' },
                newText: { type: 'string' }
            },
            required: ['path', 'oldText', 'newText']
        }
    },
    {
        name: 'apply_patch',
        description: 'Apply a structured V4A multi-file patch inside the workspace (subject to enterprise policy).',
        readOnly: false,
        inputSchema: {
            type: 'object',
            properties: { patch: { type: 'string' } },
            required: ['patch']
        }
    }
];
export class CausyneMcpServer {
    workspaceRoot;
    readOnly;
    sandbox;
    input;
    output;
    buffer = Buffer.alloc(0);
    useContentLengthFraming = false;
    started = false;
    constructor(options = {}) {
        this.workspaceRoot = path.resolve(options.workspaceRoot || process.cwd());
        this.readOnly = options.readOnly === true;
        this.sandbox = new Sandbox({
            workspaceRoot: this.workspaceRoot,
            permissionPreset: this.readOnly ? 'read-only' : 'workspace-write'
        });
        this.input = options.input ?? process.stdin;
        this.output = options.output ?? process.stdout;
    }
    getExposedTools() {
        return SERVER_TOOLS.filter((t) => !this.readOnly || t.readOnly);
    }
    writeMessage(message) {
        const json = JSON.stringify(message);
        if (this.useContentLengthFraming) {
            const byteLen = Buffer.byteLength(json, 'utf8');
            this.output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
        }
        else {
            this.output.write(`${json}\n`);
        }
    }
    async handleRequest(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
        }
        const req = raw;
        const id = req.id !== undefined ? req.id : null;
        const method = typeof req.method === 'string' ? req.method : '';
        // Notifications (no id) require no response
        if (req.id === undefined) {
            return null;
        }
        if (method === 'initialize') {
            auditLog.setContext({ workspace: this.workspaceRoot });
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion: MCP_PROTOCOL_VERSION,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'causyne-agent', version: getPackageVersion() }
                }
            };
        }
        if (method === 'ping') {
            return { jsonrpc: '2.0', id, result: {} };
        }
        if (method === 'tools/list') {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    tools: this.getExposedTools().map((t) => ({
                        name: t.name,
                        description: t.description,
                        inputSchema: t.inputSchema
                    }))
                }
            };
        }
        if (method === 'tools/call') {
            const params = req.params && typeof req.params === 'object' ? req.params : {};
            const toolName = typeof params.name === 'string' ? params.name.trim() : '';
            const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
                ? params.arguments
                : {};
            const descriptor = this.getExposedTools().find((t) => t.name === toolName);
            if (!descriptor) {
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        isError: true,
                        content: [{ type: 'text', text: `Unknown or disabled MCP tool: ${toolName}` }]
                    }
                };
            }
            // Enforce Enterprise Policy + Sandbox before executing any tool
            const policyDecision = evaluateEnterprisePolicy({
                tool: toolName,
                args,
                workspaceRoot: this.workspaceRoot
            });
            if (policyDecision.effect === 'deny') {
                auditLog.log({ event: 'mcp_server_tool_denied', tool: toolName, reason: policyDecision.reason });
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        isError: true,
                        content: [{ type: 'text', text: policyDecision.reason }]
                    }
                };
            }
            const sandboxVerdict = this.sandbox.validate(toolName, args);
            if (!sandboxVerdict.allowed) {
                auditLog.log({ event: 'mcp_server_sandbox_denied', tool: toolName, reason: sandboxVerdict.reason });
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        isError: true,
                        content: [{ type: 'text', text: sandboxVerdict.reason || 'Blocked by Causyne Sandbox.' }]
                    }
                };
            }
            try {
                const outputText = await this.executeTool(toolName, args);
                auditLog.log({ event: 'mcp_server_tool_ok', tool: toolName });
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: [{ type: 'text', text: outputText }]
                    }
                };
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                auditLog.log({ event: 'mcp_server_tool_error', tool: toolName, reason: msg });
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        isError: true,
                        content: [{ type: 'text', text: msg }]
                    }
                };
            }
        }
        return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` }
        };
    }
    async executeTool(name, args) {
        const ctx = { workspaceRoot: this.workspaceRoot };
        if (name === 'fs_read') {
            const res = await fsRead.execute(args, ctx);
            return JSON.stringify(res);
        }
        if (name === 'fs_list') {
            const res = await fsList.execute(args, ctx);
            return JSON.stringify(res);
        }
        if (name === 'fs_find') {
            const res = await fsFind.execute(args, ctx);
            return JSON.stringify(res);
        }
        if (name === 'code_search') {
            const res = await codeSearcher.execute(args, ctx);
            return JSON.stringify(res);
        }
        if (name === 'fs_edit') {
            const res = await fsEdit.execute(args, ctx);
            return JSON.stringify(res);
        }
        if (name === 'apply_patch') {
            const res = await applyPatch.execute(args, ctx);
            return JSON.stringify(res);
        }
        if (name === 'git_diff') {
            const diff = collectWorkingTreeDiff(this.workspaceRoot, {
                staged: args.staged === true,
                filePath: typeof args.file === 'string' ? args.file : undefined
            });
            return JSON.stringify(diff);
        }
        if (name === 'repo_map') {
            const maxChars = typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)
                ? Math.max(500, Math.min(32000, Math.floor(args.maxChars)))
                : 6000;
            const map = buildRepoMap(this.workspaceRoot, { maxChars });
            return map.rendered;
        }
        if (name === 'enterprise_policy_status') {
            return formatEnterprisePolicyReport(this.workspaceRoot).text;
        }
        throw new Error(`Unsupported tool: ${name}`);
    }
    start() {
        if (this.started)
            return Promise.resolve();
        this.started = true;
        return new Promise((resolve) => {
            const processBuffer = () => {
                while (this.buffer.length > 0) {
                    // Check for LSP/MCP Content-Length header framing
                    const headerText = this.buffer.subarray(0, Math.min(this.buffer.length, 64)).toString('ascii');
                    if (/^content-length:/i.test(headerText)) {
                        const sepIdx = this.buffer.indexOf('\r\n\r\n');
                        if (sepIdx === -1)
                            return;
                        const headerBlock = this.buffer.subarray(0, sepIdx).toString('ascii');
                        const lenMatch = /content-length:\s*(\d+)/i.exec(headerBlock);
                        if (!lenMatch) {
                            this.buffer = Buffer.alloc(0);
                            return;
                        }
                        const contentLen = Number.parseInt(lenMatch[1], 10);
                        const totalNeed = sepIdx + 4 + contentLen;
                        if (this.buffer.length < totalNeed)
                            return;
                        this.useContentLengthFraming = true;
                        const bodyJson = this.buffer.subarray(sepIdx + 4, totalNeed).toString('utf8');
                        this.buffer = this.buffer.subarray(totalNeed);
                        this.dispatchRawJson(bodyJson);
                        continue;
                    }
                    const nlIdx = this.buffer.indexOf(0x0a);
                    if (nlIdx === -1)
                        return;
                    const line = this.buffer.subarray(0, nlIdx).toString('utf8').trim();
                    this.buffer = this.buffer.subarray(nlIdx + 1);
                    if (line)
                        this.dispatchRawJson(line);
                }
            };
            this.input.on('data', (chunk) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
                if (this.buffer.length + buf.length > MAX_BUFFER_BYTES) {
                    this.buffer = Buffer.alloc(0);
                    return;
                }
                this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, buf]) : buf;
                processBuffer();
            });
            this.input.once('end', () => resolve());
            this.input.once('close', () => resolve());
        });
    }
    dispatchRawJson(rawJson) {
        let parsed;
        try {
            parsed = JSON.parse(rawJson);
        }
        catch {
            this.writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
            return;
        }
        void this.handleRequest(parsed).then((response) => {
            if (response)
                this.writeMessage(response);
        });
    }
}
export async function runCausyneMcpServer(options = {}) {
    if (options.workspaceRoot && !fs.existsSync(options.workspaceRoot)) {
        throw new Error(`Workspace directory does not exist: ${options.workspaceRoot}`);
    }
    const server = new CausyneMcpServer(options);
    await server.start();
}
