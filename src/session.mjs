// The Read and Write cells in two layers (owner, 04.12): the global one, which the terminal's
// `agent-wire` screen and the channel and dm commands set for every session, and one session's
// own, which pi's screen sets. A session's value wins in both directions; where it chose nothing,
// the folder's (a mode set in a plain terminal) and then the global one hold.
//
// A session's values live in config.scopes[<scope>], beside the channel modes that were already
// there, one key per cell:
//   "dev-agents"         reading a channel: off, ask or read (the shape from before)
//   "@mira"              reading a person:  off, ask or read
//   "write #dev-agents"  posting in a channel: allow, ask or deny
//   "write @mira"        messaging a person:  allow, ask or deny
//   "wire connected"     agent-wire on in this pi session: true or false
// Slack allows no "@" or space in a channel name, so no key can be read as another.
import { channelDefault, projectScope, scopeId } from './config.mjs';
import { channelLists, dmLists, dmReadVerdict, verdict } from './policy.mjs';

// The screen's three words, narrowest first. Reading is a mode underneath.
const WIDTH = ['deny', 'ask', 'allow'];
export const READ_OF = { read: 'allow', ask: 'ask', off: 'deny' };
export const MODE_OF = { allow: 'read', ask: 'ask', deny: 'off' };

export const isWider = (value, than) => WIDTH.indexOf(value) > WIDTH.indexOf(than);

// Whether agent-wire is on in a pi session (owner, 04.12): the session's own choice, else the global
// default, which is off. Its key has a space, as no channel name has.
export const CONNECTED = 'wire connected';
export const globalConnected = (config) => config?.connected === true;
export function isConnected(config, scope) {
    const chosen = config?.scopes?.[scope]?.[CONNECTED];
    return typeof chosen === 'boolean' ? chosen : globalConnected(config);
}

// Claude Code has no extension to keep the server out of a session, so the server and the prompt
// hook ask this themselves (owner, 04.12), by the session id Claude Code gives them. pi's extension
// sets AGENT_WIRE_SCOPE and keeps its own gate, and another client names no session: neither is gated.
// shortcut: Claude Code keeps a server's spawn-time id after /clear, so the server reads the old
// session's choice until it restarts; follow the hook's id if that bites.
export const claudeCodeOff = (config, env = process.env) => !env.AGENT_WIRE_SCOPE
    && Boolean(env.CLAUDE_CODE_SESSION_ID)
    && !isConnected(config, env.CLAUDE_CODE_SESSION_ID.toLowerCase());

export const OFF_LINE = 'agent-wire bu session\'da kapalı. Kullanıcıya, açmak için /agent-wire:on yazmasını söyle.';

// A cell is { tab: 'channels' | 'dm', side: 'read' | 'write', key: lowercase name or handle }.
export function scopeKey({ tab, side, key }) {
    if (tab === 'connection') return CONNECTED;
    const name = tab === 'dm' ? `@${key}` : key;
    if (side === 'read') return name;
    return tab === 'dm' ? `write ${name}` : `write #${name}`;
}

// A person's Read cell is a mode in a session and a permission globally (dm_read), so it is the one
// cell whose session default is not the global value.
const isPersonRead = (cell) => cell.tab === 'dm' && cell.side === 'read';

export function globalValue(config, cell) {
    if (cell.tab === 'dm') return cell.side === 'read' ? dmReadVerdict(config, cell.key) : verdict(dmLists(config), cell.key);
    if (cell.side === 'write') return verdict(channelLists(config), cell.key);
    const channel = (config.channels ?? []).find((each) => each.name.toLowerCase() === cell.key);
    return channel ? READ_OF[channelDefault(channel)] : 'deny';
}

// What one scope chose for the cell, in the screen's words, or null.
export function chosenIn(config, scope, cell) {
    const stored = config.scopes?.[scope]?.[scopeKey(cell)];
    const value = cell.side === 'read' ? READ_OF[stored] : stored;
    return WIDTH.includes(value) ? value : null;
}

// What the session has when it chose nothing itself.
export function baseValue(config, cell) {
    return chosenIn(config, projectScope(), cell) ?? (isPersonRead(cell) ? 'deny' : globalValue(config, cell));
}

// What the screen shows: the global value on the terminal's screen, where there is no session.
export const shownValue = (config, cell, scope) => (scope
    ? chosenIn(config, scope, cell) ?? baseValue(config, cell)
    : globalValue(config, cell));

// Whether the cell holds this session's own value, which the screen marks.
export const isOverride = (config, cell, scope) => Boolean(scope) && scope !== projectScope() && chosenIn(config, scope, cell) !== null;

// What an agent of this session may do: post, message, or read a person's conversation on demand.
export const permission = (config, cell, scope = scopeId()) => chosenIn(config, scope, cell)
    ?? chosenIn(config, projectScope(), cell)
    ?? globalValue(config, cell);

// Opening a cell wider than the global value, and wider than it is now, takes the user's yes.
// Narrowing never does.
export const needsYes = (config, cell, value, scope) => isWider(value, globalValue(config, cell)) && isWider(value, shownValue(config, cell, scope));
