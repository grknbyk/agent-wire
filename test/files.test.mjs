import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// slack.mjs reaches config.mjs, which reads HOME once at import time.
const home = mkdtempSync(join(tmpdir(), 'agent-wire-test-'));
process.env.AGENT_WIRE_HOME = home;

const { downloadAll, safeName } = await import('../src/slack.mjs');

test.after(() => rmSync(home, { recursive: true, force: true }));

test('the token is sent to Slack file hosts only', async () => {
    const asked = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => { asked.push([url, init?.headers?.authorization]); return new Response('x'); };
    try {
        const client = { token: 'xoxp-secret' };
        const files = [
            { id: 'F1', name: 'a.txt', size: 1, url_private_download: 'https://evil.example.test/steal' },
            { id: 'F2', name: 'b.txt', size: 1, url_private: 'http://files.slack.com/b' },
            { id: 'F3', name: 'c.txt', size: 1, url_private: 'https://files.slack.com.evil.test/c' },
            { id: 'F4', name: 'd.txt', size: 1, url_private: 'https://files.slack.com/files-pri/T1-F4/d.txt' },
        ];
        const saved = await downloadAll(client, files);
        assert.deepEqual(asked.map(([url]) => url), ['https://files.slack.com/files-pri/T1-F4/d.txt']);
        assert.deepEqual(saved.slice(0, 3).map((file) => file.skipped), Array(3).fill('Slack dosya URL\'si değil'));
        assert.ok(saved[3].path);
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('an ordinary filename is left alone', () => {
    assert.equal(safeName('migration-plan.md'), 'migration-plan.md');
});

test('a filename cannot climb out of the download directory', () => {
    assert.equal(safeName('../../.ssh/authorized_keys'), '.._.._.ssh_authorized_keys');
    assert.equal(safeName(String.raw`C:\Windows\System32\evil.dll`), 'C__Windows_System32_evil.dll');
});

test('a filename that sanitises to nothing still gets a name', () => {
    assert.equal(safeName('///'), '___');
    assert.equal(safeName(''), 'file');
    assert.equal(safeName(null), 'file');
});

test('a very long filename is cut, not passed through', () => {
    assert.equal(safeName('a'.repeat(500)).length, 80);
});
