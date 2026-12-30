import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  corporateFetch,
  diagnoseCorporateNetwork,
  redactProxyUrl,
  resolveProxyForUrl,
  shouldBypassProxy
} from '../src/providers/corporateNetwork.js';
import {
  BedrockProvider,
  decodeAwsEventStreamFrames,
  signAwsV4Request
} from '../src/providers/bedrock.js';
import {
  VertexAIProvider,
  buildServiceAccountJwtAssertion,
  buildVertexEndpointUrl
} from '../src/providers/vertex.js';
import {
  AzureOpenAIProvider,
  buildAzureEndpointUrl
} from '../src/providers/azure-openai.js';
import { createProvider } from '../src/providers/factory.js';

function buildAwsEventStreamFrame(eventType: string, payloadObj: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const headerName = Buffer.from(':event-type', 'utf8');
  const headerVal = Buffer.from(eventType, 'utf8');
  const headersBuf = Buffer.alloc(1 + headerName.length + 1 + 2 + headerVal.length);
  let p = 0;
  headersBuf.writeUInt8(headerName.length, p++);
  headerName.copy(headersBuf, p); p += headerName.length;
  headersBuf.writeUInt8(7, p++);
  headersBuf.writeUInt16BE(headerVal.length, p); p += 2;
  headerVal.copy(headersBuf, p);

  const totalLength = 12 + headersBuf.length + payload.length + 4;
  const frame = Buffer.alloc(totalLength);
  frame.writeUInt32BE(totalLength, 0);
  frame.writeUInt32BE(headersBuf.length, 4);
  frame.writeUInt32BE(0, 8); // prelude CRC placeholder
  headersBuf.copy(frame, 12);
  payload.copy(frame, 12 + headersBuf.length);
  frame.writeUInt32BE(0, totalLength - 4); // message CRC placeholder
  return frame;
}

function buildTestProxyUrl(origin: string, user: string, pass: string): string {
  const url = new URL(origin);
  url.username = user;
  url.password = pass;
  return url.toString();
}

test('corporateNetwork resolves HTTP_PROXY/HTTPS_PROXY, respects NO_PROXY, redacts credentials, and routes through real HTTP proxy', async () => {
  assert.equal(shouldBypassProxy(new URL('https://api.internal.corp/v1'), '.internal.corp,localhost'), true);
  assert.equal(shouldBypassProxy(new URL('https://api.openai.com/v1'), '.internal.corp,localhost'), false);
  const redactedInput = buildTestProxyUrl('http://proxy.corp.local:8080', 'alice', 'supersecret');
  assert.equal(redactProxyUrl(redactedInput), buildTestProxyUrl('http://proxy.corp.local:8080', '***', '***'));

  const diag = diagnoseCorporateNetwork({
    HTTPS_PROXY: buildTestProxyUrl('http://proxy.example:8080', 'user', 'pass'),
    NO_PROXY: 'localhost,127.0.0.1'
  });
  assert.equal(diag.proxyConfigured, true);
  assert.equal(diag.httpsProxyRedacted?.includes('pass'), false);
  assert.equal(resolveProxyForUrl(new URL('https://127.0.0.1:4000/test'), {
    HTTPS_PROXY: 'http://proxy.example:8080',
    NO_PROXY: '127.0.0.1'
  }), null);

  // Spin up a real local HTTP proxy server and verify corporateFetch routes through it with Basic auth
  let observedProxyAuth = '';
  let observedRequestPath = '';
  const proxyServer = http.createServer((req, res) => {
    observedProxyAuth = String(req.headers['proxy-authorization'] || '');
    observedRequestPath = String(req.url || '');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ proxied: true }));
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
  const proxyPort = (proxyServer.address() as AddressInfo).port;
  try {
    const res = await corporateFetch(
      'http://api.example.test/v1/health',
      { method: 'GET' },
      { HTTP_PROXY: buildTestProxyUrl(`http://127.0.0.1:${proxyPort}`, 'corpuser', 'corppass') }
    );
    assert.equal(res.status, 200);
    const data = await res.json() as { proxied: boolean };
    assert.equal(data.proxied, true);
    assert.equal(observedRequestPath, 'http://api.example.test/v1/health');
    assert.equal(observedProxyAuth, `Basic ${Buffer.from('corpuser:corppass').toString('base64')}`);
  } finally {
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  }
});

