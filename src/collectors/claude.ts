import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { assertRecord, exactKeys, utc, DomainError, type AppContext, type EventInput, type SourceRegistration, type ProjectRoot } from '../core/contracts.js';
import { normalizeEvent } from '../core/policy.js';
import { readPrivate } from '../core/private-files.js';
import { appendEvent, validateEvent } from '../core/events.js';
import { registerProjectRoot, resolveProject } from '../core/projects.js';
import { captureSource, captureTaskTitles, enqueueEvents } from './queue.js';
import { discoverProject, workspaces } from '../core/automation.js';
import { inside } from '../core/context.js';

/**
 * Claude Code se atualiza sozinho; fixar versões exatas silenciava a captura a cada atualização (2.1.322 foi
 * recusado). Aceita a geração 2.x a partir da primeira versão validada; o payload de cada hook continua
 * validado campo a campo, então mudanças incompatíveis descartam o evento em vez de corromper dados.
 */
export function isClaudeSupported(version: unknown): version is string {
  const match = typeof version === 'string' ? /^2\.(\d+)\.(\d+)$/.exec(version) : null;
  return !!match && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 318));
}

export const claudeHooks = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure', 'SubagentStart', 'SubagentStop', 'PreCompact'] as const;

type TaskStatus = 'pending' | 'in_progress' | 'completed';
const taskStatuses: TaskStatus[] = ['pending', 'in_progress', 'completed'];
/** Só o título curto, sem descrição: espaços colapsados, controles removidos e limite de 160 caracteres. */
function taskTitle(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const title = value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return title ? (title.length > 160 ? `${title.slice(0, 159).trimEnd()}…` : title) : undefined;
}
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const nativeTaskId = (value: unknown) => (typeof value === 'string' || typeof value === 'number') && /^[A-Za-z0-9_.:-]{1,160}$/.test(String(value)) ? String(value) : undefined;

/** Tasks do Claude Code (TodoWrite, TaskCreate, TaskUpdate) viram `task.update` apenas com opt-in. */
function claudeTask(raw: Record<string, unknown>): { status: TaskStatus; title?: string; taskId?: string } | null {
  const input = record(raw.tool_input) ?? {};
  if (raw.hook_event_name === 'PreToolUse' && raw.tool_name === 'TodoWrite' && Array.isArray(input.todos)) {
    const todos = input.todos.map(record).filter((todo): todo is Record<string, unknown> => Boolean(todo));
    const current = todos.find((todo) => todo.status === 'in_progress');
    if (current) { const title = taskTitle(current.activeForm) ?? taskTitle(current.content); return title ? { status: 'in_progress', title } : null; }
    const last = todos.length && todos.every((todo) => todo.status === 'completed') ? todos.at(-1)! : null;
    const title = last ? taskTitle(last.content) : undefined;
    return title ? { status: 'completed', title } : null;
  }
  if (raw.hook_event_name === 'PostToolUse' && raw.tool_name === 'TaskCreate') {
    const response = record(raw.tool_response) ?? {};
    const taskId = nativeTaskId(record(response.task)?.id ?? response.taskId ?? response.id);
    const title = taskTitle(input.subject);
    return title ? { status: 'pending', title, ...(taskId ? { taskId } : {}) } : null;
  }
  if (raw.hook_event_name === 'PreToolUse' && raw.tool_name === 'TaskUpdate' && taskStatuses.includes(input.status as TaskStatus)) {
    const taskId = nativeTaskId(input.taskId); const title = taskTitle(input.activeForm) ?? taskTitle(input.subject);
    return taskId || title ? { status: input.status as TaskStatus, ...(title ? { title } : {}), ...(taskId ? { taskId } : {}) } : null;
  }
  return null;
}

