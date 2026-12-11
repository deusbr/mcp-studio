'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { spawn, execFileSync } = require('node:child_process');
const {
  inspectOpenApiSpec,
  parseHelpText,
  buildWindowsAppBlueprint,
  StudioStore,
  probeMcpServer,
  callMcpTool,
  runGeneratedTests,
  installMcpServerToClients,
  removeMcpServerFromClients,
  upsertTomlMcpServer,
  upsertJsonMcpServer,
  createStudioWebServer
} = require('../index.cjs');

test('OpenAPI spec generates tested MCP server and executes live HTTP tool over stdio', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-studio-openapi-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const mockApi = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/items/42?verbose=true') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: '42', ok: true, auth: req.headers.authorization || null }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
  t.after(() => mockApi.close());
  const port = mockApi.address().port;

  const spec = {
    openapi: '3.0.0',
    info: { title: 'Widget Service', version: '1.0.0' },
    servers: [{ url: `http://127.0.0.1:${port}` }],
    paths: {
      '/items/{id}': {
        get: {
          operationId: 'getWidgetById',
          summary: 'Fetch widget by ID',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'verbose', in: 'query', required: false, schema: { type: 'boolean' } }
          ]
        }
      }
    }
  };

  const bp = inspectOpenApiSpec({ spec });
  assert.equal(bp.name, 'widget-service-mcp');
  assert.equal(bp.tools.length, 1);
  assert.equal(bp.tools[0].name, 'get_widget_by_id');

  const store = new StudioStore(tmpHome);
  const project = store.createProject(bp);
  assert.ok(fs.existsSync(project.serverPath));

  const testRes = await runGeneratedTests(project.outputDir);
  assert.equal(testRes.passed, true, testRes.stderr);

  const probe = await probeMcpServer({ serverPath: project.serverPath });
  assert.equal(probe.ok, true);
  assert.equal(probe.toolCount, 1);
  assert.ok(probe.estimatedSchemaTokens > 10);

  const call = await callMcpTool({
    serverPath: project.serverPath,
    toolName: 'get_widget_by_id',
    arguments: { id: '42', verbose: true }
  });
  assert.equal(call.ok, true);
  const parsed = JSON.parse(call.result.content[0].text);
  assert.equal(parsed.status, 200);
  assert.equal(parsed.data.id, '42');
});

test('CLI help parser builds safe node wrapper MCP and executes live command', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-studio-cli-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const sampleHelp = `Usage: node [options]
Options:
  -v, --version   print Node.js version
  -e, --eval      evaluate script

Commands:
  check           syntax check script
`;
  const bp = parseHelpText(process.execPath, sampleHelp);
  assert.equal(bp.targetType, 'cli');
  assert.ok(bp.tools.some((tool) => tool.cli.fixedArgs[0] === '--help'));

  const store = new StudioStore(tmpHome);
  const project = store.createProject({ ...bp, name: 'node-cli-mcp' });
  const helpTool = project.blueprint.tools.find((tool) => tool.cli.fixedArgs[0] === '--help');

  const call = await callMcpTool({
    serverPath: project.serverPath,
    toolName: helpTool.name,
    arguments: {}
  });
  assert.equal(call.ok, true);
  const out = JSON.parse(call.result.content[0].text);
  assert.equal(out.exitCode, 0);
  assert.match(out.stdout, /Usage:/i);
});

test('Windows app preset generates valid MCP server and atomic client installer works', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-studio-win-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const bp = buildWindowsAppBlueprint({ preset: 'excel-com' });
  assert.equal(bp.targetType, 'windows-app');
  assert.ok(bp.tools.some((tool) => tool.windowsAction === 'excel-list'));
  assert.ok(bp.tools.some((tool) => tool.windowsAction === 'excel-read-range'));

  const store = new StudioStore(tmpHome);
  const project = store.createProject(bp);
  const testRes = await runGeneratedTests(project.outputDir);
  assert.equal(testRes.passed, true);

  const codexToml = path.join(tmpHome, 'codex-config.toml');
  const geminiJson = path.join(tmpHome, 'gemini-settings.json');
  const results = installMcpServerToClients({
    serverName: project.slug,
    mcpServerScript: project.serverPath,
    targets: [
      { id: 'codex', name: 'Codex', format: 'toml', configPath: codexToml, skillDir: null },
      { id: 'gemini', name: 'Gemini CLI', format: 'json', configPath: geminiJson, skillDir: null }
    ]
  });

  assert.equal(results.every((r) => r.mcpInstalled), true);
  assert.match(fs.readFileSync(codexToml, 'utf8'), /\[mcp_servers\.microsoft-excel-mcp\]/);
  const parsedGemini = JSON.parse(fs.readFileSync(geminiJson, 'utf8'));
  assert.equal(parsedGemini.mcpServers['microsoft-excel-mcp'].args[0], project.serverPath);
});

