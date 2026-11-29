import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStore } from '../../src/core/context.js';
import { registerProjectRoot } from '../../src/core/projects.js';
import { setRootEnabled } from '../../src/core/configuration.js';
import { registerSource } from '../../src/collectors/source-config.js';
import { configureClaudeHooks } from '../../src/cli/hooks.js';
import { normalizeClaude, queueClaude, drainQueue } from '../../src/collectors/claude.js';
import { synchronize } from '../../src/server/routes.js';

test('Claude: merge/removal preserva configuração e fila funciona sem banco/UI', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklog-claude-'));
  const dataDir = join(directory, 'data');
  const root = join(directory, 'repo'); await mkdir(root);
  execFileSync('git', ['init', '-q', root]);
  const profile = join(directory, 'perfil com espaço'); await mkdir(profile);
  const configPath = join(profile, 'settings.json');
  const original = { permissions: { allow: ['Read'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'existing-hook' }] }] } };
  await writeFile(configPath, JSON.stringify(original));
  let ctx = await openStore(dataDir);
  const source = { id: randomUUID(), deviceId: ctx.config.deviceId, installationId: ctx.config.installationId, tool: 'claude' as const, profile: 'test', configPath, version: '2.1.318', enabled: true };
  registerProjectRoot(ctx, { projectName: 'Claude Test', deviceId: ctx.config.deviceId, path: root });
  registerSource(ctx, source);
  try {
    await configureClaudeHooks(configPath, 'install', { ctx, sourceId: source.id });
    const installed = await readFile(configPath, 'utf8');
    await configureClaudeHooks(configPath, 'install', { ctx, sourceId: source.id });
    assert.equal(await readFile(configPath, 'utf8'), installed);
    assert.equal((await readdir(profile)).filter((name) => name.includes('.worklog-backup-')).length, 1);
    const base = { cwd: root, session_id: 'native-session', timestamp: '2026-11-05T09:00:00.000Z', prompt_id: 'prompt-one' };
    const raw = { ...base, event_id: 'one', hook_event_name: 'UserPromptSubmit', prompt: 'SENSITIVE_PROMPT_DO_NOT_STORE' };
    assert.equal(normalizeClaude(source, raw).some((event) => event.type === 'human.interaction'), false);
    assert.equal(JSON.stringify(normalizeClaude(source, raw)).includes('SENSITIVE_PROMPT_DO_NOT_STORE'), false);
    assert.equal(normalizeClaude(source, { ...base, hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_use_id: 'call', is_interrupt: true }).some((event) => event.type === 'session.interrupt'), true);
    await ctx.shutdown();
    assert.equal(queueClaude(dataDir, source.id, { ...base, event_id: 'start', hook_event_name: 'SessionStart', source: 'startup' }), 1);
    assert.equal(queueClaude(dataDir, source.id, raw), 2);
    assert.equal(queueClaude(dataDir, source.id, { ...base, cwd: directory, hook_event_name: 'UserPromptSubmit' }), 0);
    const queued = await readdir(join(dataDir, 'queue'));
    for (const name of queued) assert.equal((await readFile(join(dataDir, 'queue', name), 'utf8')).includes('SENSITIVE_PROMPT_DO_NOT_STORE'), false);
    ctx = await openStore(dataDir);
    const drained = drainQueue(ctx);
    assert.equal(drained.inserted, 3);
    assert.equal(drainQueue(ctx).inserted, 0);
    queueClaude(dataDir, source.id, raw);
    assert.equal(drainQueue(ctx).duplicates, 2);
    await configureClaudeHooks(configPath, 'remove', { ctx, sourceId: source.id });
    assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), original);
  } finally { await ctx.shutdown(); await rm(directory, { recursive: true, force: true }); }
});

