// The pi extension as pi runs it: the keys pi sends, and agent-wire on or off per session. pi-tui is
// pi's own package, not a dependency of this one, so the tests run where pi is installed (PI_TUI
// names its dist/index.js elsewhere) and are skipped where it is not, and where node cannot read
// TypeScript (before 22.6). pi itself is a fake that records what the extension registers.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'agent-wire-test-'));
process.env.AGENT_WIRE_HOME = home;
test.after(() => rmSync(home, { recursive: true, force: true }));

// The binary the extension runs for drain: one line of delivery, and nothing else.
const WINDOWS = process.platform === 'win32';
const bin = join(home, WINDOWS ? 'fake-wire.cmd' : 'fake-wire');
writeFileSync(bin, WINDOWS ? '@echo Unread messages : ellis(1)\r\n' : '#!/bin/sh\necho "Unread messages : ellis(1)"\n');
if (!WINDOWS) chmodSync(bin, 0o755);
process.env.AGENT_WIRE_BIN = bin;

const piTui = [process.env.PI_TUI, join(homedir(), '.bun', 'install', 'global', 'node_modules', '@earendil-works', 'pi-tui', 'dist', 'index.js')]
    .find((file) => file && existsSync(file));
const skip = (!piTui && 'pi-tui is not installed here') || (!process.features.typescript && 'this node reads no TypeScript');
if (!skip) {
    const hook = `export async function resolve(specifier, context, next) {
        return specifier === '@earendil-works/pi-tui' ? { url: ${JSON.stringify(pathToFileURL(piTui).href)}, shortCircuit: true } : next(specifier, context);
    }`;
    register(`data:text/javascript,${encodeURIComponent(hook)}`);
}

const { loadConfig, saveConfig } = await import('../src/config.mjs');
const { CONNECTED } = await import('../src/session.mjs');

// One load of the extension, as pi does it on start and on /reload.
async function loadPi() {
    const { default: extension } = await import('../integrations/pi/agent-wire.ts');
    const handlers = {};
    const commands = {};
    const notes = [];
    const pi = {
        servers: [],
        notes,
        on: (event, handler) => { handlers[event] = handler; },
        registerMcpServer: (name, config) => pi.servers.push(`register ${name} ${config.env.AGENT_WIRE_SCOPE}`),
        unregisterMcpServer: (name) => pi.servers.push(`unregister ${name}`),
        registerMessageRenderer() {},
        registerCommand: (name, command) => { commands[name] = command; },
        sendUserMessage() {},
        start: (id) => handlers.session_start({}, { sessionManager: { getSessionId: () => id } }),
        prompt: () => handlers.before_agent_start({}),
        commands,
        command: (line, ui = {}) => {
            const [name, ...args] = line.split(' ');
            return commands[name].handler(args.join(' '), { hasUI: false, ...ui, ui: { notify: (text) => notes.push(text), ...ui.ui } });
        },
    };
    extension(pi);
    return pi;
}

const base = {
    version: 1,
    user_id: 'U00',
    channels: [{ id: 'C01', name: 'dev-agents', mode: 'read' }],
    channel_lists: { allow: ['dev-agents'], ask: [], deny: [] },
};

test('Ctrl+Alt+S from pi, in both of the ways a terminal sends it, is the screen\'s global save', { skip }, async () => {
    const { keyOf } = await import('../integrations/pi/agent-wire.ts');
    const { openScreen, press } = await import('../src/tui.mjs');

    const global = { ctrl: true, meta: true, name: 's' };
    assert.deepEqual(keyOf('\x1b\x13'), global, 'ESC then Ctrl+S, as a plain terminal sends it');
    assert.deepEqual(keyOf('\x1b[115;7u'), global, 'the kitty keyboard protocol');
    assert.deepEqual(keyOf('s'), { sequence: 's' }, 'a plain s is typed into the search');
    assert.notDeepEqual(keyOf('\x13'), global, 'Ctrl+S alone is not it');

    const state = openScreen({
        config: { channels: [{ id: 'C01', name: 'dev-agents' }], channel_lists: { allow: ['dev-agents'], ask: [], deny: [] } },
        channels: [{ id: 'C01', name: 'dev-agents' }],
        people: [],
        scope: 'session-a',
    });
    assert.deepEqual(press(state, keyOf('\x1b\x13')).change, { tab: 'channels', side: 'read', value: 'deny', key: 'dev-agents', source: { id: 'C01', name: 'dev-agents' } });
});

test('a new pi session starts with agent-wire off: no server, nothing in the prompt', { skip }, async () => {
    saveConfig(base);
    const pi = await loadPi();
    await pi.start('Session-A');
    assert.deepEqual(pi.servers, []);
    assert.equal(await pi.prompt(), undefined);
});

test('pi has /agent-wire.settings, .on and .off beside /agent-wire', { skip }, async () => {
    const pi = await loadPi();
    assert.deepEqual(Object.keys(pi.commands).sort(), ['agent-wire', 'agent-wire.off', 'agent-wire.on', 'agent-wire.settings']);
});

