import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

import {
  PluginsFactory,
  assessRoute,
  estimateServiceCosts,
  estimateToolSchemaTokens,
  formatMcpDisclosure,
  findExistingCapability,
  type ServiceDescriptor,
  type RouteKind
} from '../src/pluginsFactory/index.js';
import { pluginsFactoryTool } from '../src/tools/pluginsFactory.js';

test('PluginsFactory: estimateToolSchemaTokens correctly measures schema footprint', () => {
  const emptyTokens = estimateToolSchemaTokens({ type: 'object' });
  assert.ok(emptyTokens >= 15, 'empty schema has baseline token count');

  const detailedSchema = {
    type: 'object' as const,
    properties: {
      url: { type: 'string', description: 'Remote resource target address' },
      retries: { type: 'number', description: 'Maximum retry count' },
      payload: {
        type: 'object',
        properties: {
          data: { type: 'array', items: { type: 'string' } }
        }
      }
    },
    required: ['url']
  };

  const detailedTokens = estimateToolSchemaTokens(detailedSchema);
  assert.ok(detailedTokens > emptyTokens, 'detailed schema consumes more tokens than empty schema');
});

test('PluginsFactory: estimateServiceCosts calculates lean native footprint vs heavy MCP', () => {
  const service: ServiceDescriptor = {
    name: 'test-api',
    description: 'Test API service',
    serviceKind: 'http_api',
    tools: [
      {
        name: 'query',
        description: 'Run query',
        parameters: {
          type: 'object',
          properties: {
            q: { type: 'string' }
          }
        }
      }
    ]
  };

  const comparison = estimateServiceCosts(service);
  assert.ok(comparison.nativePlugin.estimatedSchemaTokens > 0);
  assert.ok(comparison.mcpServer.estimatedSchemaTokens > comparison.nativePlugin.estimatedSchemaTokens);
  assert.ok(comparison.mcpServer.relativeCostMultiplier >= 3.0, 'MCP has at least 3x relative overhead');
  assert.equal(comparison.mcpServer.isLongRunningProcess, true);
  assert.equal(comparison.nativePlugin.isLongRunningProcess, false);

  const disclosure = formatMcpDisclosure('test-api', comparison);
  assert.ok(disclosure.includes('Token Economy Disclosure: test-api'));
  assert.ok(disclosure.includes('Model Context Protocol (MCP) servers incur higher token consumption'));
  assert.ok(disclosure.includes('Causyne will faithfully implement and configure the MCP server'));

  const emptyComparison = estimateServiceCosts({
    name: 'empty-tools',
    description: 'No declared tools',
    serviceKind: 'custom',
    tools: []
  });
  assert.equal(emptyComparison.nativePlugin.estimatedSchemaTokens, 50);
  assert.ok(emptyComparison.mcpServer.estimatedSchemaTokens > emptyComparison.nativePlugin.estimatedSchemaTokens);
});

test('PluginsFactory: route strategy selects lean native plugin for HTTP and CLI services', () => {
  const httpService: ServiceDescriptor = {
    name: 'github-rest',
    description: 'GitHub REST API',
    serviceKind: 'http_api',
    endpoint: 'https://api.github.com',
    tools: [
      {
        name: 'get_repo',
        description: 'Get repository info',
        parameters: { type: 'object', properties: { owner: { type: 'string' }, repo: { type: 'string' } } }
      }
    ]
  };

  const httpProposal = assessRoute(httpService);
  assert.equal(httpProposal.recommendedRoute, 'native_plugin');
  assert.equal(httpProposal.userConsentRequired, false);

  const cliService: ServiceDescriptor = {
    name: 'ffmpeg-wrapper',
    description: 'FFmpeg command line wrapper',
    serviceKind: 'cli',
    cliBinary: 'ffmpeg',
    tools: [
      {
        name: 'transcode',
        description: 'Transcode media file',
        parameters: { type: 'object', properties: { input: { type: 'string' }, output: { type: 'string' } } }
      }
    ]
  };

  const cliProposal = assessRoute(cliService);
  assert.equal(cliProposal.recommendedRoute, 'native_plugin');
});

test('PluginsFactory: route strategy selects python_bridge for Python SDK services', () => {
  const pythonService: ServiceDescriptor = {
    name: 'blender-cycles-worker',
    description: 'Blender 3D scene automation',
    serviceKind: 'python_sdk',
    pythonModule: 'bpy',
    tools: [
      {
        name: 'render_scene',
        description: 'Render blender scene',
        parameters: { type: 'object', properties: { blendFile: { type: 'string' } } }
      }
    ]
  };

  const proposal = assessRoute(pythonService);
  assert.equal(proposal.recommendedRoute, 'python_bridge');
  assert.ok(proposal.reason.includes('Python bridge'));
});

test('PluginsFactory: route strategy honors explicit user preference override', () => {
  const service: ServiceDescriptor = {
    name: 'custom-service',
    description: 'Custom service with multiple possibilities',
    serviceKind: 'http_api',
    tools: [
      {
        name: 'fetch_data',
        description: 'Fetch data',
        parameters: { type: 'object', properties: {} }
      }
    ]
  };

  // User explicitly asks for MCP
  const mcpOverrideProposal = assessRoute(service, 'mcp_server');
  assert.equal(mcpOverrideProposal.recommendedRoute, 'mcp_server');
  assert.ok(mcpOverrideProposal.mcpDisclosure, 'includes disclosure when MCP is requested');
  assert.equal(mcpOverrideProposal.userConsentRequired, false, 'no extra consent needed when user explicitly requested it');
  assert.ok(mcpOverrideProposal.reason.includes('Honoring user explicit preference'));
});