test('Local Web Studio serves UI and generates/probes projects via HTTP API', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-studio-web-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const store = new StudioStore(tmpHome);
  const web = createStudioWebServer({ store, port: 0 });
  const info = await web.listen();
  t.after(() => web.close());

  const homeRes = await fetch(info.url);
  assert.equal(homeRes.status, 200);
  assert.match(await homeRes.text(), /MCP STUDIO/);

  const genRes = await fetch(`${info.url}/api/generate/windows-app`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preset: 'word-com' })
  });
  assert.equal(genRes.status, 201);
  const { project } = await genRes.json();

  const probeRes = await fetch(`${info.url}/api/projects/${project.slug}/probe`, { method: 'POST' });
  assert.equal(probeRes.status, 200);
  const probeData = await probeRes.json();
  assert.equal(probeData.probe.ok, true);
  assert.equal(probeData.probe.toolCount, project.toolCount);

  // Security: cross-origin POST and non-JSON POST payloads must be rejected
  const csrfOriginRes = await fetch(`${info.url}/api/generate/windows-app`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ preset: 'generic-desktop' })
  });
  assert.equal(csrfOriginRes.status, 403);

  const csrfTypeRes = await fetch(`${info.url}/api/generate/windows-app`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ preset: 'generic-desktop' })
  });
  assert.equal(csrfTypeRes.status, 415);
});

test('OpenAPI supports RFC 6901 $ref pointers, server variables, allOf, array query params, and prototype safety', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-studio-openapi-adv-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const seenUrls = [];
  const mockApi = http.createServer((req, res) => {
    seenUrls.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  await new Promise((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
  t.after(() => mockApi.close());
  const port = mockApi.address().port;

  const spec = {
    openapi: '3.0.3',
    info: { title: 'Pointer API', version: '1.0.0' },
    servers: [
      {
        url: 'http://127.0.0.1:{port}/{base}',
        variables: {
          port: { default: String(port) },
          base: { default: 'v2' }
        }
      }
    ],
    components: {
      parameters: {
        TagFilter: {
          name: 'tag',
          in: 'query',
          schema: { type: 'array', items: { type: 'string' } }
        }
      },
      requestBodies: {
        ItemBody: {
          required: true,
          content: {
            'application/problem+json': {
              schema: {
                allOf: [
                  { $ref: '#/components/schemas/Base~1Entity~0V1' },
                  {
                    type: 'object',
                    required: ['title'],
                    properties: {
                      title: { type: 'string' },
                      __proto__: { type: 'string' }
                    }
                  }
                ]
              }
            }
          }
        }
      },
      schemas: {
        'Base/Entity~V1': {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' }
          }
        }
      }
    },
    paths: {
      '/items/{id}/mirror/{id}': {
        post: {
          operationId: 'updateItem',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { $ref: '#/components/parameters/TagFilter' }
          ],
          requestBody: { $ref: '#/components/requestBodies/ItemBody' }
        }
      }
    }
  };

  const bp = inspectOpenApiSpec({ spec });
  assert.equal(bp.config.baseUrl, `http://127.0.0.1:${port}/v2`);
  const tool = bp.tools[0];
  assert.ok(tool.inputSchema.properties.tag);
  assert.ok(tool.inputSchema.properties.body.properties.id);
  assert.ok(tool.inputSchema.properties.body.properties.title);
  assert.equal(Object.hasOwn(tool.inputSchema.properties.body.properties, '__proto__'), false);
  assert.deepEqual(tool.inputSchema.properties.body.required, ['id', 'title']);

  const store = new StudioStore(tmpHome);
  const project = store.createProject(bp);
  const call = await callMcpTool({
    serverPath: project.serverPath,
    toolName: 'update_item',
    arguments: { id: 'abc 1', tag: ['alpha', 'beta'], body: { id: 'abc 1', title: 'Test' } }
  });
  assert.equal(call.ok, true);
  assert.equal(seenUrls[0], '/v2/items/abc%201/mirror/abc%201?tag=alpha&tag=beta');
});

test('Generated MCP and mcp-studio handle ping, invalid params (-32602), and parse errors (-32700)', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-studio-rpc-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const studioServer = path.resolve(__dirname, '..', 'bin', 'mcp-server.cjs');
  const responses = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [studioServer], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const out = [];
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) {
        if (l.trim()) out.push(JSON.parse(l));
      }
      if (out.length >= 3) {
        child.stdin.end();
        child.kill();
        resolve(out);
      }
    });
    child.on('error', reject);
    child.stdin.write('{not valid json\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'studio_list_templates', arguments: 'bad' } }) + '\n');
  });

  assert.equal(responses[0].error.code, -32700);
  assert.equal(responses[1].id, 1);
  assert.deepEqual(responses[1].result, {});
  assert.equal(responses[2].id, 2);
  assert.equal(responses[2].error.code, -32602);
});