test('Fila: conflito de identidade rejeita só o arquivo e a projeção incremental pega eventos novos', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklog-fila-'));
  const dataDir = join(directory, 'data');
  const root = join(directory, 'repo'); await mkdir(join(root, 'sub'), { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  let ctx = await openStore(dataDir);
  const source = { id: randomUUID(), deviceId: ctx.config.deviceId, installationId: ctx.config.installationId, tool: 'claude' as const, profile: 'test', configPath: join(directory, 'settings.json'), version: '2.1.318', enabled: true };
  registerProjectRoot(ctx, { projectName: 'Fila', deviceId: ctx.config.deviceId, path: root });
  registerSource(ctx, source);
  await ctx.shutdown();
  try {
    const base = { session_id: 'sessao', timestamp: '2026-11-23T13:00:00.000Z', hook_event_name: 'SessionStart', source: 'startup' };
    assert.equal(queueClaude(dataDir, source.id, { ...base, cwd: root, event_id: 'mesmo' }), 1);
    ctx = await openStore(dataDir);
    assert.equal(drainQueue(ctx).inserted, 1);
    const projected = () => ctx.db.get<{ n: number }>('SELECT count(*) n FROM events e LEFT JOIN event_projects p ON p.event_id = e.event_id WHERE p.event_id IS NULL')!.n;
    synchronize(ctx); assert.equal(projected(), 0);
    // Mesmo eventId com outro cwd (caso real: worktree do OpenCode). No mesmo arquivo, um evento válido depois do
    // conflito; e outro arquivo válido atrás na fila. Nenhum dos dois pode ficar preso.
    const queue = join(dataDir, 'queue');
    assert.equal(queueClaude(dataDir, source.id, { ...base, cwd: join(root, 'sub'), event_id: 'mesmo' }), 1);
    const [conflicting] = await readdir(queue);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(queueClaude(dataDir, source.id, { ...base, cwd: root, event_id: 'junto' }), 1);
    const companion = (await readdir(queue)).find((name) => name !== conflicting)!;
    const mixed = JSON.parse(await readFile(join(queue, conflicting!), 'utf8'));
    mixed.events.push(JSON.parse(await readFile(join(queue, companion), 'utf8')).events[0]);
    await writeFile(join(queue, conflicting!), JSON.stringify(mixed)); await rm(join(queue, companion));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(queueClaude(dataDir, source.id, { ...base, cwd: root, event_id: 'depois' }), 1);
    const drained = drainQueue(ctx);
    assert.equal(drained.inserted, 2); assert.equal(drained.rejected, 1); assert.equal(drained.pending, 0);
    assert.equal((await readdir(join(queue, 'rejected'))).filter((name) => name.endsWith('.json.rejected')).length, 1);
    assert.equal((await readdir(queue)).some((name) => name.endsWith('.rejected')), false);
    assert.equal(ctx.db.get<{ n: number }>('SELECT count(*) n FROM events')!.n, 3);
    assert.equal(projected(), 2);
    synchronize(ctx); assert.equal(projected(), 0);
    assert.equal(queueClaude(dataDir, source.id, { ...base, cwd: root, event_id: 'terceiro' }), 1);
    synchronize(ctx); assert.equal(projected(), 0);
  } finally { await ctx.shutdown(); await rm(directory, { recursive: true, force: true }); }
});

test('Fila: raiz pausada não trava a fila nem conta como pendente; rejeitados antigos vão para a subpasta', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worklog-pausa-'));
  const dataDir = join(directory, 'data');
  const ativo = join(directory, 'ativo'); const pausado = join(directory, 'pausado');
  for (const path of [ativo, pausado]) { await mkdir(path, { recursive: true }); execFileSync('git', ['init', '-q', path]); }
  let ctx = await openStore(dataDir);
  const source = { id: randomUUID(), deviceId: ctx.config.deviceId, installationId: ctx.config.installationId, tool: 'claude' as const, profile: 'test', configPath: join(directory, 'settings.json'), version: '2.1.318', enabled: true };
  registerProjectRoot(ctx, { projectName: 'Ativo', deviceId: ctx.config.deviceId, path: ativo });
  registerProjectRoot(ctx, { projectName: 'Pausado', deviceId: ctx.config.deviceId, path: pausado });
  registerSource(ctx, source);
  await ctx.shutdown();
  try {
    const base = { session_id: 'sessao', timestamp: '2026-11-23T13:00:00.000Z', hook_event_name: 'SessionStart', source: 'startup' };
    const queue = join(dataDir, 'queue');
    // Eventos da raiz enfileirados antes da pausa ficam na frente da fila.
    for (let i = 0; i < 5; i++) { assert.equal(queueClaude(dataDir, source.id, { ...base, cwd: pausado, event_id: `p${i}` }), 1); await new Promise((resolve) => setTimeout(resolve, 2)); }
    assert.equal(queueClaude(dataDir, source.id, { ...base, cwd: ativo, event_id: 'a0' }), 1);
    await writeFile(join(queue, '1-1-legado.json.rejected'), '{}');
    ctx = await openStore(dataDir);
    const rootId = ctx.db.get<{ id: string }>("SELECT id FROM project_roots WHERE path LIKE '%/pausado'")!.id;
    setRootEnabled(ctx, rootId, false);
    // Lote mínimo (4) menor que a quantidade de arquivos pausados na frente: o evento ativo ainda precisa entrar.
    const drained = drainQueue(ctx, 4);
    assert.equal(drained.inserted, 1); assert.equal(drained.pending, 0); assert.equal(drained.rejected, 1);
    assert.equal((await readdir(queue)).filter((name) => name.endsWith('.json')).length, 5);
    assert.deepEqual(await readdir(join(queue, 'rejected')), ['1-1-legado.json.rejected']);
    setRootEnabled(ctx, rootId, true);
    const resumed = drainQueue(ctx);
    assert.equal(resumed.inserted, 5); assert.equal(resumed.pending, 0);
  } finally { await ctx.shutdown(); await rm(directory, { recursive: true, force: true }); }
});