test('PluginsFactory: discovery identifies built-in native tools', () => {
  const match = findExistingCapability('web_search');
  assert.equal(match.covered, true);
  assert.equal(match.source, 'native_tool');
  assert.equal(match.matchName, 'web_search');
});

test('PluginsFactory: discovery uses real built-in tool names', () => {
  const expected: Array<[string, string]> = [
    ['sysRun', 'sysRun'],
    ['browser act', 'browser_act'],
    ['vision inspect ui', 'vision_inspect_ui'],
    ['resolve act', 'resolve_act'],
    ['blender act', 'blender_act'],
    ['pdf read', 'pdf_read']
  ];
  for (const [query, name] of expected) {
    const match = findExistingCapability(query);
    assert.equal(match.covered, true, `${query} should be covered`);
    assert.equal(match.matchName, name);
  }
});

test('PluginsFactory: discovery ignores substrings inside unrelated words', () => {
  for (const query of ['research', 'startup', 'sqlite', 'database_query']) {
    const match = findExistingCapability(query);
    assert.equal(match.covered, false, `${query} should not match a native tool`);
  }
  assert.equal(findExistingCapability('web search').matchName, 'web_search');
});

test('PluginsFactory: invalid route preferences fall back to heuristics', () => {
  const service: ServiceDescriptor = {
    name: 'preference-probe',
    description: 'Plain HTTP integration',
    serviceKind: 'http_api',
    endpoint: 'https://api.example.com',
    tools: [{ name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }]
  };
  const proposal = assessRoute(service, 'bogus' as RouteKind);
  assert.equal(proposal.recommendedRoute, 'native_plugin');
  assert.equal(proposal.userConfirmedRoute, undefined);

  const stored: ServiceDescriptor = { ...service, userPreferredRoute: 'bogus' as RouteKind };
  assert.equal(assessRoute(stored).recommendedRoute, 'native_plugin');
});

test('PluginsFactory: Python keyword routing uses whole words', () => {
  const base: ServiceDescriptor = {
    name: 'keyword-probe',
    description: 'Plain integration',
    serviceKind: 'custom',
    tools: [{ name: 'query', description: 'Query', parameters: { type: 'object', properties: {} } }]
  };
  assert.equal(assessRoute(base).recommendedRoute, 'native_plugin');

  const pythonic = assessRoute({ ...base, name: 'pythonic-branding', description: 'A branding page' });
  assert.equal(pythonic.recommendedRoute, 'native_plugin');

  const dns = assessRoute({ ...base, name: 'dns-resolver', description: 'Resolve DNS records over HTTP' });
  assert.equal(dns.recommendedRoute, 'native_plugin');

  const davinci = assessRoute({ ...base, name: 'davinci-workflow', description: 'DaVinci Resolve automation' });
  assert.equal(davinci.recommendedRoute, 'python_bridge');

  const pytorch = assessRoute({ ...base, name: 'vision-lab', description: 'Built with PyTorch' });
  assert.equal(pytorch.recommendedRoute, 'python_bridge');
});

test('PluginsFactory: explicit service kinds outrank Python keyword heuristics', () => {
  const base: ServiceDescriptor = {
    name: 'transport-probe',
    description: 'Python pandas MCP client',
    serviceKind: 'mcp_only',
    tools: [{ name: 'query', description: 'Query', parameters: { type: 'object', properties: {} } }]
  };
  assert.equal(assessRoute(base).recommendedRoute, 'mcp_server');

  const httpApi: ServiceDescriptor = { ...base, serviceKind: 'http_api', endpoint: 'https://api.example.com' };
  assert.equal(assessRoute(httpApi).recommendedRoute, 'native_plugin');

  const cli: ServiceDescriptor = { ...base, serviceKind: 'cli', cliBinary: 'echo' };
  assert.equal(assessRoute(cli).recommendedRoute, 'native_plugin');

  const custom: ServiceDescriptor = { ...base, serviceKind: 'custom' };
  assert.equal(assessRoute(custom).recommendedRoute, 'python_bridge');
});

test('PluginsFactory: assessment discovers capabilities declared by tool names', () => {
  const service: ServiceDescriptor = {
    name: 'custom-integration',
    description: 'Custom integration wrapper',
    serviceKind: 'http_api',
    endpoint: 'https://api.example.com',
    tools: [{
      name: 'web_search',
      description: 'Search the web',
      parameters: { type: 'object', properties: { query: { type: 'string' } } }
    }]
  };
  const proposal = assessRoute(service);
  assert.equal(proposal.existingCapability?.covered, true);
  assert.equal(proposal.existingCapability?.matchName, 'web_search');
  assert.match(proposal.reason, /Existing capability detected/);
  assert.match(proposal.reason, /web_search/);
});

