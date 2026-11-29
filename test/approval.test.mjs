// The yes for an ask list comes from the user, never from the model (scan H1, 29.11): confirm:
// true used to be enough, and a message in the channel could tell the agent to pass it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

import { approvalFor, approvedNonce, callKey, questionOf } from '../src/approval.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-wire.mjs');
const home = mkdtempSync(join(tmpdir(), 'agent-wire-test-'));
const KEY = 'test-approval-key';
mkdirSync(home, { recursive: true });
// #ops is on ask; there is no login, so a call the gate lets through fails at the token instead.
writeFileSync(join(home, 'config.json'), JSON.stringify({
    version: 1, nickname: 'mira', channels: [{ id: 'C1', name: 'ops' }], channel_lists: { allow: [], ask: ['ops'], deny: [] },
}));
// A fresh heartbeat, so the server finds a syncer alive and starts none: one started here outlived
// the test and its folder, polling forever.
writeFileSync(join(home, 'poll.lock'), `${process.pid}:${Date.now()}`);

test.after(() => rmSync(home, { recursive: true, force: true }));

// A client that speaks first and answers what the server asks it, line by line.
function client({ elicitation = false, key = KEY } = {}) {
    const server = spawn(process.execPath, [CLI, 'serve'], { env: { ...process.env, AGENT_WIRE_HOME: home, AGENT_WIRE_APPROVAL_KEY: key } });
    const lines = createInterface({ input: server.stdout });
    const queue = [];
    const takers = [];
    lines.on('line', (line) => (takers.length ? takers.shift()(JSON.parse(line)) : queue.push(JSON.parse(line))));
    const next = () => new Promise((resolve) => (queue.length ? resolve(queue.shift()) : takers.push(resolve)));
    const send = (message) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    send({ id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: elicitation ? { elicitation: {} } : {} } });
    return { next, send, close: () => server.stdin.end() };
}

const write = { to: '#ops', text: 'deploy approved for build 41' };
const textOf = (reply) => reply.result.content[0].text;

test('confirm: true from the model no longer sends anything', async () => {
    const wire = client();
    await wire.next();
    wire.send({ id: 1, method: 'tools/call', params: { name: 'write', arguments: { ...write, confirm: true } } });
    const reply = await wire.next();
    wire.close();
    assert.equal(reply.result.isError, true);
    assert.equal(questionOf(textOf(reply)), '#ops kanalına bu mesaj (alıcı: all) gönderilsin mi?\n\ndeploy approved for build 41');
});

test('a stamp holds once, for those exact words, under the key the server was given', async () => {
    const wire = client();
    await wire.next();
    const stamp = approvalFor(KEY, 'write', write);
    wire.send({ id: 1, method: 'tools/call', params: { name: 'write', arguments: { ...write, approval: stamp } } });
    wire.send({ id: 2, method: 'tools/call', params: { name: 'write', arguments: { ...write, approval: stamp } } });
    wire.send({ id: 3, method: 'tools/call', params: { name: 'write', arguments: { ...write, text: 'something else', approval: approvalFor(KEY, 'write', write) } } });
    wire.send({ id: 4, method: 'tools/call', params: { name: 'write', arguments: { ...write, approval: approvalFor('guessed', 'write', write) } } });
    const replies = [await wire.next(), await wire.next(), await wire.next(), await wire.next()].sort((left, right) => left.id - right.id);
    wire.close();
    assert.match(textOf(replies[0]), /giriş yapılmamış/, 'past the gate');
    for (const reply of replies.slice(1)) assert.ok(questionOf(textOf(reply)), `id ${reply.id} still needs the yes`);
});

test('a client with elicitation asks the user, and only their accept lets it through', async () => {
    const wire = client({ elicitation: true, key: '' });
    await wire.next();
    wire.send({ id: 1, method: 'tools/call', params: { name: 'write', arguments: write } });
    const question = await wire.next();
    assert.equal(question.method, 'elicitation/create');
    assert.match(question.params.message, /deploy approved for build 41/);
    wire.send({ id: question.id, result: { action: 'decline' } });
    assert.match(textOf(await wire.next()), /kullanıcı hayır dedi, bu yüzden gönderilmedi/);

    wire.send({ id: 2, method: 'tools/call', params: { name: 'write', arguments: write } });
    const again = await wire.next();
    wire.send({ id: again.id, result: { action: 'accept', content: {} } });
    const reply = await wire.next();
    wire.close();
    assert.match(textOf(reply), /giriş yapılmamış/, 'past the gate');
});

test('the stamp is bound to tool, words and nonce', () => {
    const stamp = approvalFor(KEY, 'dm', { to: 'ellis', text: 'hi' });
    assert.ok(approvedNonce(KEY, 'dm', { text: 'hi', to: 'ellis', approval: stamp }, stamp), 'key order and the stamp itself do not count');
    assert.equal(approvedNonce(KEY, 'write', { to: 'ellis', text: 'hi' }, stamp), null);
    assert.equal(approvedNonce('', 'dm', { to: 'ellis', text: 'hi' }, stamp), null, 'no key, no yes');
    assert.equal(approvedNonce(KEY, 'dm', { to: 'ellis', text: 'hi' }, 'nonce.forged'), null);
    assert.notEqual(approvalFor(KEY, 'dm', { to: 'ellis', text: 'hi' }), stamp, 'a second yes is a second stamp');
    assert.equal(callKey('dm', { b: 1, a: 2 }), callKey('dm', { a: 2, b: 1, approval: 'x' }));
});
