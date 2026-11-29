// Modes were a setting with nothing behind them. `read` and `ask` are delivered by
// a client hook that runs `agent-wire drain` before every prompt, and nothing in
// the package installed one, audited one, or admitted it was missing — so a channel
// could sit on `read` with five unread and never say a word.
//
// The MCP server cannot do this job. A tool runs when the agent calls it, and the
// point of `read` is that nobody has to ask.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EVENT = 'UserPromptSubmit';

// `agent-wire drain` reached the CLI through the npm shim, and the shim is not
// free: 318 ms per turn measured against 131 ms for the same work called
// directly, so 187 ms of wrapper was being paid on every single prompt. Naming
// node and the script skips it. The price is an absolute path that a change of
// npm prefix can invalidate, which is what `broken` below exists to catch — a
// hook that fails is a channel that goes quiet without saying why.
const cliPath = () => join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-wire.mjs');

export const hookCommand = () => `"${process.execPath}" "${cliPath()}" drain`;

// Claude Code's slash commands for this session's connection (owner, 04.12): a file in a subfolder
// of commands/ is named folder:file, so these are /agent-wire:on, :off and :settings. Each runs the
// CLI in its `!` line, which Claude Code runs through bash before the model sees the file, with
// CLAUDE_CODE_SESSION_ID set. allowed-tools lets that line run unasked: a command that would need a
// prompt aborts instead. Forward slashes, since bash reads the line.
export const commandsDir = () => join(dirname(settingsPath()), 'commands', 'agent-wire');

export function commandFiles() {
    const cli = `"${process.execPath.replace(/\\/g, '/')}" "${cliPath().replace(/\\/g, '/')}"`;
    const file = (description, action, after) => [
        '---',
        `description: ${description}`,
        'disable-model-invocation: true',
        'shell: bash',
        'allowed-tools:',
        `  - Bash(${cli} session *)`,
        '---',
        `!\`${cli} session ${action}\``,
        '',
        after,
        '',
    ].join('\n');
    return {
        'on.md': file('agent-wire bu session için açılır', 'on', 'Yukarıdaki satırı kullanıcıya aynen ilet; başka bir şey yapma.'),
        'off.md': file('agent-wire bu session için kapanır', 'off', 'Yukarıdaki satırı kullanıcıya aynen ilet; başka bir şey yapma.'),
        'settings.md': file('agent-wire bu session ayarları', 'status', `Yukarıdakini kullanıcıya bir kod bloğu içinde aynen göster. Kullanıcı bir kanalın modunu değiştirmek isterse \`${cli} read|ask|off <kanal>\` komutunu bu session'da çalıştır.`),
    };
}

// 'installed' when every file is there as this install writes it; 'missing' otherwise.
export const commandsState = () => (Object.entries(commandFiles())
    .every(([name, text]) => existsSync(join(commandsDir(), name)) && readFileSync(join(commandsDir(), name), 'utf8') === text)
    ? 'installed' : 'missing');

export function installCommands() {
    mkdirSync(commandsDir(), { recursive: true });
    for (const [name, text] of Object.entries(commandFiles())) writeFileSync(join(commandsDir(), name), text);
    return commandsDir();
}

// Quoted or bare, the script is the one token ending in agent-wire.mjs. The
// legacy shim command names no script, and that form still works.
const scriptIn = (command) => command.match(/[^"'\s]*agent-wire\.mjs/)?.[0] ?? null;

const isOurs = (hook) => {
    const command = String(hook.command ?? '');
    return command.includes('agent-wire') && command.includes('drain');
};

const drainCommands = (settings) => (settings.hooks?.[EVENT] ?? [])
    .flatMap((entry) => entry.hooks ?? [])
    .filter(isOurs)
    .map((hook) => String(hook.command ?? ''));

// Overridable so a test never reaches for the real one. Nothing else sets it.
export const settingsPath = () =>
    process.env.AGENT_WIRE_CLIENT_SETTINGS || join(homedir(), '.claude', 'settings.json');

const readSettings = (path) => {
    if (!existsSync(path)) return null;
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
        return undefined; // present but unparseable, which is not ours to repair
    }
};

// 'installed' | 'broken' | 'missing' | 'unreadable' | 'no-client'
export function hookState(path = settingsPath()) {
    const settings = readSettings(path);
    if (settings === null) return 'no-client';
    if (settings === undefined) return 'unreadable';

    const commands = drainCommands(settings);
    if (commands.length === 0) return 'missing';

    // One surviving command still delivers, so the state is broken only when
    // every one of them points at a file that is not there any more.
    const working = commands.filter((command) => {
        const script = scriptIn(command);
        return !script || existsSync(script);
    });
    return working.length > 0 ? 'installed' : 'broken';
}

export const hookSnippet = () => JSON.stringify(
    { hooks: { [EVENT]: [{ hooks: [{ type: 'command', command: hookCommand() }] }] } },
    null,
    2,
);

// Writes through a temp file and keeps a .bak, because this is the user's own
// client config and every other key in it belongs to somebody else. The .bak is the file as it
// was before agent-wire first touched it: a later install would copy a file that already holds
// our hook over it, so an existing one is left alone.
export function installHook(path = settingsPath()) {
    const settings = readSettings(path);
    if (settings === undefined) return { ok: false, reason: `${path} geçerli bir JSON değil — hook'u elle ekle` };

    const merged = settings ?? {};
    const hooks = merged.hooks ?? {};

    // Ours come out before ours goes in. Appending blindly is how a machine ends
    // up running drain twice per prompt: once through the old shim command and
    // once through the new one, the second delivering nothing because the first
    // already marked everything read.
    const theirs = (hooks[EVENT] ?? [])
        .map((entry) => ({ ...entry, hooks: (entry.hooks ?? []).filter((hook) => !isOurs(hook)) }))
        .filter((entry) => entry.hooks.length > 0);
    hooks[EVENT] = [...theirs, { hooks: [{ type: 'command', command: hookCommand() }] }];
    merged.hooks = hooks;

    mkdirSync(dirname(path), { recursive: true });
    const backup = `${path}.agent-wire.bak`;
    const isFirstBackup = existsSync(path) && !existsSync(backup);
    if (isFirstBackup) writeFileSync(backup, readFileSync(path));

    const tempFile = `${path}.${process.pid}.tmp`;
    writeFileSync(tempFile, `${JSON.stringify(merged, null, 2)}\n`);
    renameSync(tempFile, path);
    return { ok: true, path, backedUp: isFirstBackup };
}