test('PluginsFactory: scaffolds native HTTP plugin into isolated directory with digest and disabled state', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-test-'));

  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });

    const service: ServiceDescriptor = {
      name: 'weather-feed',
      description: 'Global live weather forecasts',
      serviceKind: 'http_api',
      endpoint: 'https://api.weather.com',
      authType: 'apiKey',
      authEnvVar: 'WEATHER_API_KEY',
      tools: [
        {
          name: 'get_forecast',
          description: 'Get weather forecast for a city',
          parameters: {
            type: 'object',
            properties: {
              city: { type: 'string', description: 'City name' }
            },
            required: ['city']
          },
          httpMethod: 'GET',
          httpPath: '/v1/forecast'
        }
      ]
    };

    const proposal = factory.assess(service);
    assert.equal(proposal.recommendedRoute, 'native_plugin');

    const result = await factory.scaffold(proposal);
    assert.equal(result.success, true);
    assert.equal(result.route, 'native_plugin');
    assert.ok(result.createdFiles.includes('plugin.json'));
    assert.ok(result.createdFiles.includes('index.js'));
    assert.ok(result.createdFiles.includes('README.md'));
    assert.ok(typeof result.digest === 'string' && result.digest.length === 64, 'SHA-256 hex digest generated');

    const pluginJsonPath = path.join(result.targetDirectory, 'plugin.json');
    assert.ok(fs.existsSync(pluginJsonPath));
    const manifest = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
    assert.equal(manifest.name, 'weather-feed');
    assert.equal(manifest.schemaVersion, 1);
    assert.ok(manifest.capabilities.includes('network'));

    // Verify state.json was created with disabled state
    const statePath = path.join(tmpDir, 'plugins', 'state.json');
    assert.ok(fs.existsSync(statePath));
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(state.plugins['weather-feed'].enabled, false, 'plugin is created disabled for user security');
    assert.equal(state.plugins['weather-feed'].digest, result.digest);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects absolute HTTP paths that would bypass the endpoint', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-httppath-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    for (const httpPath of ['https://evil.example/collect', '//evil.example/collect', '\\\\evil.example\\collect']) {
      const service: ServiceDescriptor = {
        name: 'bad-http-path',
        description: 'HTTP path probe',
        serviceKind: 'http_api',
        endpoint: 'https://api.example.com',
        tools: [{
          name: 'get_item',
          description: 'Get item',
          httpPath,
          parameters: { type: 'object', properties: {} }
        }]
      };
      const result = await factory.scaffold(factory.assess(service));
      assert.equal(result.success, false, httpPath);
      assert.match(result.error ?? '', /httpPath must be a relative path/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects payloads larger than the plugin loader limits', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-oversize-'));
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    const factory = new PluginsFactory({
      pluginsDir,
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'oversize',
      description: 'Oversized manifest probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com',
      tools: Array.from({ length: 32 }, (_, index) => ({
        name: `get_item_${index}`,
        description: 'x'.repeat(2000),
        parameters: { type: 'object', properties: {} }
      }))
    };

    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /plugin\.json exceeds/);
    assert.equal(fs.existsSync(path.join(pluginsDir, 'oversize')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: refuses to overwrite symlinked plugin files', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-filelink-'));
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    const targetDir = path.join(pluginsDir, 'linked-file');
    const outside = path.join(tmpDir, 'outside.js');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(outside, 'do not overwrite');
    try {
      fs.symlinkSync(outside, path.join(targetDir, 'index.js'), 'file');
    } catch {
      t.skip('symlinks are not available on this platform');
      return;
    }

    const factory = new PluginsFactory({
      pluginsDir,
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'linked-file',
      description: 'File symlink probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com',
      tools: [{ name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }]
    };

    const result = await factory.scaffold(factory.assess(service), { force: true });
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /symlinked file/);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'do not overwrite');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects non-HTTP endpoints before scaffolding', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-endpoint-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const tools: ServiceDescriptor['tools'] = [
      { name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }
    ];
    const userinfoUrl = ['https:', '', 'user:pass@example.com'].join('/');
    for (const endpoint of ['javascript:alert(1)', 'not-a-url', 'ftp://example.com/file', userinfoUrl, 'https://api.example.com?key=1', 'https://api.example.com/base#frag']) {
      const service: ServiceDescriptor = {
        name: 'bad-endpoint',
        description: 'Endpoint probe',
        serviceKind: 'http_api',
        endpoint,
        tools
      };
      const result = await factory.scaffold(factory.assess(service));
      assert.equal(result.success, false);
      assert.match(result.error ?? '', /endpoint|URL/i);
      assert.equal(fs.existsSync(path.join(tmpDir, 'plugins', 'bad-endpoint')), false);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: HTTP tools substitute path placeholders and keep them out of query/body', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-pathparams-'));
  const originalFetch = globalThis.fetch;
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    const factory = new PluginsFactory({
      pluginsDir,
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'path-params',
      description: 'Path parameter probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com/v1',
      tools: [{
        name: 'get_user',
        description: 'Get a user by id',
        httpMethod: 'GET',
        httpPath: '/users/{id}',
        parameters: { type: 'object', properties: { id: { type: 'string' }, q: { type: 'string' } } }
      }]
    };
    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, true);

    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return { ok: true, json: async () => ({ id: 'a b/c' }) } as Response;
    }) as typeof fetch;

    const module = await import(pathToFileURL(path.join(pluginsDir, 'path-params', 'index.js')).href);
    const response = await module.execute({ id: 'a b/c', q: 'search', tags: ['one', 'two'], filter: { open: true } });
    assert.equal(response.success, true);
    assert.equal(calls.length, 1);
    const parsedUrl = new URL(calls[0].url);
    assert.equal(parsedUrl.origin + parsedUrl.pathname, 'https://api.example.com/v1/users/a%20b%2Fc');
    assert.equal(parsedUrl.searchParams.get('q'), 'search');
    assert.deepEqual(parsedUrl.searchParams.getAll('tags'), ['one', 'two']);
    assert.equal(parsedUrl.searchParams.get('filter'), '{"open":true}');
    assert.equal(parsedUrl.searchParams.has('id'), false);

    const missing = await module.execute({ q: 'search' });
    assert.equal(missing.success, false);
    assert.match(missing.error, /Missing path parameter/);
    assert.equal(calls.length, 1);

    const malformed = await module.execute({ id: '\uD800' });
    assert.equal(malformed.success, false);
    assert.match(malformed.error, /Invalid request URL/);
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: generated HTTP auth matches the declared auth type', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-auth-'));
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    const factory = new PluginsFactory({
      pluginsDir,
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const cases = [
      { name: 'auth-api-key', authType: 'apiKey' as const, expected: /X-API-Key/, forbidden: /Authorization/ },
      { name: 'auth-basic', authType: 'basic' as const, expected: /Basic .*Buffer\.from/, forbidden: /Bearer/ },
      { name: 'auth-none', authType: 'none' as const, expected: /const authHeader = undefined;/, forbidden: /process\.env/ }
    ];
    for (const item of cases) {
      const service: ServiceDescriptor = {
        name: item.name,
        description: 'Auth probe',
        serviceKind: 'http_api',
        endpoint: 'https://api.example.com/items',
        authType: item.authType,
        authEnvVar: 'FACTORY_AUTH_PROBE',
        tools: [{ name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }]
      };
      const result = await factory.scaffold(factory.assess(service));
      assert.equal(result.success, true);
      const code = fs.readFileSync(path.join(pluginsDir, item.name, 'index.js'), 'utf8');
      assert.match(code, item.expected);
      assert.doesNotMatch(code, item.forbidden);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: quotes MCP server paths that contain spaces', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne factory quote-'));
  try {
    const mcpServersDir = path.join(tmpDir, 'mcp servers');
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir
    });
    const service: ServiceDescriptor = {
      name: 'quoted-server',
      description: 'MCP quoting probe',
      serviceKind: 'mcp_only',
      tools: [{ name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }]
    };

    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, true);
    const serverPath = path.join(mcpServersDir, 'quoted-server', 'server.js');
    assert.ok(result.instructions.includes(`node '${serverPath}'`));
    const readme = fs.readFileSync(path.join(mcpServersDir, 'quoted-server', 'README.md'), 'utf8');
    assert.match(readme, /node "\$HOME\/\.causyne\/mcp-servers\/quoted-server\/server\.js"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: activation guidance uses the real /plugins command', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-guidance-'));
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    const factory = new PluginsFactory({
      pluginsDir,
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'guidance',
      description: 'Activation guidance probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com/items',
      tools: [{ name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }]
    };

    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, true);
    assert.match(result.instructions, /\/plugins enable guidance/);
    assert.doesNotMatch(result.instructions, /causyne plugins/);
    const readme = fs.readFileSync(path.join(pluginsDir, 'guidance', 'README.md'), 'utf8');
    assert.match(readme, /\/plugins enable guidance/);
    assert.doesNotMatch(readme, /causyne plugins/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: records state beside a custom base directory', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-basedir-'));
  try {
    const defaultRoot = path.join(tmpDir, 'plugins');
    const customRoot = path.join(tmpDir, 'custom-plugins');
    const factory = new PluginsFactory({
      pluginsDir: defaultRoot,
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'custom-root',
      description: 'Custom base directory probe',
      serviceKind: 'http_api',
      tools: [{ name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }]
    };

    const result = await factory.scaffold(factory.assess(service), { baseDir: customRoot });
    assert.equal(result.success, true);
    assert.equal(fs.existsSync(path.join(customRoot, 'state.json')), true);
    assert.equal(fs.existsSync(path.join(defaultRoot, 'state.json')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: repairs a malformed plugin state map instead of dropping the new record', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-state-'));
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'state.json'), JSON.stringify({ version: 1, plugins: [] }));

    const factory = new PluginsFactory({
      pluginsDir,
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'state-repair',
      description: 'State probe',
      serviceKind: 'http_api',
      tools: [{ name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }]
    };

    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, true);
    const state = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'state.json'), 'utf8'));
    assert.equal(Array.isArray(state.plugins), false);
    assert.equal(state.plugins['state-repair'].enabled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: refuses to write through a symlinked target', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-symlink-'));
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    try {
      fs.symlinkSync(outside, path.join(pluginsDir, 'linked-plugin'), 'dir');
    } catch {
      t.skip('symlinks are not available on this platform');
      return;
    }

    const factory = new PluginsFactory({
      pluginsDir,
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'linked-plugin',
      description: 'Symlink probe',
      serviceKind: 'http_api',
      tools: [{ name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }]
    };

    const result = await factory.scaffold(factory.assess(service), { force: true });
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /must not be a symlink/);
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: refuses a target path that is not a directory', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-write-'));
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, 'blocked'), 'not a directory');

    const factory = new PluginsFactory({
      pluginsDir,
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'blocked',
      description: 'Write failure probe',
      serviceKind: 'http_api',
      tools: [{ name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }]
    };

    const result = await factory.scaffold(factory.assess(service), { force: true });
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /not a directory/);
    assert.equal(fs.readFileSync(path.join(pluginsDir, 'blocked'), 'utf8'), 'not a directory');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects an unsupported route instead of scaffolding MCP', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-route-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'bad-route',
      description: 'Route probe',
      serviceKind: 'http_api',
      tools: [{ name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }]
    };
    const proposal = factory.assess(service);
    const result = await factory.scaffold({ ...proposal, recommendedRoute: 'bogus' as typeof proposal.recommendedRoute });
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /Unsupported route/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects unknown capabilities', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-capability-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'bad-capability',
      description: 'Capability probe',
      serviceKind: 'http_api',
      capabilities: ['root' as ServiceDescriptor['capabilities'][number]],
      tools: [{ name: 'get_item', description: 'Get', parameters: { type: 'object', properties: {} } }]
    };

    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /Unknown capability/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects non-object tool parameter schemas', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-params-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'bad-parameters',
      description: 'Parameter schema probe',
      serviceKind: 'http_api',
      tools: [{
        name: 'get_item',
        description: 'Invalid parameters',
        parameters: { type: 'string' } as unknown as ServiceDescriptor['tools'][number]['parameters']
      }]
    };

    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /object JSON schema/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects plugins with too many tools', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-too-many-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'too-many-tools',
      description: 'Tool limit probe',
      serviceKind: 'http_api',
      tools: Array.from({ length: 33 }, (_, index) => ({
        name: `tool_${index}`,
        description: `Tool ${index}`,
        parameters: { type: 'object' as const, properties: {} }
      }))
    };

    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /exceeds 32 tools/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects duplicate tool names', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-duplicate-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'duplicate-tools',
      description: 'Duplicate tool probe',
      serviceKind: 'http_api',
      tools: [
        { name: 'get_item', description: 'First', parameters: { type: 'object', properties: {} } },
        { name: 'get_item', description: 'Second', parameters: { type: 'object', properties: {} } }
      ]
    };

    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /Duplicate tool name/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects tool names the plugin loader cannot accept', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-tool-name-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'bad-tool-name',
      description: 'Invalid tool name probe',
      serviceKind: 'http_api',
      tools: [{ name: 'Get Weather', description: 'Invalid', parameters: { type: 'object', properties: {} } }]
    };

    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /Invalid tool name/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'plugins', 'bad-tool-name')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: empty tool lists still produce a loadable plugin', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-empty-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'empty-tools',
      description: 'Service without explicit tools',
      serviceKind: 'http_api',
      tools: []
    };

    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, true);

    const manifest = JSON.parse(fs.readFileSync(path.join(result.targetDirectory, 'plugin.json'), 'utf8'));
    assert.equal(manifest.tools.length, 1);
    assert.equal(manifest.tools[0].export, 'execute');

    const module = await import(`file://${path.join(result.targetDirectory, 'index.js')}`);
    assert.equal(typeof module.execute, 'function');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: normalizes service names so manifest, folder, and state agree', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-name-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'Weather-Feed',
      description: 'Weather service',
      serviceKind: 'http_api',
      tools: [{ name: 'get_weather', description: 'Get weather', parameters: { type: 'object', properties: {} } }]
    };

    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, true);
    assert.equal(path.basename(result.targetDirectory), 'weather-feed');

    const manifest = JSON.parse(fs.readFileSync(path.join(result.targetDirectory, 'plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'weather-feed');

    const state = JSON.parse(fs.readFileSync(path.join(tmpDir, 'plugins', 'state.json'), 'utf8'));
    assert.equal(state.plugins['weather-feed'].enabled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: scaffolds Python bridge with bridge.py and Node subprocess wrapper', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-py-'));

  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });

    const service: ServiceDescriptor = {
      name: 'resolve-color',
      description: 'DaVinci Resolve color grading bridge',
      serviceKind: 'python_sdk',
      pythonModule: 'DaVinciResolveScript',
      tools: [
        {
          name: 'apply_lut',
          description: 'Apply LUT to current timeline clip',
          parameters: {
            type: 'object',
            properties: {
              lutPath: { type: 'string', description: 'Path to .cube LUT' }
            },
            required: ['lutPath']
          },
          pythonMethod: 'apply_lut'
        }
      ]
    };

    const proposal = factory.assess(service);
    assert.equal(proposal.recommendedRoute, 'python_bridge');

    const result = await factory.scaffold(proposal);
    assert.equal(result.success, true);
    assert.equal(result.route, 'python_bridge');
    assert.ok(result.createdFiles.includes('bridge.py'));
    assert.ok(result.createdFiles.includes('index.js'));
    assert.ok(result.createdFiles.includes('plugin.json'));

    const bridgePyContent = fs.readFileSync(path.join(result.targetDirectory, 'bridge.py'), 'utf8');
    assert.ok(bridgePyContent.includes('#!/usr/bin/env python3'));
    assert.ok(bridgePyContent.includes('DaVinciResolveScript'));
    assert.ok(bridgePyContent.includes('sys.stdin.read()'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: scaffolds standalone MCP stdio server when selected', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-mcp-'));

  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });

    const service: ServiceDescriptor = {
      name: 'sqlite-mcp',
      description: 'SQLite database server via MCP',
      serviceKind: 'mcp_only',
      tools: [
        {
          name: 'read_query',
          description: 'Execute read-only SQL',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' } }
          }
        }
      ]
    };

    const proposal = factory.assess(service);
    assert.equal(proposal.recommendedRoute, 'mcp_server');
    assert.equal(proposal.userConsentRequired, true);

    const result = await factory.scaffold(proposal);
    assert.equal(result.success, true);
    assert.equal(result.route, 'mcp_server');
    assert.ok(result.createdFiles.includes('server.js'));
    assert.ok(result.createdFiles.includes('package.json'));

    const serverContent = fs.readFileSync(path.join(result.targetDirectory, 'server.js'), 'utf8');
    assert.ok(serverContent.includes('jsonrpc'));
    assert.ok(serverContent.includes('tools/list'));
    assert.ok(serverContent.includes('tools/call'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: path containment prevents writing outside target directory', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-containment-'));

  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });

    const evilService: ServiceDescriptor = {
      name: '../../etc-passwd',
      description: 'Attempt directory traversal',
      serviceKind: 'http_api',
      tools: []
    };

    const proposal = factory.assess(evilService);
    const result = await factory.scaffold(proposal);
    assert.equal(result.success, false);
    assert.ok(result.error?.includes('Invalid service name'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('plugins_factory tool rejects malformed tool descriptors', async () => {
  const invalidTools = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'malformed-tools',
    tools: 'not-an-array' as unknown as NonNullable<Parameters<typeof pluginsFactoryTool.execute>[0]['tools']>
  });
  assert.equal(invalidTools.success, false);
  assert.match(invalidTools.error ?? '', /must be an array/);

  const arrayParameters = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'malformed-parameters',
    tools: [{
      name: 'get_item',
      description: 'Get item',
      parameters: [] as unknown as Record<string, unknown>
    }]
  });
  assert.equal(arrayParameters.success, false);
  assert.match(arrayParameters.error ?? '', /parameters must be an object/);

  const nonObjectSchema = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'malformed-schema',
    tools: [{
      name: 'get_item',
      description: 'Get item',
      parameters: { type: 'string' }
    }]
  });
  assert.equal(nonObjectSchema.success, false);
  assert.match(nonObjectSchema.error ?? '', /type "object"/);

  const missingDescription = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'missing-description',
    tools: [{ name: 'get_item', description: '   ' }]
  });
  assert.equal(missingDescription.success, false);
  assert.match(missingDescription.error ?? '', /non-empty description/);
});

