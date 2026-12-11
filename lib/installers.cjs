'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SKILL_NAME = 'mcp-studio';
const SERVER_NAME = 'mcp-studio';
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const UNSAFE_SERVER_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeServerName(serverName) {
  const name = String(serverName || '').trim();
  if (!name || UNSAFE_SERVER_NAMES.has(name)) {
    throw new Error(`Invalid or unsafe MCP server name: ${serverName}`);
  }
  return name;
}

function atomicWriteText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readTextSafe(filePath) {
  if (!fs.existsSync(filePath)) return '';
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink()) throw new Error(`Refusing symlink config path: ${filePath}`);
  if (!st.isFile() || st.size > MAX_CONFIG_BYTES) {
    throw new Error(`Invalid or oversized config file: ${filePath}`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

function getClientTargets({
  home = os.homedir(),
  appdata = process.env.APPDATA || path.join(home, '.config'),
  platform = process.platform
} = {}) {
  const claudeDesktop =
    platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : path.join(appdata, 'Claude', 'claude_desktop_config.json');

  return [
    {
      id: 'codex',
      name: 'Codex',
      format: 'toml',
      configPath: path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'),
      skillDir: path.join(home, '.agents', 'skills', SKILL_NAME),
      extraSkillDirs: [path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'skills', SKILL_NAME)]
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      format: 'json',
      configPath: path.join(home, '.gemini', 'settings.json'),
      skillDir: path.join(home, '.gemini', 'skills', SKILL_NAME)
    },
    {
      id: 'claude-code',
      name: 'Claude Code',
      format: 'json',
      configPath: path.join(home, '.claude.json'),
      skillDir: path.join(home, '.claude', 'skills', SKILL_NAME)
    },
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      format: 'json',
      configPath: claudeDesktop,
      skillDir: null
    }
  ];
}

function tomlSectionSpan(text, serverName) {
  const safeInput = assertSafeServerName(serverName);
  const escaped = safeInput.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRe = new RegExp(`^\\[mcp_servers\\.(?:"${escaped}"|'${escaped}'|${escaped})\\][ \\t]*\\r?$`, 'm');
  const match = headerRe.exec(text);
  if (!match) return null;
  const start = match.index;
  const after = text.slice(start + match[0].length);
  const subtableLookahead = `mcp_servers\\.(?:"${escaped}"|'${escaped}'|${escaped})\\.[^\\]]+`;
  const nextTop = after.search(new RegExp(`\\r?\\n\\[(?!${subtableLookahead}\\])[^\\]]+\\]`));
  const end = nextTop === -1 ? text.length : start + match[0].length + nextTop + (after[nextTop] === '\r' ? 2 : 1);
  return [start, end];
}

function formatTomlServerSection(serverName, def, eol = '\n') {
  const safeInput = assertSafeServerName(serverName);
  const safeName = /^[A-Za-z0-9_-]+$/.test(safeInput) ? safeInput : JSON.stringify(safeInput);
  const lines = [
    `[mcp_servers.${safeName}]`,
    `command = ${JSON.stringify(def.command)}`,
    `args = ${JSON.stringify(def.args || [])}`
  ];
  if (def.env && Object.keys(def.env).length > 0) {
    lines.push('', `[mcp_servers.${safeName}.env]`);
    for (const [k, v] of Object.entries(def.env)) {
      lines.push(`${k} = ${JSON.stringify(String(v))}`);
    }
  }
  return lines.join(eol) + eol;
}

function upsertTomlMcpServer(text, serverName, def) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const section = formatTomlServerSection(serverName, def, eol);
  const span = tomlSectionSpan(text, serverName);
  if (span) {
    const before = text.slice(0, span[0]).replace(/\s+$/, '');
    const after = text.slice(span[1]).replace(/^\s+/, '');
    return [before, section.trimEnd(), after].filter(Boolean).join(eol + eol) + eol;
  }
  const base = text.trimEnd();
  return base ? `${base}${eol}${eol}${section}` : section;
}

function removeTomlMcpServer(text, serverName) {
  const span = tomlSectionSpan(text, serverName);
  if (!span) return { changed: false, content: text };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const before = text.slice(0, span[0]).replace(/\s+$/, '');
  const after = text.slice(span[1]).replace(/^\s+/, '');
  const next = [before, after].filter(Boolean).join(eol + eol);
  return { changed: true, content: next ? next + eol : '' };
}

function upsertJsonMcpServer(text, serverName, def) {
  const safeName = assertSafeServerName(serverName);
  const parsed = text.trim() ? JSON.parse(text) : {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Config JSON root must be an object.');
  }
  if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers)) {
    parsed.mcpServers = {};
  }
  Object.defineProperty(parsed.mcpServers, safeName, {
    value: def,
    enumerable: true,
    writable: true,
    configurable: true
  });
  return JSON.stringify(parsed, null, 2) + '\n';
}

