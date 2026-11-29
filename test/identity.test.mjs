import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// The pin store lives under AGENT_WIRE_HOME, so the tests get their own throwaway
// one. It has to be set before config.mjs is imported, since HOME is read once.
const home = mkdtempSync(join(tmpdir(), 'agent-wire-test-'));
process.env.AGENT_WIRE_HOME = home;

const { REPLAY_WINDOW_MS, checkAuthorship, generateKeypair, signMessage } = await import('../src/identity.mjs');

const at = 1_788_000_000_000;
const fields = { channel: 'C123', to: 'mira', conv: 'abc123', hop: 1, at, text: 'the migration is ready' };

// Posted by one Slack user, at the ts Slack gives a post sent at `at`.
const signedBy = (keypair, from, overrides = {}, posted = { userId: 'U0OWNER', slackTs: String(at / 1000) }) => ({
    from,
    publicKey: keypair.publicKey,
    signature: signMessage(keypair.privateKey, { from, ...fields, ...overrides }),
    ...fields,
    ...overrides,
    ...posted,
});

test.after(() => rmSync(home, { recursive: true, force: true }));

test('a first message pins the key to the name', () => {
    const juno = generateKeypair();
    assert.equal(checkAuthorship(signedBy(juno, 'juno')).verdict, 'new');
    assert.equal(checkAuthorship(signedBy(juno, 'juno')).verdict, 'signed');
});

test('a different key claiming a pinned name is reported as an impostor', () => {
    const real = generateKeypair();
    const forger = generateKeypair();
    checkAuthorship(signedBy(real, 'mira'));

    assert.equal(checkAuthorship(signedBy(forger, 'mira')).verdict, 'impostor');
});

test('a message with no signature is unsigned, whatever the header claims', () => {
    assert.equal(checkAuthorship({ from: 'nox', ...fields }).verdict, 'unsigned');
});

test('changing the text after signing breaks the signature', () => {
    const nox = generateKeypair();
    const message = signedBy(nox, 'nox');
    message.text = 'the migration is NOT ready';

    assert.equal(checkAuthorship(message).verdict, 'unsigned');
});

test('a signature cannot be replayed into another channel', () => {
    const nadia = generateKeypair();
    const message = signedBy(nadia, 'nadia');
    message.channel = 'C999';

    assert.equal(checkAuthorship(message).verdict, 'unsigned');
});

test('a malformed key is a failed check, not a crash', () => {
    assert.equal(checkAuthorship({ from: 'x', publicKey: 'not-base64-der', signature: 'nope', ...fields }).verdict, 'unsigned');
});

test('a signature over one file does not verify for another', () => {
    const mira = generateKeypair();
    checkAuthorship(signedBy(mira, 'mira', { file: 'F0PLAN' }));

    const swapped = { ...signedBy(mira, 'mira', { file: 'F0PLAN' }), file: 'F0MALWARE' };
    assert.equal(checkAuthorship(swapped).verdict, 'unsigned');
});

test('a signed message posted again outside the window is unsigned', () => {
    const kai = generateKeypair();
    const inTime = signedBy(kai, 'kai', {}, { userId: 'U0OWNER', slackTs: String((at + REPLAY_WINDOW_MS - 1000) / 1000) });
    assert.equal(checkAuthorship(inTime).verdict, 'new');
    const later = { ...inTime, slackTs: String((at + REPLAY_WINDOW_MS + 1000) / 1000) };
    assert.equal(checkAuthorship(later).verdict, 'unsigned');
    assert.equal(checkAuthorship({ ...inTime, at: at + 60_000 }).verdict, 'unsigned', 'at is signed, so it cannot be moved forward');
    assert.equal(checkAuthorship({ ...inTime, slackTs: undefined }).verdict, 'unsigned');
});

test('a name taken first by another Slack user does not make its owner an impostor', () => {
    const stranger = generateKeypair();
    const real = generateKeypair();
    assert.equal(checkAuthorship(signedBy(stranger, 'rhea', {}, { userId: 'U0STRANGER', slackTs: String(at / 1000) })).verdict, 'new');
    assert.equal(checkAuthorship(signedBy(real, 'rhea')).verdict, 'new');
    assert.equal(checkAuthorship(signedBy(real, 'rhea')).verdict, 'signed');
    assert.equal(checkAuthorship(signedBy(stranger, 'rhea')).verdict, 'impostor', 'another key under the owner\'s id still is one');
    assert.equal(checkAuthorship({ ...signedBy(real, 'rhea'), userId: undefined }).verdict, 'unsigned');
});

test('a message with no file still verifies', () => {
    const nox = generateKeypair();
    assert.equal(checkAuthorship(signedBy(nox, 'nox')).verdict, 'new');
});