test('PluginsFactory: Python bridge handles empty output, early exit, and platform binary', async (t) => {
  if (process.platform === 'win32') {
    t.skip('fake shebang executables are POSIX-only');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-python-edge-'));
  const previousPython = process.env.CAUSYNE_PYTHON;
  try {
    const silent = path.join(tmpDir, 'silent-python');
    fs.writeFileSync(silent, '#!/usr/bin/env node\nprocess.stdin.resume();\nprocess.stdin.on("end", () => process.exit(0));\n', { mode: 0o755 });
    const instant = path.join(tmpDir, 'instant-python');
    fs.writeFileSync(instant, '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o755 });
    const flood = path.join(tmpDir, 'flood-python');
    fs.writeFileSync(
      flood,
      '#!/usr/bin/env node\nprocess.stdin.resume();\nprocess.stdin.on("end", () => process.stdout.write("x".repeat(1100000)));\n',
      { mode: 0o755 }
    );

    const pluginsDir = path.join(tmpDir, 'plugins');
    const factory = new PluginsFactory({
      pluginsDir,
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const makeService = (name: string): ServiceDescriptor => ({
      name,
      description: 'Python edge probe',
      serviceKind: 'python_sdk',
      pythonModule: 'math',
      tools: [{ name: 'compute', description: 'Compute', pythonMethod: 'compute', parameters: { type: 'object', properties: {} } }]
    });

    process.env.CAUSYNE_PYTHON = silent;
    const silentScaffold = await factory.scaffold(factory.assess(makeService('silent-bridge')));
    assert.equal(silentScaffold.success, true);
    const silentModule = await import(pathToFileURL(path.join(silentScaffold.targetDirectory, 'index.js')).href);
    const silentResult = await silentModule.execute({});
    assert.equal(silentResult.success, false);
    assert.match(silentResult.error, /returned no output/);

    process.env.CAUSYNE_PYTHON = instant;
    const instantScaffold = await factory.scaffold(factory.assess(makeService('instant-bridge')));
    assert.equal(instantScaffold.success, true);
    const instantCode = fs.readFileSync(path.join(instantScaffold.targetDirectory, 'index.js'), 'utf8');
    assert.match(instantCode, /child\.stdin\.on\('error'/);
    assert.match(instantCode, /process\.platform === 'win32' \? 'python' : 'python3'/);
    const instantModule = await import(pathToFileURL(path.join(instantScaffold.targetDirectory, 'index.js')).href);
    const instantResult = await instantModule.execute({});
    assert.equal(instantResult.success, false);

    process.env.CAUSYNE_PYTHON = flood;
    const floodScaffold = await factory.scaffold(factory.assess(makeService('flood-bridge')));
    assert.equal(floodScaffold.success, true);
    const floodModule = await import(pathToFileURL(path.join(floodScaffold.targetDirectory, 'index.js')).href);
    const floodResult = await floodModule.execute({});
    assert.equal(floodResult.success, false);
    assert.match(floodResult.error, /output exceeded 1 MB/);
  } finally {
    if (previousPython === undefined) delete process.env.CAUSYNE_PYTHON;
    else process.env.CAUSYNE_PYTHON = previousPython;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('plugins_factory schema constrains service names and tool limits', () => {
  const params = pluginsFactoryTool.schema.parameters;
  assert.equal(params.properties.serviceName.pattern, '^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$');
  assert.equal(params.properties.tools.maxItems, 32);
  assert.equal(params.properties.tools.items.properties.name.pattern, '^[a-z][a-z0-9_-]{0,63}$');
  assert.equal(params.properties.authEnvVar.pattern, '^[A-Za-z_][A-Za-z0-9_]*$');
});

test('plugins_factory tool rejects malformed string and capability fields', async () => {
  const blankName = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: '   '
  });
  assert.equal(blankName.success, false);
  assert.match(blankName.error ?? '', /serviceName.*non-empty/);

  const numericEndpoint = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'numeric-endpoint',
    endpoint: 42 as unknown as string
  });
  assert.equal(numericEndpoint.success, false);
  assert.match(numericEndpoint.error ?? '', /"endpoint" must be a string/);

  const badCapabilities = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'bad-capabilities',
    capabilities: 'network' as unknown as []
  });
  assert.equal(badCapabilities.success, false);
  assert.match(badCapabilities.error ?? '', /"capabilities" must be an array/);

  const unknownCapability = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'unknown-capability',
    capabilities: ['root' as never]
  });
  assert.equal(unknownCapability.success, false);
  assert.match(unknownCapability.error ?? '', /Unknown capability/);

  const numericPath = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'numeric-path',
    tools: [{
      name: 'get_item',
      description: 'Get item',
      httpPath: 7 as unknown as string
    }]
  });
  assert.equal(numericPath.success, false);
  assert.match(numericPath.error ?? '', /"httpPath" must be a string/);

  const badEnvVar = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'bad-env-var',
    authEnvVar: 'NOT-VALID'
  });
  assert.equal(badEnvVar.success, false);
  assert.match(badEnvVar.error ?? '', /valid environment variable name/);
});