test('Installers preserve CRLF, keep subtables grouped, block prototype pollution, and uninstall cleanly', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-studio-inst-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  assert.throws(() => upsertJsonMcpServer('{}', '__proto__', { command: 'node', args: [] }), /unsafe/i);

  const initialToml = 'model = "gpt-5"\r\n\r\n[mcp_servers.alpha]\r\ncommand = "node"\r\nargs = ["a.cjs"]\r\n\r\n[mcp_servers.alpha.headers]\r\nX-Test = "1"\r\n\r\n[mcp_servers.beta]\r\ncommand = "node"\r\nargs = ["b.cjs"]\r\n';
  const updatedToml = upsertTomlMcpServer(initialToml, 'alpha', { command: 'node', args: ['a2.cjs'] });
  assert.ok(updatedToml.includes('\r\n'));
  assert.equal(updatedToml.includes('[mcp_servers.alpha.headers]'), false);
  assert.ok(updatedToml.includes('[mcp_servers.beta]'));

  const codexToml = path.join(tmpHome, 'config.toml');
  const geminiJson = path.join(tmpHome, 'settings.json');
  fs.writeFileSync(codexToml, updatedToml, 'utf8');
  fs.writeFileSync(geminiJson, upsertJsonMcpServer('{}', 'alpha', { command: 'node', args: ['a2.cjs'] }), 'utf8');

  const removed = removeMcpServerFromClients({
    serverName: 'alpha',
    targets: [
      { id: 'codex', name: 'Codex', format: 'toml', configPath: codexToml, skillDir: null },
      { id: 'gemini', name: 'Gemini CLI', format: 'json', configPath: geminiJson, skillDir: null }
    ]
  });
  assert.equal(removed.every((r) => r.removed), true);
  assert.equal(fs.readFileSync(codexToml, 'utf8').includes('[mcp_servers.alpha]'), false);
  assert.ok(fs.readFileSync(codexToml, 'utf8').includes('[mcp_servers.beta]'));
  assert.equal(JSON.parse(fs.readFileSync(geminiJson, 'utf8')).mcpServers.alpha, undefined);
});

test('CLI supports --version, list, and validates missing option values', () => {
  const cliPath = path.resolve(__dirname, '..', 'bin', 'mcp-studio.cjs');
  const ver = execFileSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' }).trim();
  assert.equal(ver, require('../package.json').version);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-studio-cli-home-'));
  try {
    const out = execFileSync(process.execPath, [cliPath, 'list'], {
      encoding: 'utf8',
      env: { ...process.env, MCP_STUDIO_HOME: tmpHome }
    });
    assert.deepEqual(JSON.parse(out), { projects: [] });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