function removeJsonMcpServer(text, serverName) {
  const safeName = assertSafeServerName(serverName);
  if (!text.trim()) return { changed: false, content: text };
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Config JSON root must be an object.');
  }
  if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object' || !Object.hasOwn(parsed.mcpServers, safeName)) {
    return { changed: false, content: text };
  }
  delete parsed.mcpServers[safeName];
  return { changed: true, content: JSON.stringify(parsed, null, 2) + '\n' };
}

function copyDirRecursive(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dest);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dest);
    }
  }
}

function installMcpServerToClients({
  serverName,
  nodeCommand = process.execPath,
  mcpServerScript,
  env = null,
  skillSourceDir = null,
  targets = getClientTargets(),
  clientIds = null
} = {}) {
  if (!serverName || !mcpServerScript) {
    throw new Error('serverName and mcpServerScript are required.');
  }
  const selected = Array.isArray(clientIds) && clientIds.length
    ? targets.filter((t) => clientIds.includes(t.id))
    : targets;

  const def = {
    command: nodeCommand,
    args: [path.resolve(mcpServerScript)],
    ...(env && Object.keys(env).length ? { env } : {})
  };

  const results = [];
  for (const target of selected) {
    const entry = { id: target.id, name: target.name, configPath: target.configPath };
    try {
      const existing = readTextSafe(target.configPath);
      const next =
        target.format === 'toml'
          ? upsertTomlMcpServer(existing, serverName, def)
          : upsertJsonMcpServer(existing, serverName, def);
      atomicWriteText(target.configPath, next);
      entry.mcpInstalled = true;
    } catch (err) {
      entry.mcpInstalled = false;
      entry.mcpError = err.message;
    }

    if (skillSourceDir && target.skillDir && fs.existsSync(skillSourceDir)) {
      try {
        copyDirRecursive(skillSourceDir, target.skillDir);
        for (const extraDir of target.extraSkillDirs || []) {
          copyDirRecursive(skillSourceDir, extraDir);
        }
        entry.skillInstalled = true;
      } catch (err) {
        entry.skillInstalled = false;
        entry.skillError = err.message;
      }
    }
    results.push(entry);
  }
  return results;
}

function installStudioClients(opts = {}) {
  return installMcpServerToClients({
    serverName: SERVER_NAME,
    nodeCommand: opts.nodeCommand || process.execPath,
    mcpServerScript: opts.mcpServerScript || path.resolve(__dirname, '..', 'bin', 'mcp-server.cjs'),
    skillSourceDir: opts.skillSourceDir || path.resolve(__dirname, '..', 'skill'),
    targets: opts.targets || getClientTargets(),
    clientIds: opts.clientIds || null
  });
}

function checkStudioStatus(targets = getClientTargets()) {
  return targets.map((t) => {
    let mcpConfigured = false;
    const configExists = fs.existsSync(t.configPath);
    if (configExists) {
      try {
        const raw = readTextSafe(t.configPath);
        if (t.format === 'toml') {
          mcpConfigured = Boolean(tomlSectionSpan(raw, SERVER_NAME));
        } else {
          const parsed = raw.trim() ? JSON.parse(raw) : {};
          mcpConfigured = Boolean(parsed.mcpServers && parsed.mcpServers[SERVER_NAME]);
        }
      } catch {}
    }
    const skillInstalled = Boolean(t.skillDir && fs.existsSync(path.join(t.skillDir, 'SKILL.md')));
    return {
      id: t.id,
      name: t.name,
      configPath: t.configPath,
      configExists,
      mcpConfigured,
      skillDir: t.skillDir,
      skillInstalled
    };
  });
}

function removeMcpServerFromClients({
  serverName,
  targets = getClientTargets(),
  clientIds = null
} = {}) {
  const safeName = assertSafeServerName(serverName);
  const selected = Array.isArray(clientIds) && clientIds.length
    ? targets.filter((t) => clientIds.includes(t.id))
    : targets;

  const results = [];
  for (const target of selected) {
    const entry = { id: target.id, name: target.name, configPath: target.configPath };
    if (!fs.existsSync(target.configPath)) {
      entry.removed = false;
      entry.reason = 'not_found';
      results.push(entry);
      continue;
    }
    try {
      const existing = readTextSafe(target.configPath);
      const outcome = target.format === 'toml'
        ? removeTomlMcpServer(existing, safeName)
        : removeJsonMcpServer(existing, safeName);
      if (outcome.changed) {
        atomicWriteText(target.configPath, outcome.content);
      }
      entry.removed = outcome.changed;
      if (!outcome.changed) entry.reason = 'not_configured';
    } catch (err) {
      entry.removed = false;
      entry.error = err.message;
    }
    results.push(entry);
  }
  return results;
}

module.exports = {
  SKILL_NAME,
  SERVER_NAME,
  getClientTargets,
  upsertTomlMcpServer,
  removeTomlMcpServer,
  upsertJsonMcpServer,
  removeJsonMcpServer,
  installMcpServerToClients,
  removeMcpServerFromClients,
  installStudioClients,
  checkStudioStatus
};