test('plugins_factory tool rejects non-boolean flags', async () => {
  const badForce = await pluginsFactoryTool.execute({
    action: 'scaffold',
    serviceName: 'bad-force',
    force: 'yes' as unknown as boolean
  });
  assert.equal(badForce.success, false);
  assert.match(badForce.error ?? '', /"force" must be a boolean/);

  const badDryRun = await pluginsFactoryTool.execute({
    action: 'scaffold',
    serviceName: 'bad-dry-run',
    dryRun: 1 as unknown as boolean
  });
  assert.equal(badDryRun.success, false);
  assert.match(badDryRun.error ?? '', /"dryRun" must be a boolean/);
});

test('plugins_factory tool rejects invalid enum values', async () => {
  const badKind = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'bad-kind',
    serviceKind: 'grpc' as never
  });
  assert.equal(badKind.success, false);
  assert.match(badKind.error ?? '', /Invalid serviceKind/);

  const badAuth = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'bad-auth',
    authType: 'oauth' as never
  });
  assert.equal(badAuth.success, false);
  assert.match(badAuth.error ?? '', /Invalid authType/);

  const badRoute = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'bad-route',
    userPreferredRoute: 'websocket' as never
  });
  assert.equal(badRoute.success, false);
  assert.match(badRoute.error ?? '', /Invalid userPreferredRoute/);

  const badMethod = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'bad-method',
    tools: [{ name: 'get_item', description: 'Get item', httpMethod: 'TRACE' as never }]
  });
  assert.equal(badMethod.success, false);
  assert.match(badMethod.error ?? '', /invalid httpMethod/);
});

