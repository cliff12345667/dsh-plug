/**
 * Pi 任务面板 · Host 半身
 *
 * 只做一件事：把 Pi 工作台编排器的状态文件变成一个同源 JSON 接口，
 * 由 Web Client 半身轮询渲染。不写任何文件，不改编排器状态。
 *
 * 数据源（全部只读）：
 *   %LOCALAPPDATA%\PiWorkbench\team\state\workspaces.json   项目 → 工作目录 → DSH 会话
 *   %LOCALAPPDATA%\PiWorkbench\team\state\tasks\*.json      每次任务的档案
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const TEAM_ROOT = join(process.env.LOCALAPPDATA || '', 'PiWorkbench', 'team');
const STATE_DIR = join(TEAM_ROOT, 'state');
const TASK_DIR = join(STATE_DIR, 'tasks');

const readJson = (file, fallback) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};

function snapshot() {
  const registry = readJson(join(STATE_DIR, 'workspaces.json'), { projects: [] });
  const projects = (registry.projects || []).map(project => ({
    id: project.id,
    title: project.title,
    root: project.root,
    sessionId: project.dshSessionId || '',
    runs: project.runs || 0,
    lastUsedAt: project.lastUsedAt || '',
  }));

  let files = [];
  try {
    files = readdirSync(TASK_DIR).filter(name => name.endsWith('.json'));
  } catch {
    files = [];
  }
  const tasks = files
    .map(name => readJson(join(TASK_DIR, name), null))
    .filter(Boolean)
    .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
    .slice(0, 12)
    .map(task => ({
      id: task.taskId || '',
      at: task.startedAt || '',
      prompt: String(task.prompt || '').slice(0, 140),
      workspace: task.workspace?.title || '',
      sessionId: task.workspace?.id || '',
      planner: task.planner || '',
      status: task.outcome?.status || 'running',
      reason: task.outcome?.reason || '',
      steps: Array.isArray(task.steps) ? task.steps.length : 0,
      degraded: task.degraded || null,
    }));

  return { generatedAt: new Date().toISOString(), projects, tasks };
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  ctx.inject(['webServer'], scoped => {
    const server = scoped.webServer;
    const handler = (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' });
        res.end();
        return;
      }
      let body;
      try {
        body = JSON.stringify(snapshot());
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: String(error?.message || error).slice(0, 200) }));
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(body);
    };
    scoped.effect(
      () => server.register({ kind: 'prefix', path: '/api/pi-tasks', auth: 'required', handler }),
      'pi-tasks: api routes',
    );
  });
}
