import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SKYBRIDGE_EVENT_SCOPES } from '../server/eventBus.js';
const string = { type: 'string' };
const integer = { type: 'integer', minimum: 0 };
const positiveInteger = { type: 'integer', minimum: 1 };
const boolean = { type: 'boolean' };
const status = { type: 'integer', minimum: 100, maximum: 599 };
const headers = { type: 'object', additionalProperties: string };
const id = { ...string, pattern: '^[A-Za-z0-9_-]{6,80}$' };
const frame = (kind, fields, optional = []) => ({
    type: 'object',
    properties: { kind: { const: kind }, reqId: id, ...fields },
    required: ['kind', 'reqId', ...Object.keys(fields).filter((field) => !optional.includes(field))]
});
const frames = {
    http_req: frame('http_req', { method: string, path: string, headers, body: string, stream: boolean }, ['headers', 'body', 'stream']),
    http_res: frame('http_res', { status, headers, body: string }),
    http_stream_start: frame('http_stream_start', { status, headers }),
    http_stream_chunk: frame('http_stream_chunk', { seq: positiveInteger, data: { ...string, contentEncoding: 'base64', maxLength: 21848 } }),
    http_stream_ack: frame('http_stream_ack', { seq: positiveInteger }),
    http_stream_end: frame('http_stream_end', { error: string }, ['error']),
    http_abort: frame('http_abort', {})
};
const eventControl = (type, fields) => ({
    type: 'object',
    properties: { type: { const: type }, ts: integer, ...fields },
    required: ['type', 'ts', ...Object.keys(fields)]
});
export const skybridgeEventSchema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'Skybridge Event',
    oneOf: [
        {
            type: 'object', required: ['seq', 'ts', 'scope', 'id', 'event'],
            properties: { seq: positiveInteger, ts: integer, scope: { enum: SKYBRIDGE_EVENT_SCOPES }, id: string, event: { type: 'object' } }
        },
        eventControl('connected', { latestSeq: integer, oldestAvailableSeq: integer }),
        eventControl('stream_gap', { requestedAfterSeq: integer, oldestAvailableSeq: integer, latestSeq: integer }),
        eventControl('heartbeat', { latestSeq: integer })
    ]
};
const workspace = {
    type: 'object', required: ['id', 'name', 'isDefault'], properties: { id: string, name: string, isDefault: boolean }
};
const workspaceList = { type: 'array', items: workspace };
const jsonResponse = (description, schema) => ({ description, content: { 'application/json': { schema } } });
const workspaceInfo = { ok: boolean, defaultProjectId: string, workspaces: workspaceList };
const sessionResource = jsonResponse('Conversation information', { type: 'object' });
const conversationStream = { description: 'Conversation frames', content: { 'application/x-ndjson': { schema: string } } };
const eventStream = {
    description: 'Stream of event records',
    content: {
        'application/x-ndjson': { schema: string },
        'text/event-stream': { schema: string }
    }
};
const sessionParameter = { name: 'sessionId', in: 'path', required: true, schema: string };
const cursor = { name: 'afterSeq', in: 'query', schema: integer };
export const skybridgeOpenApi = {
    openapi: '3.1.0',
    info: { title: 'Causyne Skybridge', version: '2.0.0' },
    security: [{ SkybridgeBearer: [] }],
    paths: {
        '/api/v2/info': { get: { operationId: 'getInfo', responses: { '200': jsonResponse('Host and workspace capabilities', {
                        type: 'object', required: ['ok', 'apiVersion', 'version', 'defaultProjectId', 'workspaces', 'latestEventSeq', 'capabilities'],
                        properties: { ...workspaceInfo, apiVersion: { const: 2 }, version: string, latestEventSeq: integer, capabilities: { type: 'object', additionalProperties: boolean } }
                    }) } } },
        '/api/v2/workspaces': { get: { operationId: 'listWorkspaces', responses: { '200': jsonResponse('Allowlisted workspaces', {
                        type: 'object', required: ['ok', 'defaultProjectId', 'workspaces'], properties: workspaceInfo
                    }) } } },
        '/api/v2/events': {
            get: {
                operationId: 'streamEvents',
                parameters: [cursor, { name: 'Last-Event-ID', in: 'header', schema: integer }, { name: 'scopes', in: 'query', schema: string }],
                responses: { '200': eventStream },
                'x-event-record-schema': { $ref: 'causyne-skybridge-v2.events.schema.json' }
            }
        },
        '/api/sessions': { get: { operationId: 'listSessions', responses: { '200': sessionResource } } },
        '/api/sessions/{sessionId}': { get: { operationId: 'getSession', parameters: [sessionParameter], responses: { '200': sessionResource } } },
        '/api/sessions/{sessionId}/stream': { get: { operationId: 'streamSession', parameters: [sessionParameter, cursor], responses: { '200': conversationStream } } },
        '/api/chat': {
            post: {
                operationId: 'streamChat',
                requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['prompt'], properties: { prompt: string, sessionId: string } } } } },
                responses: { '200': conversationStream }
            }
        }
    },
    components: { securitySchemes: { SkybridgeBearer: { type: 'http', scheme: 'bearer' } } },
    'x-causyne-ipc': { http: { oneOf: Object.values(frames) }, pairing: { version: 1, scheme: 'causyne', relayRoomField: 'c' } }
};
const invocation = process.argv[1];
if (invocation && pathToFileURL(invocation).href === import.meta.url) {
    const files = [
        ['causyne-skybridge-v2.openapi.json', skybridgeOpenApi],
        ['causyne-skybridge-v2.events.schema.json', skybridgeEventSchema]
    ];
    for (const [name, definition] of files) {
        const target = new URL(name, import.meta.url);
        const expected = `${JSON.stringify(definition, null, 2)}\n`;
        if (process.argv.includes('--write')) {
            writeFileSync(target, expected, 'utf8');
        }
        else if (readFileSync(target, 'utf8') !== expected) {
            process.stderr.write(`${name} is out of date. Run npm run contract:generate.\n`);
            process.exitCode = 1;
        }
    }
}