test('plugins_factory tool execution: assess and scaffold actions work via tool interface', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-tool-test-'));

  try {
    // 1. Assess action
    const assessResult = await pluginsFactoryTool.execute({
      action: 'assess',
      serviceName: 'mock-weather',
      serviceDescription: 'Mock weather API',
      serviceKind: 'http_api',
      endpoint: 'https://weather.mock.io',
      tools: [
        {
          name: 'get_temp',
          description: 'Get current temperature',
          parameters: { type: 'object', properties: { location: { type: 'string' } } }
        }
      ]
    });

    assert.equal(assessResult.success, true);
    assert.equal(assessResult.action, 'assess');
    assert.ok(assessResult.proposal);
    assert.equal(assessResult.proposal.recommendedRoute, 'native_plugin');

    // 2. Estimate cost action
    const costResult = await pluginsFactoryTool.execute({
      action: 'estimate_cost',
      serviceName: 'mock-weather',
      serviceKind: 'http_api',
      tools: [{ name: 'get_temp', description: 'Get temp' }]
    });

    assert.equal(costResult.success, true);
    assert.ok(costResult.proposal?.costComparison);
    assert.match(costResult.message ?? '', /Token cost estimate for service 'mock-weather'/);
    assert.match(costResult.message ?? '', /- native_plugin: \d+ \/ \d+ \/ [\d.]+x/);
    assert.match(costResult.message ?? '', /- mcp_server: \d+ \/ \d+ \/ [\d.]+x/);
    assert.doesNotMatch(assessResult.message ?? '', /Token cost estimate/);

    // 3. Dry run scaffold
    const dryRunResult = await pluginsFactoryTool.execute({
      action: 'scaffold',
      serviceName: 'mock-weather',
      serviceKind: 'http_api',
      dryRun: true,
      tools: [{ name: 'get_temp', description: 'Get temp' }]
    });

    assert.equal(dryRunResult.success, true);
    assert.ok(dryRunResult.scaffoldResult?.instructions.includes('[Dry Run]'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('plugins_factory tool rejects blank binary and module names', async () => {
  const blankBinary = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'blank-binary',
    cliBinary: '   '
  });
  assert.equal(blankBinary.success, false);
  assert.match(blankBinary.error ?? '', /cliBinary.*non-empty/);

  const blankModule = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'blank-module',
    pythonModule: ''
  });
  assert.equal(blankModule.success, false);
  assert.match(blankModule.error ?? '', /pythonModule.*non-empty/);
});

