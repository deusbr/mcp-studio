#!/usr/bin/env node
'use strict';

const {
  TARGET_TEMPLATES,
  WINDOWS_PRESETS,
  inspectOpenApiSpec,
  inspectCliHelp,
  inspectWindowsApps,
  buildWindowsAppBlueprint
} = require('../lib/blueprints.cjs');
const { probeMcpServer, runGeneratedTests } = require('../lib/prober.cjs');
const { StudioStore, defaultStudioHome } = require('../lib/store.cjs');
const { createStudioWebServer } = require('../lib/studio-web.cjs');
const { installStudioClients, checkStudioStatus, installMcpServerToClients, removeMcpServerFromClients } = require('../lib/installers.cjs');
const pkg = require('../package.json');

function requireOptionValue(flag, rest, i) {
  if (i + 1 >= rest.length) {
    throw new Error(`Missing value for ${flag}`);
  }
  return rest[i + 1];
}

function parseArgs(argv) {
  const [cmd = 'help', ...rest] = argv;
  const opts = { cmd, port: 4325, clients: null, helpArgs: ['--help'], maxTools: undefined };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--port') {
      const rawPort = requireOptionValue(a, rest, i++);
      const parsed = Number(rawPort);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: ${rawPort}`);
      }
      opts.port = parsed;
    } else if (a === '--clients') opts.clients = requireOptionValue(a, rest, i++).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--spec') opts.spec = requireOptionValue(a, rest, i++);
    else if (a === '--command') opts.command = requireOptionValue(a, rest, i++);
    else if (a === '--help-args') opts.helpArgs = requireOptionValue(a, rest, i++).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--max-tools') opts.maxTools = Number(requireOptionValue(a, rest, i++));
    else if (a === '--preset') opts.preset = requireOptionValue(a, rest, i++);
    else if (a === '--app') opts.app = requireOptionValue(a, rest, i++);
    else if (a === '--process') opts.process = requireOptionValue(a, rest, i++);
    else if (a === '--out') opts.out = requireOptionValue(a, rest, i++);
    else if (a === '--slug') opts.slug = requireOptionValue(a, rest, i++);
    else if (a === '-h' || a === '--help') opts.cmd = 'help';
    else if (a === '-v' || a === '--version') opts.cmd = 'version';
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const store = new StudioStore(defaultStudioHome());

  if (opts.cmd === 'version' || opts.cmd === '--version' || opts.cmd === '-v') {
    console.log(pkg.version);
    return;
  }
  if (opts.cmd === 'help' || opts.cmd === '--help' || opts.cmd === '-h') {
    console.log('Usage: mcp-studio <web|mcp|install|status|list|templates|scan-windows|from-openapi|from-cli|from-windows|test|install-generated|uninstall-generated> [options]');
    return;
  }
  if (opts.cmd === 'mcp') {
    require('./mcp-server.cjs');
    return;
  }
  if (opts.cmd === 'status') {
    console.log(JSON.stringify(checkStudioStatus(), null, 2));
    return;
  }
  if (opts.cmd === 'list') {
    console.log(JSON.stringify({ projects: store.listProjects() }, null, 2));
    return;
  }
  if (opts.cmd === 'install') {
    console.log(JSON.stringify(installStudioClients({ clientIds: opts.clients }), null, 2));
    return;
  }
  if (opts.cmd === 'templates') {
    console.log(JSON.stringify({ templates: Object.values(TARGET_TEMPLATES), windowsPresets: Object.values(WINDOWS_PRESETS) }, null, 2));
    return;
  }
  if (opts.cmd === 'scan-windows') {
    console.log(JSON.stringify(inspectWindowsApps(), null, 2));
    return;
  }
  if (opts.cmd === 'from-openapi') {
    if (!opts.spec) throw new Error('--spec <path> is required for from-openapi.');
    const bp = inspectOpenApiSpec({ specPath: opts.spec, maxTools: opts.maxTools });
    console.log(JSON.stringify(store.createProject(bp, { outputDir: opts.out }), null, 2));
    return;
  }
  if (opts.cmd === 'from-cli') {
    if (!opts.command) throw new Error('--command <name> is required for from-cli.');
    const bp = inspectCliHelp({ command: opts.command, helpArgs: opts.helpArgs });
    console.log(JSON.stringify(store.createProject(bp, { outputDir: opts.out }), null, 2));
    return;
  }
  if (opts.cmd === 'from-windows') {
    const bp = buildWindowsAppBlueprint({ preset: opts.preset, appName: opts.app, processName: opts.process });
    console.log(JSON.stringify(store.createProject(bp, { outputDir: opts.out }), null, 2));
    return;
  }
  if (opts.cmd === 'test') {
    if (!opts.slug) throw new Error('--slug <name> is required for test.');
    const project = store.getProject(opts.slug);
    const test = await runGeneratedTests(project.outputDir);
    const probe = await probeMcpServer({ serverPath: project.serverPath });
    console.log(JSON.stringify({ test, probe }, null, 2));
    if (!test.passed || !probe.ok) process.exitCode = 1;
    return;
  }
  if (opts.cmd === 'install-generated') {
    if (!opts.slug) throw new Error('--slug <name> is required for install-generated.');
    const project = store.getProject(opts.slug);
    console.log(JSON.stringify(installMcpServerToClients({ serverName: project.slug, mcpServerScript: project.serverPath, clientIds: opts.clients }), null, 2));
    return;
  }
  if (opts.cmd === 'uninstall-generated') {
    if (!opts.slug) throw new Error('--slug <name> is required for uninstall-generated.');
    const results = removeMcpServerFromClients({ serverName: opts.slug, clientIds: opts.clients });
    console.log(JSON.stringify({ slug: opts.slug, results }, null, 2));
    return;
  }
  if (opts.cmd === 'web') {
    const web = createStudioWebServer({ store, port: opts.port });
    const info = await web.listen();
    console.log(`MCP Studio Web Workbench running at ${info.url} (home: ${store.studioHome})`);
    const shutdown = () => web.close().finally(() => process.exit(0));
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  throw new Error(`Unknown command: ${opts.cmd}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