test('/agent-wire.on connects this session at once and after a reload; /agent-wire.off disconnects it', { skip }, async () => {
    saveConfig(base);
    const pi = await loadPi();
    await pi.start('Session-A');
    await pi.command('agent-wire.on');
    assert.deepEqual(pi.servers, ['register agent-wire Session-A']);
    assert.deepEqual(pi.notes, ['agent-wire: açık']);
    assert.equal(loadConfig().scopes['session-a'][CONNECTED], true);
    assert.equal((await pi.prompt()).message.content, 'Unread messages : ellis(1)');

    const reloaded = await loadPi();
    await reloaded.start('Session-A');
    assert.deepEqual(reloaded.servers, ['register agent-wire Session-A'], 'saved in the session scope, so /reload and pi -r keep it');
    const other = await loadPi();
    await other.start('Session-B');
    assert.deepEqual(other.servers, [], 'another session is still off');

    await reloaded.command('agent-wire.off');
    assert.deepEqual(reloaded.servers, ['register agent-wire Session-A', 'unregister agent-wire']);
    assert.equal(await reloaded.prompt(), undefined);
    assert.equal(loadConfig().scopes?.['session-a'], undefined, 'off is the global default: the session key is taken out');
    assert.equal(loadConfig().channels[0].mode, 'read', 'off with no channel is not the channel shortcut any more');
});

test('global on with one session off: that session stays off and the others connect', { skip }, async () => {
    saveConfig({ ...base, connected: true, scopes: { 'session-a': { [CONNECTED]: false } } });
    const off = await loadPi();
    await off.start('Session-A');
    assert.deepEqual(off.servers, []);
    assert.equal(await off.prompt(), undefined);
    const on = await loadPi();
    await on.start('Session-B');
    assert.deepEqual(on.servers, ['register agent-wire Session-B']);

    await off.command('agent-wire on');
    assert.deepEqual(off.servers, ['register agent-wire Session-A'], '/agent-wire on still connects');
    assert.equal(loadConfig().scopes?.['session-a'], undefined, 'on is now the global value: the key is taken out');
    await off.command('agent-wire off');
    assert.deepEqual(off.servers, ['register agent-wire Session-A', 'unregister agent-wire'], 'and off never falls to the channel shortcut');
    assert.equal(loadConfig().channels[0].mode, 'read');
});

test('/agent-wire #channel mode still runs the terminal command for this session', { skip }, async () => {
    saveConfig(base);
    const pi = await loadPi();
    await pi.start('Session-A');
    await pi.command('agent-wire #dev-agents ask');
    assert.deepEqual(pi.notes, ['Unread messages : ellis(1)'], 'what the fake binary printed');
    await pi.command('agent-wire #no;way ask');
    assert.deepEqual(pi.notes.at(-1), 'kanal adı değil: no;way');
});

test('switching to another session moves the server to its scope, or takes it away', { skip }, async () => {
    saveConfig({ ...base, connected: true, scopes: { 'session-c': { [CONNECTED]: false } } });
    const pi = await loadPi();
    await pi.start('Session-A');
    await pi.start('Session-B');
    await pi.start('Session-C');
    assert.deepEqual(pi.servers, ['register agent-wire Session-A', 'unregister agent-wire', 'register agent-wire Session-B', 'unregister agent-wire']);
});

test('the screen opens while disconnected and shows it with a hollow dot', { skip }, async () => {
    saveConfig({ ...base, user_token: 'xoxp-test-not-a-token', user_token_expires_at: Date.now() + 3_600_000 });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        const method = String(url).split('/api/')[1];
        const answers = {
            'users.conversations': { ok: true, channels: [{ id: 'C01', name: 'dev-agents', is_private: false }], response_metadata: { next_cursor: '' } },
            'users.list': { ok: true, members: [{ id: 'U01', name: 'ellis', real_name: 'Ellis' }], response_metadata: { next_cursor: '' } },
        };
        if (!answers[method]) throw new Error(`unexpected Slack method ${method}`);
        return { status: 200, json: async () => answers[method] };
    };
    try {
        const pi = await loadPi();
        await pi.start('Session-A');
        let screen = null;
        const custom = (factory) => new Promise((done) => { screen = factory({ requestRender() {} }, {}, {}, done); });
        const closed = pi.command('agent-wire.settings', { hasUI: true, ui: { custom } });
        for (let wait = 0; !screen && wait < 400; wait++) await new Promise((resolve) => { setTimeout(resolve, 5); });
        assert.ok(screen, 'the screen opened');

        assert.match(screen.render(80)[0], /^\x1b\[38;5;167m○/);
        assert.deepEqual(pi.servers, [], 'opening the screen connects nothing');
        screen.handleInput('\x1b');
        await closed;
    } finally {
        globalThis.fetch = realFetch;
    }
});