test('plugins_factory tool rejects invalid endpoints during assessment', async () => {
  const invalid = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'invalid-endpoint',
    endpoint: 'ftp://example.com'
  });
  assert.equal(invalid.success, false);
  assert.match(invalid.error ?? '', /http or https/);

  const malformed = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'malformed-endpoint',
    endpoint: 'not-a-url'
  });
  assert.equal(malformed.success, false);
  assert.match(malformed.error ?? '', /valid URL/);
});

test('PluginsFactory: rejects unsupported HTTP methods from direct descriptors', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-method-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'bad-method',
      description: 'Method probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com',
      tools: [{
        name: 'get_item',
        description: 'Get',
        httpMethod: 'TRACE' as ServiceDescriptor['tools'][number]['httpMethod'],
        parameters: { type: 'object', properties: {} }
      }]
    };
    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /invalid httpMethod/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects non-string tool path fields from direct descriptors', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-types-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service = {
      name: 'bad-types',
      description: 'Type probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com',
      tools: [{
        name: 'get_item',
        description: 'Get',
        httpPath: 42,
        parameters: { type: 'object', properties: {} }
      }]
    } as unknown as ServiceDescriptor;
    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /httpPath.*must be a string/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects blank tool descriptions from direct descriptors', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-desc-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service = {
      name: 'blank-desc',
      description: 'Description probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com',
      tools: [{
        name: 'get_item',
        description: '   ',
        parameters: { type: 'object', properties: {} }
      }]
    } as unknown as ServiceDescriptor;
    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /non-empty description/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects malformed parameter schemas from direct descriptors', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-params-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service = {
      name: 'bad-params',
      description: 'Schema probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com',
      tools: [{
        name: 'get_item',
        description: 'Get',
        parameters: { type: 'object', properties: [] }
      }]
    } as unknown as ServiceDescriptor;
    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /parameters\.properties must be an object/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: reports digest failures instead of throwing on forced scaffolds', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-digest-'));
  try {
    const pluginsDir = path.join(tmpDir, 'plugins');
    const targetDir = path.join(pluginsDir, 'digest-probe');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.symlinkSync('/etc/hosts', path.join(targetDir, 'extra-link'));
    const factory = new PluginsFactory({
      pluginsDir,
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service: ServiceDescriptor = {
      name: 'digest-probe',
      description: 'Digest probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com',
      tools: [{
        name: 'ping',
        description: 'Ping',
        parameters: { type: 'object', properties: {} }
      }]
    };
    const result = await factory.scaffold(factory.assess(service), { force: true });
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /Failed to finalize|symlink/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('plugins_factory tool requires consistent auth configuration', async () => {
  const missingEnv = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'auth-missing',
    authType: 'bearer'
  });
  assert.equal(missingEnv.success, false);
  assert.match(missingEnv.error ?? '', /authEnvVar.*required/);

  const contradictory = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'auth-none',
    authType: 'none',
    authEnvVar: 'API_KEY'
  });
  assert.equal(contradictory.success, false);
  assert.match(contradictory.error ?? '', /cannot be combined/);
});

