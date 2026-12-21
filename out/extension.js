"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const child_process_1 = require("child_process");
const fs = __importStar(require("fs/promises"));
const path = __importStar(require("path"));
const crypto = __importStar(require("crypto"));
const STORAGE_KEY = 'projectLauncher.projects.v1';
const PENDING_RUN_KEY = 'projectLauncher.pendingRuns.v1';
const MAX_FOLDERS = 10;
function activate(context) {
    const provider = new LauncherViewProvider(context);
    context.subscriptions.push(vscode.window.registerWebviewViewProvider('projectLauncher.home', provider));
    void consumePendingRunsForWorkspace(context);
}
function deactivate() { }
function normalizeKey(folderPath) {
    const normalized = path.normalize(folderPath);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
function getShellOptions(profile) {
    if (process.platform === 'win32') {
        switch (profile) {
            case 'cmd':
                return { name: 'Launcher (CMD)', shellPath: 'cmd.exe' };
            case 'powershell':
                return { name: 'Launcher (PowerShell)', shellPath: 'powershell.exe' };
            case 'pwsh':
                return { name: 'Launcher (pwsh)', shellPath: 'pwsh.exe' };
            case 'bash':
                return {
                    name: 'Launcher (Bash)',
                    shellPath: 'C:\\Program Files\\Git\\bin\\bash.exe',
                    shellArgs: ['--login', '-i']
                };
            default:
                return { name: 'Launcher' };
        }
    }
    return {
        name: profile === 'default' ? 'Launcher' : `Launcher (${profile})`,
        shellPath: profile === 'bash' ? '/bin/bash' : undefined
    };
}
async function consumePendingRunsForWorkspace(context) {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.length)
        return;
    const pending = context.globalState.get(PENDING_RUN_KEY, {});
    let changed = false;
    for (const wf of folders) {
        const key = normalizeKey(wf.uri.fsPath);
        const target = pending[key];
        if (!target || !target.command?.trim() || target.autoRun === false)
            continue;
        const opts = getShellOptions(target.terminal || 'default');
        const terminal = vscode.window.createTerminal({
            ...opts,
            cwd: wf.uri
        });
        terminal.show(true);
        terminal.sendText(target.command.trim(), true);
        delete pending[key];
        changed = true;
    }
    if (changed) {
        await context.globalState.update(PENDING_RUN_KEY, pending);
    }
}
async function inspectFolder(folderPath) {
    const meta = { scripts: [], exists: false };
    try {
        const stat = await fs.stat(folderPath);
        if (!stat.isDirectory())
            return meta;
        meta.exists = true;
    }
    catch {
        return meta;
    }
    const pkgPath = path.join(folderPath, 'package.json');
    try {
        const raw = await fs.readFile(pkgPath, 'utf8');
        const pkg = JSON.parse(raw);
        if (pkg.scripts && typeof pkg.scripts === 'object') {
            meta.scripts = Object.keys(pkg.scripts);
        }
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        if (deps['@angular/core'])
            meta.stack = 'Angular';
        else if (deps['next'])
            meta.stack = 'Next.js';
        else if (deps['react'])
            meta.stack = 'React';
        else if (deps['express'] || deps['fastify'] || deps['nest'])
            meta.stack = 'Node API';
        else
            meta.stack = 'Node';
        return meta;
    }
    catch {
        // Non-Node project fallback checks
    }
    try {
        await fs.access(path.join(folderPath, 'composer.json'));
        meta.stack = 'PHP';
        return meta;
    }
    catch { }
    try {
        await fs.access(path.join(folderPath, 'requirements.txt'));
        meta.stack = 'Python';
        return meta;
    }
    catch { }
    return meta;
}
class LauncherViewProvider {
    context;
    view;
    constructor(context) {
        this.context = context;
    }
    resolveWebviewView(webviewView) {
        this.view = webviewView;
        webviewView.webview.options = { enableScripts: true };
        webviewView.webview.html = this.getHtml();
        webviewView.webview.onDidReceiveMessage(async (msg) => {
            const projects = this.getProjects();
            if (msg.type === 'ready') {
                await this.postProjects(projects);
            }
            if (msg.type === 'createProject') {
                const name = String(msg.name || '').trim();
                if (!name)
                    return;
                projects.unshift({ id: crypto.randomUUID(), name, folders: [] });
                await this.saveProjects(projects);
            }
            if (msg.type === 'deleteProject') {
                const filtered = projects.filter((p) => p.id !== msg.projectId);
                await this.saveProjects(filtered);
            }
            if (msg.type === 'addFolders') {
                const project = projects.find((p) => p.id === msg.projectId);
                if (!project)
                    return;
                if (project.folders.length >= MAX_FOLDERS) {
                    vscode.window.showWarningMessage(`Max ${MAX_FOLDERS} folders allowed per project.`);
                    return;
                }
                const picked = await vscode.window.showOpenDialog({
                    canSelectFolders: true,
                    canSelectMany: true,
                    openLabel: 'Select Project Folders'
                });
                if (!picked?.length)
                    return;
                const existing = new Set(project.folders.map((f) => normalizeKey(f.path)));
                let added = 0;
                for (const uri of picked) {
                    if (project.folders.length >= MAX_FOLDERS)
                        break;
                    const normalized = path.normalize(uri.fsPath);
                    const key = normalizeKey(normalized);
                    if (!existing.has(key)) {
                        existing.add(key);
                        project.folders.push({
                            path: normalized,
                            command: '',
                            terminal: 'default',
                            autoRun: true
                        });
                        added++;
                    }
                }
                if (picked.length > added && project.folders.length >= MAX_FOLDERS) {
                    vscode.window.showInformationMessage(`Added ${added} folder(s). Capped at ${MAX_FOLDERS} editors per project.`);
                }
                await this.saveProjects(projects);
            }
            if (msg.type === 'updateFolderConfig') {
                const project = projects.find((p) => p.id === msg.projectId);
                if (!project)
                    return;
                const target = project.folders.find((f) => f.path === msg.folderPath);
                if (!target)
                    return;
                target.command = String(msg.command ?? '').trim();
                target.terminal = msg.terminal || 'default';
                target.autoRun = Boolean(msg.autoRun);
                await this.saveProjects(projects);
            }
            if (msg.type === 'removeFolder') {
                const project = projects.find((p) => p.id === msg.projectId);
                if (!project)
                    return;
                project.folders = project.folders.filter((f) => f.path !== msg.folderPath);
                await this.saveProjects(projects);
            }
            if (msg.type === 'launchFolder') {
                const project = projects.find((p) => p.id === msg.projectId);
                const folder = project?.folders.find((f) => f.path === msg.folderPath);
                if (!folder)
                    return;
                const runScript = msg.runScript !== false;
                if (runScript && folder.command?.trim() && folder.autoRun !== false) {
                    await this.queuePendingRuns([folder]);
                }
                await this.openSeparateEditor(folder.path);
            }
            if (msg.type === 'launchProject') {
                const project = projects.find((p) => p.id === msg.projectId);
                if (!project || project.folders.length === 0) {
                    vscode.window.showWarningMessage('Add at least one folder path before launching.');
                    return;
                }
                const runScripts = msg.runScripts !== false;
                const targets = project.folders.slice(0, MAX_FOLDERS);
                if (runScripts) {
                    const runnable = targets.filter((f) => f.command?.trim() && f.autoRun !== false);
                    await this.queuePendingRuns(runnable);
                }
                for (const folder of targets) {
                    await this.openSeparateEditor(folder.path);
                }
            }
            if (msg.type === 'exportProjects') {
                const uri = await vscode.window.showSaveDialog({
                    defaultUri: vscode.Uri.file('vscode-project-launcher.json'),
                    filters: { JSON: ['json'] },
                    saveLabel: 'Export Projects'
                });
                if (!uri)
                    return;
                const payload = JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), projects }, null, 2);
                await fs.writeFile(uri.fsPath, payload, 'utf8');
                vscode.window.showInformationMessage(`Exported ${projects.length} project(s).`);
            }
            if (msg.type === 'importProjects') {
                const picks = await vscode.window.showOpenDialog({
                    canSelectMany: false,
                    filters: { JSON: ['json'] },
                    openLabel: 'Import Projects'
                });
                if (!picks?.length)
                    return;
                try {
                    const rawText = await fs.readFile(picks[0].fsPath, 'utf8');
                    const parsed = JSON.parse(rawText);
                    const rawList = Array.isArray(parsed) ? parsed : parsed.projects;
                    if (!Array.isArray(rawList)) {
                        vscode.window.showErrorMessage('Invalid Project Launcher JSON file.');
                        return;
                    }
                    const imported = this.normalizeProjects(rawList);
                    const merged = [...imported, ...projects];
                    await this.saveProjects(merged);
                    vscode.window.showInformationMessage(`Imported ${imported.length} project(s).`);
                }
                catch (err) {
                    vscode.window.showErrorMessage(`Failed to import JSON: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        });
    }
    async queuePendingRuns(folders) {
        if (!folders.length)
            return;
        const pending = this.context.globalState.get(PENDING_RUN_KEY, {});
        for (const folder of folders) {
            pending[normalizeKey(folder.path)] = folder;
        }
        await this.context.globalState.update(PENDING_RUN_KEY, pending);
    }
    async openSeparateEditor(folderPath) {
        const uri = vscode.Uri.file(folderPath);
        try {
            await vscode.commands.executeCommand('vscode.openFolder', uri, {
                forceNewWindow: true
            });
            return;
        }
        catch {
            // Fallback to spawning the current VS Code executable directly
        }
        const args = ['--new-window', folderPath];
        (0, child_process_1.execFile)(process.execPath, args, { windowsHide: true }, (err) => {
            if (err) {
                vscode.window.showErrorMessage(`Failed to open window for "${folderPath}": ${err.message}`);
            }
        });
    }
    normalizeProjects(raw) {
        return raw
            .filter((p) => p && typeof p.name === 'string')
            .map((p) => ({
            id: typeof p.id === 'string' && p.id ? p.id : crypto.randomUUID(),
            name: p.name.trim() || 'Untitled Project',
            folders: (Array.isArray(p.folders) ? p.folders : [])
                .slice(0, MAX_FOLDERS)
                .map((f) => typeof f === 'string'
                ? { path: path.normalize(f), command: '', terminal: 'default', autoRun: true }
                : {
                    path: path.normalize(f.path),
                    command: f.command || '',
                    terminal: f.terminal || 'default',
                    autoRun: f.autoRun !== false
                })
        }));
    }
    getProjects() {
        const raw = this.context.globalState.get(STORAGE_KEY, []);
        return this.normalizeProjects(raw);
    }
    async saveProjects(projects) {
        await this.context.globalState.update(STORAGE_KEY, projects);
        await this.postProjects(projects);
    }
    async postProjects(projects) {
        const metaMap = {};
        for (const p of projects) {
            for (const f of p.folders) {
                const key = normalizeKey(f.path);
                if (!metaMap[key]) {
                    metaMap[key] = await inspectFolder(f.path);
                }
            }
        }
        this.view?.webview.postMessage({ type: 'projects', projects, metaMap });
    }
    getHtml() {
        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  :root {
    --bg: var(--vscode-sideBar-background, #1e1e1e);
    --surface: var(--vscode-editorWidget-background, #252526);
    --surface-hover: var(--vscode-list-hoverBackground, #2a2d2e);
    --border: var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
    --text: var(--vscode-foreground, #cccccc);
    --muted: var(--vscode-descriptionForeground, #9d9d9d);
    --accent: var(--vscode-button-background, #0e639c);
    --accent-hover: var(--vscode-button-hoverBackground, #1177bb);
    --accent-fg: var(--vscode-button-foreground, #ffffff);
    --secondary-bg: var(--vscode-button-secondaryBackground, #3a3d41);
    --secondary-hover: var(--vscode-button-secondaryHoverBackground, #45494e);
    --secondary-fg: var(--vscode-button-secondaryForeground, #ffffff);
    --input-bg: var(--vscode-input-background, #3c3c3c);
    --input-border: var(--vscode-input-border, transparent);
    --focus: var(--vscode-focusBorder, #007fd4);
    --danger: var(--vscode-errorForeground, #f48771);
    --radius: 8px;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 12px;
    font-family: var(--vscode-font-family, system-ui, sans-serif);
    font-size: var(--vscode-font-size, 13px);
    color: var(--text); background: var(--bg);
  }
  .header { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 10px; }
  .header h2 { margin: 0; font-size: 12px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); }
  .header-actions { display: flex; gap: 4px; }
  .summary { font-size: 11px; color: var(--muted); margin-bottom: 8px; }
  .create-box { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
  input[type="text"], select {
    width: 100%; padding: 6px 8px; border-radius: 6px;
    border: 1px solid var(--input-border);
    background: var(--input-bg); color: var(--vscode-input-foreground, var(--text));
    font-family: inherit; font-size: 12px;
  }
  button {
    display: inline-flex; align-items: center; justify-content: center; gap: 4px;
    border: 1px solid transparent; border-radius: 6px; font-family: inherit;
    font-size: 12px; font-weight: 500; cursor: pointer;
  }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-primary { background: var(--accent); color: var(--accent-fg); padding: 7px 10px; }
  .btn-secondary { width: 100%; background: var(--secondary-bg); color: var(--secondary-fg); padding: 6px 9px; }
  .btn-launch { background: var(--accent); color: var(--accent-fg); padding: 4px 8px; font-size: 11px; }
  .btn-ghost { background: var(--secondary-bg); color: var(--secondary-fg); padding: 4px 7px; font-size: 11px; }
  .btn-icon { background: transparent; color: var(--muted); padding: 3px 6px; font-size: 11px; }
  .btn-icon:hover:not(:disabled) { background: var(--surface-hover); color: var(--text); }
  .btn-icon.danger:hover:not(:disabled) { color: var(--danger); }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px; margin-bottom: 10px; }
  .card-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 8px; }
  .title-wrap { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .project-title { font-weight: 600; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .count-pill { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: rgba(128,128,128,0.18); color: var(--muted); }
  .card-actions { display: flex; gap: 4px; flex-shrink: 0; }
  .folder-list { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; }
  .folder-row { padding: 7px 8px; border-radius: 6px; background: rgba(128,128,128,0.08); border: 1px solid rgba(128,128,128,0.14); }
  .folder-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .folder-title { display: flex; align-items: center; gap: 5px; min-width: 0; }
  .folder-name { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .badge { font-size: 9px; text-transform: uppercase; padding: 1px 5px; border-radius: 4px; background: rgba(14,99,156,0.25); color: #7cc4fa; }
  .badge.missing { background: rgba(244,135,113,0.2); color: var(--danger); }
  .folder-path { font-size: 10px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin: 2px 0 6px; }
  .cmd-grid { display: grid; grid-template-columns: 1fr 88px; gap: 5px; margin-bottom: 5px; }
  .cmd-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11px; color: var(--muted); }
</style>
</head>
<body>
  <div class="header">
    <h2>Projects</h2>
    <div class="header-actions">
      <button class="btn-ghost" type="button" onclick="vscode.postMessage({ type: 'exportProjects' })">Export</button>
      <button class="btn-ghost" type="button" onclick="vscode.postMessage({ type: 'importProjects' })">Import</button>
    </div>
  </div>
  <div class="summary" id="summary">0 projects · 0 paths</div>

  <div class="create-box">
    <input id="projName" type="text" placeholder="Project name (e.g. Konkan Matrimony)" />
    <button id="addProj" class="btn-primary" type="button">+ Add Project</button>
  </div>
  <div id="list"></div>

  <script>
    const vscode = acquireVsCodeApi();
    const listEl = document.getElementById('list');
    const summaryEl = document.getElementById('summary');
    const inputEl = document.getElementById('projName');

    function submitProject() {
      const name = inputEl.value.trim();
      if (!name) return;
      vscode.postMessage({ type: 'createProject', name });
      inputEl.value = '';
    }
    document.getElementById('addProj').addEventListener('click', submitProject);
    inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitProject(); });

    function normKey(p) { return String(p).toLowerCase(); }
    function folderName(p) {
      const parts = String(p).split(/[\\\\/]/).filter(Boolean);
      return parts[parts.length - 1] || p;
    }
    function esc(s) {
      return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    window.addEventListener('message', (e) => {
      if (e.data.type !== 'projects') return;
      const projects = e.data.projects || [];
      const metaMap = e.data.metaMap || {};
      const total = projects.reduce((acc, p) => acc + p.folders.length, 0);
      summaryEl.textContent = \`\${projects.length} projects · \${total} paths\`;

      if (!projects.length) {
        listEl.innerHTML = '<div style="opacity:0.7;font-size:12px;">No projects yet.</div>';
        return;
      }

      listEl.innerHTML = projects.map((p, pi) => {
        const rows = p.folders.map((f, fi) => {
          const idBase = \`\${pi}_\${fi}\`;
          const term = f.terminal || 'default';
          const meta = metaMap[normKey(f.path)] || { scripts: [], exists: true };
          const scripts = meta.scripts || [];

          return \`
            <div class="folder-row">
              <div class="folder-top">
                <div class="folder-title">
                  <span class="folder-name">\${esc(folderName(f.path))}</span>
                  \${meta.stack ? \`<span class="badge">\${esc(meta.stack)}</span>\` : ''}
                  \${!meta.exists ? '<span class="badge missing">Missing</span>' : ''}
                </div>
                <div style="display:flex;gap:2px;">
                  <button class="btn-icon" type="button" title="Open single folder" onclick="launchOne('\${p.id}','\${encodeURIComponent(f.path)}')">↗</button>
                  <button class="btn-icon danger" type="button" title="Remove folder" onclick="rm('\${p.id}','\${encodeURIComponent(f.path)}')">✕</button>
                </div>
              </div>
              <div class="folder-path" title="\${esc(f.path)}">\${esc(f.path)}</div>
              <div class="cmd-grid">
                <input id="cmd_\${idBase}" type="text" value="\${esc(f.command || '')}" placeholder="npm run dev" onchange="saveCfg('\${p.id}','\${encodeURIComponent(f.path)}','\${idBase}')" />
                <select id="term_\${idBase}" onchange="saveCfg('\${p.id}','\${encodeURIComponent(f.path)}','\${idBase}')">
                  <option value="default" \${term==='default'?'selected':''}>Default</option>
                  <option value="cmd" \${term==='cmd'?'selected':''}>CMD</option>
                  <option value="powershell" \${term==='powershell'?'selected':''}>PowerShell</option>
                  <option value="pwsh" \${term==='pwsh'?'selected':''}>pwsh</option>
                  <option value="bash" \${term==='bash'?'selected':''}>Bash</option>
                </select>
              </div>
              <div class="cmd-foot">
                <label style="display:flex;align-items:center;gap:4px;">
                  <input id="auto_\${idBase}" type="checkbox" \${f.autoRun !== false ? 'checked' : ''} onchange="saveCfg('\${p.id}','\${encodeURIComponent(f.path)}','\${idBase}')" />
                  Auto-run
                </label>
                \${scripts.length ? \`
                  <select style="width:auto;padding:2px 6px;font-size:11px;" onchange="pickScript('\${p.id}','\${encodeURIComponent(f.path)}','\${idBase}',this.value)">
                    <option value="">Scripts...</option>
                    \${scripts.map(s => \`<option value="npm run \${esc(s)}">npm run \${esc(s)}</option>\`).join('')}
                  </select>
                \` : ''}
              </div>
            </div>
          \`;
        }).join('');

        return \`
          <section class="card">
            <div class="card-top">
              <div class="title-wrap">
                <span class="project-title">\${esc(p.name)}</span>
                <span class="count-pill">\${p.folders.length}/10</span>
              </div>
              <div class="card-actions">
                <button class="btn-launch" type="button" \${!p.folders.length?'disabled':''} onclick="launch('\${p.id}', true)">▶ Launch</button>
                <button class="btn-ghost" type="button" \${!p.folders.length?'disabled':''} title="Open windows without running scripts" onclick="launch('\${p.id}', false)">Only</button>
                <button class="btn-icon danger" type="button" onclick="delProj('\${p.id}')">🗑</button>
              </div>
            </div>
            \${rows ? \`<div class="folder-list">\${rows}</div>\` : ''}
            <button class="btn-secondary" type="button" \${p.folders.length>=10?'disabled':''} onclick="pick('\${p.id}')">+ Select Paths</button>
          </section>
        \`;
      }).join('');
    });

    window.saveCfg = (projectId, encPath, idBase) => {
      const folderPath = decodeURIComponent(encPath);
      const command = document.getElementById('cmd_' + idBase)?.value || '';
      const terminal = document.getElementById('term_' + idBase)?.value || 'default';
      const autoRun = Boolean(document.getElementById('auto_' + idBase)?.checked);
      vscode.postMessage({ type: 'updateFolderConfig', projectId, folderPath, command, terminal, autoRun });
    };
    window.pickScript = (projectId, encPath, idBase, cmd) => {
      if (!cmd) return;
      const el = document.getElementById('cmd_' + idBase);
      if (el) el.value = cmd;
      window.saveCfg(projectId, encPath, idBase);
    };
    window.launchOne = (projectId, encPath) =>
      vscode.postMessage({ type: 'launchFolder', projectId, folderPath: decodeURIComponent(encPath), runScript: true });
    window.pick = (projectId) => vscode.postMessage({ type: 'addFolders', projectId });
    window.rm = (projectId, encPath) => vscode.postMessage({ type: 'removeFolder', projectId, folderPath: decodeURIComponent(encPath) });
    window.delProj = (projectId) => vscode.postMessage({ type: 'deleteProject', projectId });
    window.launch = (projectId, runScripts) => vscode.postMessage({ type: 'launchProject', projectId, runScripts });
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
    }
}
//# sourceMappingURL=extension.js.map