export function normalizeClaude(source: SourceRegistration, raw: unknown, observed = { originId: randomUUID() as string, occurredAt: new Date().toISOString() }, options: { taskTitles?: boolean } = {}): EventInput[] {
  try {
    assertRecord(raw);
    if (source.tool !== 'claude' || !isClaudeSupported(source.version) || Buffer.byteLength(JSON.stringify(raw)) > 1024 * 1024 || typeof raw.hook_event_name !== 'string' || typeof raw.session_id !== 'string') return [];
    const occurredAt = raw.timestamp ?? observed.occurredAt; utc(occurredAt);
    const originId = typeof raw.event_id === 'string' ? `${raw.session_id}:${String(raw.agent_id ?? '')}:${raw.event_id}` : observed.originId;
    const common = { originId, occurredAt, nativeSessionId: raw.session_id, ...(raw.agent_id ? { nativeAgentId: raw.agent_id, parentSessionId: raw.session_id } : {}), ...(raw.cwd ? { cwd: raw.cwd } : {}) };
    const output: EventInput[] = [];
    const add = (type: string, payload: object) => output.push(...normalizeEvent(source, { ...common, type, payload }));
    const turnId = typeof raw.prompt_id === 'string' ? { turnId: raw.prompt_id } : {};
    switch (raw.hook_event_name) {
      case 'SessionStart': add('session.start', { reason: ['startup', 'resume', 'compact'].includes(String(raw.source)) ? raw.source : 'unknown' }); break;
      case 'SessionEnd': add('session.end', { reason: ['clear', 'logout', 'prompt_input_exit'].includes(String(raw.reason)) ? raw.reason : 'other' }); break;
      case 'UserPromptSubmit':
        // Este hook também recebe prompts automáticos. Não comprova interação humana.
        add('turn.submit', turnId); add('turn.start', turnId); break;
      case 'PreToolUse': add('tool.start', { toolName: raw.tool_name, toolUseId: raw.tool_use_id }); break;
      case 'PostToolUse': add('tool.end', { toolName: raw.tool_name, toolUseId: raw.tool_use_id, outcome: 'completed' }); break;
      case 'PostToolUseFailure':
        add('tool.end', { toolName: raw.tool_name, toolUseId: raw.tool_use_id, outcome: raw.is_interrupt === true ? 'interrupted' : 'failed' });
        if (raw.is_interrupt === true) add('session.interrupt', { reason: 'user' }); break;
      case 'Stop': add('turn.end', { ...turnId, outcome: 'completed' }); break;
      case 'StopFailure': add('turn.end', { ...turnId, outcome: 'failed' }); add('session.interrupt', { reason: 'error' }); break;
      case 'SubagentStart': add('session.start', { reason: 'subagent' }); add('turn.start', turnId); break;
      case 'SubagentStop': add('turn.end', { ...turnId, outcome: 'completed' }); add('session.end', { reason: 'subagent' }); break;
      case 'PreCompact': add('session.start', { reason: 'compact' }); break;
    }
    if (options.taskTitles) { const task = claudeTask(raw); if (task) add('task.update', task); }
    return output;
  } catch { return []; }
}

export function queueClaude(dataDir: string, sourceId: string, raw: unknown): number {
  try {
    assertRecord(raw);
    if (typeof raw.cwd !== 'string') return 0;
    const source = captureSource(dataDir, sourceId);
    if (!source) return 0;
    const cwd = realpathSync(raw.cwd);
    const events = normalizeClaude(source, { ...raw, cwd }, undefined, { taskTitles: captureTaskTitles(dataDir) });
    return enqueueEvents(dataDir, events);
  } catch { return 0; }
}

/**
 * Rejeitados ficam em `queue/rejected/` (evidência): na pasta da fila, milhares deles eram relidos a cada ciclo do
 * agente. A contagem só muda quando a pasta muda, então é refeita apenas quando o mtime dela mudar.
 */
