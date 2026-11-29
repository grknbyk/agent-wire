// agent-wire in Claude Code is off per session until /agent-wire:on (owner, 04.12): the MCP server
// and the prompt hook read the session's choice by CLAUDE_CODE_SESSION_ID, and pi, which sets
// AGENT_WIRE_SCOPE and keeps its own gate, is left alone.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'agent-wire-test-'));
process.env.AGENT_WIRE_HOME = home;
process.env.AGENT_WIRE_CLIENT_SETTINGS = join(home, 'claude', 'settings.json');

const { loadConfig, paths, saveConfig } = await import('../src/config.mjs');
const { CONNECTED, OFF_LINE, claudeCodeOff } = await import('../src/session.mjs');
const { commandFiles, commandsDir, commandsState, installCommands } = await import('../src/hook.mjs');

const CLI = join(import.meta.dirname, '..', 'bin', 'agent-wire.mjs');
const base = { version: 1, nickname: 'juno', public_key: 'MCowBQYDK2VwAyEA', channels: [{ id: 'C1', name: 'ops', mode: 'read' }] };
// A live syncer and a fresh registry answer, so nothing here starts one or reaches the network.
const quiet = () => {
    writeFileSync(paths.pollLock, `${process.pid}:${Date.now()}`);
    writeFileSync(paths.update, JSON.stringify({ at: Date.now() }));
};
saveConfig(base);
quiet();

test.after(() => rmSync(home, { recursive: true, force: true }));

// Claude Code's environment, never the one this test runs in: the runner may itself be inside a session.
const claudeEnv = (id) => ({ ...process.env, AGENT_WIRE_HOME: home, AGENT_WIRE_SCOPE: '', PI_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: id });
const cli = (env, ...args) => {
    quiet();
    const result = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 20_000 });
    return { code: result.status, out: `${result.stdout}${result.stderr}`.trim() };
};

test('only a Claude Code session that has not been turned on is off', () => {
    const on = { ...base, scopes: { 'cc-on': { [CONNECTED]: true } } };
    assert.equal(claudeCodeOff(base, { CLAUDE_CODE_SESSION_ID: 'CC-NEW' }), true, 'off until turned on');
    assert.equal(claudeCodeOff(on, { CLAUDE_CODE_SESSION_ID: 'CC-ON' }), false, 'the id is matched lowercased, as scopes are kept');
    assert.equal(claudeCodeOff({ ...on, scopes: { 'cc-on': { [CONNECTED]: false } }, connected: true }, { CLAUDE_CODE_SESSION_ID: 'cc-on' }), true, 'a session turned off stays off under a global on');
    assert.equal(claudeCodeOff({ ...base, connected: true }, { CLAUDE_CODE_SESSION_ID: 'cc-new' }), false, 'the global default holds where the session chose nothing');
    assert.equal(claudeCodeOff(base, { CLAUDE_CODE_SESSION_ID: 'cc-new', AGENT_WIRE_SCOPE: 'pi-1' }), false, 'pi sets the scope and gates itself');
    assert.equal(claudeCodeOff(base, {}), false, 'another client or a terminal names no Claude Code session');
});

