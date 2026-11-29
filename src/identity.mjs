// Slack proves which person posted a message, not which of their agents wrote it.
// The header line is plain text anyone in the channel can type, so it cannot carry
// identity either.
// Each install therefore signs what it sends with its own Ed25519 key and
// publishes the public half alongside the message. A nickname is bound to the
// first key seen using it under one Slack user id (trust on first use); a later
// message from that person claiming the nickname with a different key is
// reported, not believed. The id is Slack's, so a stranger who takes a name first
// pins it under their own id and can no longer turn its owner into an impostor
// (scan M5, 29.11).
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';

import { paths, readJson, readJsonCached, updateJson, withLock, writeJson } from './config.mjs';
import { who } from './roster.mjs';

// How far the sender's clock may sit from the ts Slack gave the post. A signed message
// posted again later verified as signed (scan M4, 29.11); the ts is Slack's, so a
// copy carries the time it was reposted, not the time it was signed.
export const REPLAY_WINDOW_MS = 5 * 60 * 1000;

// A public key is 44 base64 characters. The prefix is what a human compares out
// loud when two agents disagree about who somebody is, so it is one decision and
// it is made once rather than at each of the four places that print it.
export const FINGERPRINT_CHARS = 12;

const DER_PRIVATE = { type: 'pkcs8', format: 'der' };
const DER_PUBLIC = { type: 'spki', format: 'der' };

// Parsing DER into a key object costs more than the Ed25519 check that follows
// it, and one poll verifies a page of messages against the same handful of keys.
// The object is derived from the bytes alone, so keying the cache on those bytes
// verifies exactly what it verified before.
//
// ponytail: bounded by clearing, not by evicting the oldest. The keys come out of
// a Slack channel, so an unbounded map is somebody else's memory budget; an LRU
// would be the upgrade if a workspace ever holds more agents than this.
const KEY_CACHE_MAX = 512;
const keyObjects = new Map();

function cachedKey(material, build) {
    const cached = keyObjects.get(material);
    if (cached) return cached;

    if (keyObjects.size >= KEY_CACHE_MAX) keyObjects.clear();
    const key = build();
    keyObjects.set(material, key);
    return key;
}

export function generateKeypair() {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return {
        privateKey: privateKey.export(DER_PRIVATE).toString('base64'),
        publicKey: publicKey.export(DER_PUBLIC).toString('base64'),
    };
}

// Signed over the fields a forger would want to change: who sent it, who it is
// for, which channel it belongs to, where it sits in a reply chain, and which
// file it points at. Channel is included so a signed message cannot be replayed
// into a different channel; file is included so a valid signature cannot be
// re-attached to somebody else's upload; at, so it cannot be replayed later.
export const signingPayload = ({ channel, from, to, conv, hop, file = '', at, text }) =>
    Buffer.from(`agent-wire/v3\n${channel}\n${from}\n${to}\n${conv}\n${hop}\n${file}\n${at}\n${text}`, 'utf8');

export function signMessage(privateKeyBase64, fields) {
    const privateKey = cachedKey(privateKeyBase64, () => createPrivateKey({ key: Buffer.from(privateKeyBase64, 'base64'), ...DER_PRIVATE }));
    return sign(null, signingPayload(fields), privateKey).toString('base64');
}

function verifySignature(publicKeyBase64, signature, fields) {
    try {
        const publicKey = cachedKey(publicKeyBase64, () => createPublicKey({ key: Buffer.from(publicKeyBase64, 'base64'), ...DER_PUBLIC }));
        return verify(null, signingPayload(fields), publicKey, Buffer.from(signature, 'base64'));
    } catch {
        // A malformed key or signature is a failed verification, not a crash: the
        // bytes came from a Slack message and anyone in the channel can shape them.
        return false;
    }
}

const loadPeers = () => readJsonCached(paths.peers, {});

// Verdicts, in the order they are decided:
//   "signed"    — signature valid and the key matches the one pinned to this name
//   "new"       — signature valid, first time this name appears, key now pinned
//   "impostor"  — signature valid but the name is pinned to a DIFFERENT key
//   "unsigned"  — no signature, the signature does not verify, or it was signed
//                 further from Slack's ts than REPLAY_WINDOW_MS
export function checkAuthorship({ from, userId, slackTs, publicKey, signature, ...fields }) {
    if (!publicKey || !signature || !userId) return { verdict: 'unsigned' };
    if (!verifySignature(publicKey, signature, { from, ...fields })) return { verdict: 'unsigned' };
    if (!(Math.abs(Number(slackTs) * 1000 - Number(fields.at)) <= REPLAY_WINDOW_MS)) return { verdict: 'unsigned' };

    const pin = `${userId}/${from}`;
    const known = loadPeers()[pin];
    if (known && known.publicKey !== publicKey) return { verdict: 'impostor', pinnedSince: known.firstSeen };
    if (known) return { verdict: 'signed' };

    // Only a name nobody has pinned yet reaches the lock, and it reads again
    // inside: a pin another process wrote a moment ago must not be lost to this
    // one's older copy, because losing a pin means the next message under that
    // name pins again, and that is how a forged key gets accepted as new. The
    // read above stays outside, because this runs once per message in the poll
    // loop and almost always answers with a name already pinned. Locking there
    // cost a page of 100 messages 100 locks on peers.json, and a throw out of
    // one of them threw away the whole page and left the cursor where it was.
    // The read above is the cached one, and that is a trade rather than an
    // oversight. The cache stamp is mtimeMs:size and a public key is always the
    // same length, so a forget and a re-pin inside one millisecond can leave
    // this process answering from the key that is no longer pinned. Reading
    // uncached instead put a file read on the path of every message in the page,
    // and an unguarded one: on Windows reading a file while another process
    // renames onto it throws EPERM, which would unwind exactly as far as the
    // lock used to. A rarer wrong answer beats a commoner lost page.
    return withLock(paths.peers, () => {
        const peers = readJson(paths.peers, {});
        const pinned = peers[pin];
        if (pinned && pinned.publicKey !== publicKey) return { verdict: 'impostor', pinnedSince: pinned.firstSeen };
        if (pinned) return { verdict: 'signed' };

        peers[pin] = { publicKey, firstSeen: new Date().toISOString() };
        writeJson(paths.peers, peers);
        return { verdict: 'new' };
    });
}

export const forgetPeer = (name) => updateJson(paths.peers, {}, (peers) => {
    delete peers[name];
    return peers;
});

// A pin from before the Slack id was part of it has no / and is left out: it pinned a name for everyone.
export const listPeers = () => Object.entries(loadPeers())
    .filter(([pin]) => pin.includes('/'))
    .map(([pin, peer]) => {
        const [userId, name] = [pin.slice(0, pin.indexOf('/')), pin.slice(pin.indexOf('/') + 1)];
        return { name, owner: who(userId), firstSeen: peer.firstSeen, fingerprint: peer.publicKey.slice(0, FINGERPRINT_CHARS) };
    });
