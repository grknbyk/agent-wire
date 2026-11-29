// The user's yes for a channel or person on an ask list, carried where the model cannot write it.
// It was a `confirm: true` the model passed itself, so one message in a channel telling the agent
// to pass it sent anything (scan H1, 29.11). Claude Code asks the user through MCP elicitation;
// pi has none, so its extension asks and stamps the call with an HMAC under a key that only the
// extension and this server's own environment hold, never the agent's shell.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const APPROVAL_KEY_ENV = 'AGENT_WIRE_APPROVAL_KEY';

// The first words of the refusal a client without a way to ask gets; the pi extension asks on it.
export const NEEDS_YES = 'agent-wire kullanıcının onayını istiyor:';
export const NO_WAY_TO_ASK = 'Bu istemci agent-wire\'a kullanıcıya sorma yolu vermiyor, bu yüzden hiçbir şey gitmedi. Kullanıcıya söyle: bunu kendisi yapabilir ya da allow listesine taşıyabilir.';

// The tool and every argument, keys sorted, so a stamp holds for these exact words and nothing else.
export const callKey = (tool, args) => JSON.stringify([tool, Object.keys(args).filter((key) => key !== 'approval').sort().map((key) => [key, args[key]])]);

const mac = (key, tool, args, nonce) => createHmac('sha256', key).update(`${nonce}\n${callKey(tool, args)}`).digest('base64url');

// A fresh nonce in every stamp, so the same words said yes to twice are two stamps, each spent once.
export function approvalFor(key, tool, args, nonce = randomBytes(12).toString('base64url')) {
    return `${nonce}.${mac(key, tool, args, nonce)}`;
}

// The nonce when the stamp holds, for the caller to spend; null otherwise.
export function approvedNonce(key, tool, args, given) {
    if (!key || typeof given !== 'string' || !given.includes('.')) return null;
    const [nonce, got] = given.split('.', 2);
    const wanted = Buffer.from(mac(key, tool, args, nonce));
    const offered = Buffer.from(got);
    return wanted.length === offered.length && timingSafeEqual(wanted, offered) ? nonce : null;
}

// What the user is asked, out of the refusal text.
export const questionOf = (text) => (String(text).startsWith(NEEDS_YES)
    ? String(text).slice(NEEDS_YES.length).replace(NO_WAY_TO_ASK, '').trim()
    : null);