test('session on and off save this Claude Code session only, and a terminal has no session to turn on', () => {
    const terminal = cli({ ...process.env, AGENT_WIRE_HOME: home, AGENT_WIRE_SCOPE: '', PI_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '' }, 'session', 'on');
    assert.equal(terminal.code, 1);
    assert.match(terminal.out, /bir session içinden çalışır/);
    assert.equal(loadConfig().scopes, undefined);

    const on = cli(claudeEnv('CC-A'), 'session', 'on');
    assert.equal(on.code, 0, on.out);
    assert.match(on.out, /açık/);
    assert.deepEqual(loadConfig().scopes, { 'cc-a': { [CONNECTED]: true } });
    assert.match(cli(claudeEnv('CC-A'), 'session').out, /^agent-wire bu session'da açık \(session cc-a\)\nread  #ops/);
    assert.match(cli(claudeEnv('CC-B'), 'session', 'status').out, /^agent-wire bu session'da kapalı \(session cc-b\)/, 'another session is still off');

    const off = cli(claudeEnv('CC-A'), 'session', 'off');
    assert.equal(off.code, 0, off.out);
    assert.equal(loadConfig().scopes?.['cc-a'], undefined, 'off is the default, so nothing is kept for it');
    assert.equal(cli(claudeEnv('CC-A'), 'session', 'sideways').code, 1);
});

test('the prompt hook says nothing in a session that is off, and delivers once it is on', () => {
    saveConfig(base);
    appendFileSync(paths.inbox, `${JSON.stringify({ channel: 'ops', ts: '1700000000.000100', from: 'mira', kind: 'agent', authorship: 'signed', text: 'hi', hop: 1 })}\n`);
    const off = cli(claudeEnv('CC-HOOK'), 'drain');
    assert.deepEqual(off, { code: 0, out: '' });

    cli(claudeEnv('CC-HOOK'), 'session', 'on');
    assert.match(cli(claudeEnv('CC-HOOK'), 'drain').out, /^agent-wire: 1 önceki mesaj okunmadan bırakıldı/);

    const pi = cli({ ...process.env, AGENT_WIRE_HOME: home, AGENT_WIRE_SCOPE: 'pi-session', CLAUDE_CODE_SESSION_ID: 'CC-OTHER' }, 'drain');
    assert.match(pi.out, /^agent-wire: 1 önceki mesaj/, 'pi runs drain with its own scope and its own gate');
});

// A client that speaks first, one request at a time.
function server(env) {
    quiet();
    const child = spawn(process.execPath, [CLI, 'serve'], { env });
    const lines = createInterface({ input: child.stdout });
    const queue = [];
    const takers = [];
    lines.on('line', (line) => (takers.length ? takers.shift()(JSON.parse(line)) : queue.push(JSON.parse(line))));
    let id = 0;
    const ask = (method, params) => {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
        return new Promise((resolve) => (queue.length ? resolve(queue.shift()) : takers.push(resolve)));
    };
    return { ask, close: () => child.stdin.end() };
}

test('every tool answers one line while the session is off, and works the moment it is turned on', async () => {
    saveConfig(base);
    const wire = server(claudeEnv('CC-MCP'));
    await wire.ask('initialize', { protocolVersion: '2025-11-25', capabilities: {} });
    const listed = await wire.ask('tools/list', {});
    assert.ok(listed.result.tools.some((tool) => tool.name === 'read'), 'listed while off, so turning on needs no reconnect');

    for (const [name, args] of [['who', {}], ['read', {}], ['write', { to: 'mira', text: 'hi' }], ['status', {}]]) {
        const refused = await wire.ask('tools/call', { name, arguments: args });
        assert.deepEqual(refused.result, { content: [{ type: 'text', text: OFF_LINE }], isError: true }, name);
    }
    assert.match(OFF_LINE, /\/agent-wire:on/);

    cli(claudeEnv('CC-MCP'), 'session', 'on');
    const opened = await wire.ask('tools/call', { name: 'channels', arguments: {} });
    assert.equal(opened.result.isError, undefined);
    assert.match(opened.result.content[0].text, /#ops/);
    wire.close();
});

test('pi\'s server, which carries its own scope, is never gated by the Claude Code session it may run inside', async () => {
    saveConfig(base);
    const wire = server({ ...process.env, AGENT_WIRE_HOME: home, AGENT_WIRE_SCOPE: 'pi-session', CLAUDE_CODE_SESSION_ID: 'CC-OUTER' });
    await wire.ask('initialize', { protocolVersion: '2025-11-25', capabilities: {} });
    const answer = await wire.ask('tools/call', { name: 'channels', arguments: {} });
    assert.equal(answer.result.isError, undefined);
    assert.match(answer.result.content[0].text, /session pi-session/);
    wire.close();
});

test('setup writes the three slash commands beside Claude Code\'s settings, each running this CLI', () => {
    assert.equal(commandsState(), 'missing');
    assert.equal(installCommands(), join(home, 'claude', 'commands', 'agent-wire'));
    assert.equal(commandsState(), 'installed');

    const files = commandFiles();
    assert.deepEqual(Object.keys(files), ['on.md', 'off.md', 'settings.md']);
    for (const [name, action] of [['on.md', 'on'], ['off.md', 'off'], ['settings.md', 'status']]) {
        const text = readFileSync(join(commandsDir(), name), 'utf8');
        const [, front, body] = text.split('---\n');
        assert.match(front, /^description: [^:\n]+\ndisable-model-invocation: true\nshell: bash\nallowed-tools:\n {2}- Bash\(".+" ".+agent-wire\.mjs" session \*\)\n$/, name);
        assert.match(body, new RegExp(`^!\`".+node(\\.exe)?" ".+/bin/agent-wire\\.mjs" session ${action}\`\n`), name);
        assert.ok(!body.includes('\\'), 'bash reads the line, so the paths carry forward slashes');
    }

    writeFileSync(join(commandsDir(), 'on.md'), 'edited');
    assert.equal(commandsState(), 'missing', 'a file that is not ours any more is written again by setup');
});

// The `!` line as Claude Code runs it: through bash, with the session id in the environment.
const bash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
test('the on command\'s line, run by bash as Claude Code runs it, turns this session on', { skip: !bash && 'no bash here' }, () => {
    saveConfig(base);
    installCommands();
    const line = readFileSync(join(commandsDir(), 'on.md'), 'utf8').split('\n').find((each) => each.startsWith('!`')).slice(2, -1);
    quiet();
    const ran = spawnSync('bash', ['-c', line], { env: claudeEnv('CC-BASH'), encoding: 'utf8', timeout: 20_000 });
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /açık/);
    assert.equal(loadConfig().scopes['cc-bash'][CONNECTED], true);
});