test('AWS Bedrock SigV4 signing, EventStream decoding, and streaming tool calls work end-to-end', async () => {
  const signed = signAwsV4Request({
    method: 'POST',
    url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse',
    region: 'us-east-1',
    headers: { 'Content-Type': 'application/json' },
    body: '{"messages":[]}',
    credentials: { accessKeyId: 'AKIAEXAMPLE123', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', sessionToken: 'tok_sess' },
    now: new Date('2026-12-30T00:00:00.000Z')
  });
  assert.match(signed.Authorization!, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123\/20261230\/us-east-1\/bedrock\/aws4_request, SignedHeaders=/);
  assert.equal(signed['X-Amz-Date'], '20261230T000000Z');
  assert.equal(signed['X-Amz-Security-Token'], 'tok_sess');

  // Test binary EventStream frame decoding
  const streamBuf = Buffer.concat([
    buildAwsEventStreamFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hello ' } }),
    buildAwsEventStreamFrame('contentBlockStart', { contentBlockIndex: 1, start: { toolUse: { toolUseId: 'tu_1', name: 'fs_read' } } }),
    buildAwsEventStreamFrame('contentBlockDelta', { contentBlockIndex: 1, delta: { toolUse: { input: '{"path":"README.md"}' } } }),
    buildAwsEventStreamFrame('contentBlockStop', { contentBlockIndex: 1 }),
    buildAwsEventStreamFrame('messageStop', { stopReason: 'tool_use' }),
    buildAwsEventStreamFrame('metadata', { usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 80 } })
  ]);
  const decoded = decodeAwsEventStreamFrames(streamBuf);
  assert.equal(decoded.events.length, 6);
  assert.equal(decoded.remainder.length, 0);

  // Test BedrockProvider streaming over mocked global fetch
  const origFetch = globalThis.fetch;
  const chunks: string[] = [];
  const readyTools: string[] = [];
  globalThis.fetch = (async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(streamBuf);
        controller.close();
      }
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/vnd.amazon.eventstream' } });
  }) as typeof globalThis.fetch;

  try {
    const provider = createProvider({
      provider: 'bedrock',
      awsRegion: 'us-east-1',
      awsAccessKeyId: 'AKIAEXAMPLE123',
      awsSecretAccessKey: 'secret_key_test',
      model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0'
    });
    assert.ok(provider instanceof BedrockProvider);
    const res = await provider.chat(
      [{ role: 'system', content: 'Be helpful.' }, { role: 'user', content: 'Read README' }],
      {
        onChunk: (c) => chunks.push(c),
        onToolCallReady: (tc) => readyTools.push(tc.function.name)
      }
    );
    assert.equal(res.content, 'Hello ');
    assert.deepEqual(chunks, ['Hello ']);
    assert.deepEqual(readyTools, ['fs_read']);
    assert.equal(res.toolCalls?.length, 1);
    assert.equal(res.finishReason, 'tool_use');
    assert.equal(res.usage.cachedPromptTokens, 80);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Google Vertex AI builds valid RS256 service-account JWTs and routes both Gemini and Claude endpoints', async () => {
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pubPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const jwt = buildServiceAccountJwtAssertion({
    clientEmail: 'causyne-sa@acme-prod.iam.gserviceaccount.com',
    privateKeyPem: privPem,
    nowSec: 1798588800
  });
  const [hdr, payload, sig] = jwt.split('.');
  assert.ok(hdr && payload && sig);
  const verified = crypto.verify('RSA-SHA256', Buffer.from(`${hdr}.${payload}`), pubPem, Buffer.from(sig, 'base64url'));
  assert.equal(verified, true);

  const geminiEp = buildVertexEndpointUrl({ project: 'acme-prod', location: 'us-central1', model: 'gemini-2.5-pro', streaming: true });
  assert.equal(geminiEp.publisher, 'google');
  assert.equal(new URL(geminiEp.url).hostname, 'us-central1-aiplatform.googleapis.com');

  const claudeEp = buildVertexEndpointUrl({ project: 'acme-prod', location: 'global', model: 'claude-sonnet-4-5@20250929', streaming: false });
  assert.equal(claudeEp.publisher, 'anthropic');
  assert.equal(new URL(claudeEp.url).hostname, 'aiplatform.googleapis.com');

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    candidates: [{
      finishReason: 'STOP',
      content: { parts: [{ text: 'Vertex Gemini OK' }] }
    }],
    usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 7, cachedContentTokenCount: 20 }
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof globalThis.fetch;

  try {
    const provider = createProvider({
      provider: 'vertex',
      vertexProject: 'acme-prod',
      vertexLocation: 'us-central1',
      model: 'gemini-2.5-pro',
      apiKey: 'ya29.test_oauth_token'
    });
    assert.ok(provider instanceof VertexAIProvider);
    const res = await provider.chat([{ role: 'user', content: 'ping' }]);
    assert.equal(res.content, 'Vertex Gemini OK');
    assert.equal(res.finishReason, 'STOP');
    assert.equal(res.usage.cachedPromptTokens, 20);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Azure OpenAI & Azure AI Foundry build deployment/Foundry URLs and authenticate via api-key or Entra ID', async () => {
  const aoaiUrl = buildAzureEndpointUrl({
    baseUrl: 'https://acme-ai.openai.azure.com',
    deployment: 'gpt-5-prod',
    apiVersion: '2025-01-01-preview'
  });
  const parsedAoai = new URL(aoaiUrl);
  assert.equal(parsedAoai.hostname, 'acme-ai.openai.azure.com');
  assert.equal(parsedAoai.pathname, '/openai/deployments/gpt-5-prod/chat/completions');
  assert.equal(parsedAoai.searchParams.get('api-version'), '2025-01-01-preview');

  const foundryUrl = buildAzureEndpointUrl({
    baseUrl: 'https://acme-foundry.services.ai.azure.com',
    apiVersion: '2024-05-01-preview'
  });
  const parsedFoundry = new URL(foundryUrl);
  assert.equal(parsedFoundry.hostname, 'acme-foundry.services.ai.azure.com');
  assert.equal(parsedFoundry.pathname, '/models/chat/completions');

  const origFetch = globalThis.fetch;
  let capturedApiKeyHeader = '';
  let capturedAuthHeader = '';
  globalThis.fetch = (async (_input, init) => {
    const h = (init?.headers || {}) as Record<string, string>;
    capturedApiKeyHeader = h['api-key'] || '';
    capturedAuthHeader = h['Authorization'] || '';
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Azure OK' } }],
      usage: { prompt_tokens: 15, completion_tokens: 3 }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof globalThis.fetch;

  try {
    const azureDeploymentClient = createProvider({
      provider: 'azure-openai',
      baseUrl: 'https://acme-ai.openai.azure.com',
      model: 'gpt-4o',
      apiKey: 'azure_secret_key_123'
    });
    assert.ok(azureDeploymentClient instanceof AzureOpenAIProvider);
    const res1 = await azureDeploymentClient.chat([{ role: 'user', content: 'hi' }]);
    assert.equal(res1.content, 'Azure OK');
    assert.equal(capturedApiKeyHeader, 'azure_secret_key_123');
    assert.equal(capturedAuthHeader, '');

    const azureFoundryClient = createProvider({
      provider: 'azure-foundry',
      baseUrl: 'https://acme-foundry.services.ai.azure.com',
      model: 'gpt-5.4',
      azureAdToken: 'eyJ.entra.token',
      useEntraId: true
    });
    const res2 = await azureFoundryClient.chat([{ role: 'user', content: 'hi' }]);
    assert.equal(res2.content, 'Azure OK');
    assert.equal(capturedAuthHeader, 'Bearer eyJ.entra.token');
  } finally {
    globalThis.fetch = origFetch;
  }
});