const rejectedCounts = new Map<string, { mtimeMs: number; count: number }>();
function reject(directory: string, name: string) {
  const target = join(directory, 'rejected'); mkdirSync(target, { recursive: true, mode: 0o700 });
  try { renameSync(join(directory, name), join(target, name.endsWith('.rejected') ? name : `${name}.rejected`)); return 1; }
  catch (missing) { if ((missing as NodeJS.ErrnoException).code !== 'ENOENT') throw missing; return 0; }
}
function countRejected(directory: string) {
  const target = join(directory, 'rejected');
  let mtimeMs: number;
  try { mtimeMs = statSync(target).mtimeMs; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
  const cached = rejectedCounts.get(target);
  if (cached?.mtimeMs === mtimeMs) return cached.count;
  const count = readdirSync(target).filter((name) => name.endsWith('.json.rejected')).length;
  rejectedCounts.set(target, { mtimeMs, count }); return count;
}

export function drainQueue(ctx: AppContext, limit = 500): { inserted: number; duplicates: number; rejected: number; pending: number } {
  if (!Number.isInteger(limit) || limit < 4 || limit > 500) throw new Error('Limite da fila inválido.');
  const directory = join(ctx.config.dataDir, 'queue');
  let files: string[];
  try {
    const entries = readdirSync(directory);
    // Rejeitados de versões anteriores, gravados na própria pasta da fila: migração única para a subpasta.
    for (const name of entries) if (name.endsWith('.json.rejected')) reject(directory, name);
    files = entries.filter((name) => /^\d+-\d+-[a-f0-9-]+\.json$/.test(name)).sort();
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { inserted: 0, duplicates: 0, rejected: 0, pending: 0 }; throw error; }
  let inserted = 0; let duplicates = 0;
  let processedFiles = 0; let processedEvents = 0; let held = 0; let visited = 0;
  const discovered = new Set<string>();
  for (const name of files) {
    // Arquivos de raiz pausada ficam na fila até a raiz voltar, mas não ocupam o lote nem contam como pendentes:
    // antes, 500 deles na frente travavam a fila e mantinham o agente no ciclo rápido de 1 s.
    if (visited - held >= limit) break;
    visited++;
    const path = join(directory, name);
    let events: EventInput[];
    try {
      const value: unknown = JSON.parse(readPrivate(path, 128 * 1024)); assertRecord(value);
      if (value.schemaVersion !== 1 || !Array.isArray(value.events) || value.events.length < 1 || value.events.length > 4) throw new Error('Invalid queue');
      events = value.events as EventInput[];
      events.forEach((event) => validateEvent(event));
      if (events.some((event) => { const match = event.cwd ? resolveProject(ctx, event.deviceId, event.cwd) : null; return match?.state === 'unassigned' && match.reason === 'paused'; })) { held++; continue; }
      if (value.roots !== undefined) {
        if (!Array.isArray(value.roots) || value.roots.length > 4) throw new Error('Invalid captured roots');
        for (const hint of value.roots) {
          assertRecord(hint); exactKeys(hint, ['projectName', 'path', 'deviceId', 'workspace'], ['remote']);
          if (typeof hint.workspace !== 'string' || typeof hint.path !== 'string' || hint.deviceId !== ctx.config.deviceId || !workspaces(ctx).includes(hint.workspace) || !inside(hint.workspace, hint.path) || !events.some((event) => event.cwd && inside(hint.path as string, event.cwd))) throw new Error('Unauthorized captured root');
          const { workspace: _, ...root } = hint;
          registerProjectRoot(ctx, root as unknown as ProjectRoot, { captured: true });
        }
      }
      for (const event of events) {
        validateEvent(event);
        if (event.cwd && !discovered.has(event.cwd)) { discoverProject(ctx, event.cwd); discovered.add(event.cwd); }
        if (!event.cwd || resolveProject(ctx, event.deviceId, event.cwd).state !== 'matched') throw new Error('Unauthorized queue');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reject(directory, name);
      processedFiles++; continue;
    }
    if (processedEvents + events.length > limit) break;
    // Conflito de identidade (mesmo eventId já gravado com outro conteúdo, ex.: mesmo turno visto do repositório e de um
    // worktree) é do evento, não da fila: antes abortava a drenagem inteira e o mesmo arquivo voltava à frente a cada
    // ciclo, travando a fila. O registro existente prevalece, os demais eventos do arquivo seguem e o arquivo fica como
    // evidência (.rejected). Erros de banco continuam subindo.
    // Outro erro de domínio (fonte/instalação inválida) invalida o restante do arquivo, sem travar a fila.
    let conflicts = 0; let invalid = false;
    for (const event of events) {
      try { const result = appendEvent(ctx, event); inserted += result.inserted; duplicates += result.duplicates; }
      catch (error) {
        if (!(error instanceof DomainError)) throw error;
        if (error.code === 'EVENT_IDENTITY_CONFLICT') { conflicts++; continue; }
        invalid = true; break;
      }
    }
    if (conflicts || invalid) {
      reject(directory, name);
      processedFiles++; processedEvents += events.length; continue;
    }
    try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    processedFiles++; processedEvents += events.length;
  }
  const remaining = files.length - visited;
  return { inserted, duplicates, rejected: countRejected(directory), pending: remaining + (visited - held - processedFiles) };
}