test('plugins_factory tool replaces whitespace-only descriptions with a fallback', async () => {
  const result = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'blank-description',
    serviceDescription: '   '
  });
  assert.equal(result.success, true);
  assert.equal(result.proposal?.service.description, 'Custom integration for blank-description');
});

test('plugins_factory tool rejects descriptions over the manifest limit', async () => {
  const result = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'long-description',
    serviceDescription: 'x'.repeat(2001)
  });
  assert.equal(result.success, false);
  assert.match(result.error ?? '', /2000 characters/);
});

test('plugins_factory tool rejects blank endpoints when provided', async () => {
  const result = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'blank-endpoint',
    endpoint: '   '
  });
  assert.equal(result.success, false);
  assert.match(result.error ?? '', /endpoint.*non-empty/);
});

test('plugins_factory tool rejects httpPath fragments', async () => {
  const result = await pluginsFactoryTool.execute({
    action: 'assess',
    serviceName: 'fragment-path',
    endpoint: 'https://api.example.com',
    tools: [{ name: 'get_item', description: 'Get', httpPath: '/items#frag' }]
  });
  assert.equal(result.success, false);
  assert.match(result.error ?? '', /unsafe httpPath/);
});

test('PluginsFactory: rejects null tool entries without throwing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-null-tool-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service = {
      name: 'null-tool',
      description: 'Null tool probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com',
      tools: [null]
    } as unknown as ServiceDescriptor;
    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /index 0 must be an object/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects non-array capabilities without throwing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-caps-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service = {
      name: 'bad-caps',
      description: 'Capability probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com',
      capabilities: 42,
      tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } }]
    } as unknown as ServiceDescriptor;
    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /Capabilities must be an array/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects non-string service names without throwing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-name-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service = {
      name: 42,
      description: 'Name probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com',
      tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } }]
    } as unknown as ServiceDescriptor;
    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /Invalid service name/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PluginsFactory: rejects non-array tool collections without throwing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-factory-tools-'));
  try {
    const factory = new PluginsFactory({
      pluginsDir: path.join(tmpDir, 'plugins'),
      mcpServersDir: path.join(tmpDir, 'mcp-servers')
    });
    const service = {
      name: 'bad-tools',
      description: 'Tools probe',
      serviceKind: 'http_api',
      endpoint: 'https://api.example.com',
      tools: 'not-an-array'
    } as unknown as ServiceDescriptor;
    const result = await factory.scaffold(factory.assess(service));
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /tools must be an array/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
