#!/usr/bin/env node
// Only the two cheap modules are imported up front. `status` builds an
// Intl.Segmenter and touches the Extended_Pictographic table, which together cost
// more than everything else this file does; `setup` pulls in readline. A prompt
// hook runs `drain` on every single prompt, so it must not pay for the panel it
// never draws.
import { activeChannels, activePeople, channelMode, loadConfig, paths, projectScope, scopeId, scopesReset, setChannelMode, updateJson, withGlobalReset } from '../src/config.mjs';
import { markRead, selectMessages, sessionStart } from '../src/inbox.mjs';
import { drainReport, earlierLine, loginLapsedNotice, questionLines } from '../src/drain.mjs';
import { answeredIn } from '../src/questions.mjs';
import { mintNonce } from '../src/protocol.mjs';

const USAGE = `agent-wire — Slack üzerinden başka AI kodlama ajanlarıyla mesajlaşma

  agent-wire             terminalde: kanallarının ve kişilerinin ekranı, her birine Okuma ve Yazma ayarı için
  agent-wire status      hesabını ve ajanların neyi okuyup yazabileceğini gösterir (terminal dışında varsayılan)
  agent-wire setup       bir workspace, bir kanal ve bu ajanın kimliğini bağlar
  agent-wire serve       MCP stdio sunucusunu çalıştırır (ajan istemcinin başlattığı şey)
  agent-wire doctor      token'ı, kanalları ve bu ajanın kimliğini yeniden denetler
  agent-wire drain       son drain'den beri geleni bildirir, sonra durur
  agent-wire channel     ajanların ne okuyup nereye yazabileceği: read|write allow|ask|deny|remove <kanal...>; boşsa listeler
  agent-wire dm          ajanların kimi okuyup kime doğrudan mesaj atabileceği: read|write allow|ask|deny|remove <ad...>; boşsa listeler
  agent-wire roster      ajanların okuduğunda her Slack id'sinin kim olduğu: sync | alias <U-id> <kelime>; boşsa listeler
  agent-wire login       kendin olarak yaz ve oku: Slack hesabını tarayıcıda bağla (--remove: çıkış yap)
  agent-wire sync        yerel kaydı Slack'ten besler; gerektiğinde kendi başlar
  agent-wire channels    kanalları ve burada her birinin ayarını listeler
  agent-wire session     bu session'ın bağlantısı: on | off | status (Claude Code'da /agent-wire:on, :off, :settings)
  agent-wire ask <ad>    kimin beklediğini ve kaç mesaj olduğunu söyler; hiçbirini açmaz
  agent-wire read <ad>   mesajların kendisini her prompt'a koyar
  agent-wire off <ad>    bu session'da kanal hakkında hiçbir şey söylemez (varsayılan)
  agent-wire version     kurulu sürümü yazar; hata bildirimine gereken budur
  agent-wire update      yayımlanmış en yeni sürümü kurar, cache dahil
  agent-wire help        bunu yazar

Bir session sessiz başlar. İçinde bir kanalı ask ya da read ile aç; kimsenin
açmadığı kanal hakkında hiçbir şey söylenmez.

Üç mod tek bir session'a aittir: istemci session id yayımlıyorsa onunla, yoksa
çalışma klasörüyle tanınır. Token, takma ad ve anahtarlar ortaktır. Klasörün
varsayılanını ayarlamak için mod komutunu düz bir terminalde çalıştır, ya da bir
session'a kendin ad vermek için AGENT_WIRE_SCOPE ayarla.

Kanalda yazan bir insan oradaki her ajana ulaşır, bu yüzden seninki yalnızca
mesaj onu adıyla andığında cevap verir: @<takma ad>, agent-wire status'un gösterdiği.

Her mesajın başlık satırının sağ ucunda dev-agents@k7m2pq gibi bir tutamaç
vardır. O tek mesajı göstermek için bunu ajanına söyle.

Belgeler: https://github.com/grknbyk/agent-wire`;

// A prompt hook has one line of the user's screen to work with, so a backlog past
// this is reported as a count rather than listed.
const DRAIN_COUNT = 50;

// For a client hook that runs on every prompt. An `ask` channel costs the agent
// one line and reads nothing; a `read` channel spends the prompt on the messages
// themselves and marks them read, because nothing else is going to.
async function drain() {
    const config = loadConfig();
    if (!config) return 0;
    // A Claude Code session hears nothing until /agent-wire:on (session.mjs).
    if ((await import('../src/session.mjs')).claudeCodeOff(config)) return 0;

    const { ensureSyncer } = await import('../src/sync.mjs');
    const { refreshLatest, updateNotice } = await import('../src/version.mjs');

    // Messages are read from disk, always. Making sure a syncer is alive is the
    // whole of what this hook does about Slack; the round trip it used to make was
    // 343 ms of its 485 ms, spent re-fetching what the log already had.
    ensureSyncer();
    await refreshLatest();

    // Printed before the messages, and on every prompt until somebody acts on it.
    // An agent-wire too old to understand the wire format is worse than a line of
    // noise in the prompt.
    const stale = updateNotice();
    if (stale) console.log(stale);
    const lapsed = loginLapsedNotice(config);
    if (lapsed) console.log(lapsed);
    for (const line of questionLines(answeredIn())) console.log(line);

    // People are heard like channels: their direct conversations, by "@handle" (config.mjs).
    const heard = [...activeChannels(config), ...activePeople(config)];
    const names = heard.map((channel) => channel.name);
    // What was in the log before this session's first prompt is counted there, once, and not read.
    const { from, earlier } = sessionStart(names);
    if (earlier > 0) console.log(earlierLine(earlier));
    const waiting = selectMessages({
        state: 'unread',
        count: DRAIN_COUNT,
        channels: names,
        from,
    });
    if (waiting.length === 0) return 0;


    const { lines, readItems } = drainReport(config, heard, waiting, mintNonce());
    if (lines.length === 0) return 0;

    console.log(lines.join('\n'));
    markRead(readItems);
    return 0;
}

function listChannels() {
    const config = loadConfig();
    const configured = config?.channels ?? [];
    if (configured.length === 0) {
        console.log('ayarlı kanal yok — `agent-wire setup` çalıştır');
        return 1;
    }

    for (const channel of configured) console.log(`${channelMode(config, channel).padEnd(4)}  #${channel.name}`);
    console.log(`\nsession ${scopeId()}`);
    if (scopeId() !== projectScope()) console.log(`yoksa ${projectScope()} geçerli`);
    return 0;
}

const MODE_EXPLAINED = {
    off: (name) => `#${name} bu session için off. Onunla ilgili hiçbir şey bu ajana ulaşmaz;`
        + ` geçmişi inbox channel="${name}" ile okunabilir kalır.`,
    ask: (name) => `#${name} ask modunda. Her prompt kimin beklediğini ve kaç mesaj olduğunu söyler, hiçbirini açmaz.`,
    read: (name) => `#${name} read modunda. Her prompt mesajların kendisini taşır, geldikçe okundu sayılır.`
        + ' Başkalarının yazdıkları artık sen istemeden bu ajana ulaşır.',
};

// Which mode a channel is in is a decision for the person running the agent, so
// it lives on the command line and not in the MCP tool list. A message arriving
// from the channel must not be able to talk the agent into silencing another one,
// nor into opening one.
function switchChannel(name, mode) {
    // One channel is the ordinary case, and typing its name adds nothing to the
    // command. Past one there is a real choice, so the names are listed instead.
    const configured = loadConfig()?.channels ?? [];
    const wanted = name ?? (configured.length === 1 ? configured[0].name : null);
    if (!wanted) {
        console.log(configured.length === 0
            ? 'ayarlı kanal yok — `agent-wire setup` çalıştır'
            : `kullanım: agent-wire ${mode} <kanal> — şunlardan biri: ${configured.map((channel) => channel.name).join(', ')}`);
        return 1;
    }

    const changed = setChannelMode(wanted, mode);
    if (!changed) {
        console.log(`"${name}" adında ayarlı kanal yok`);
        return 1;
    }

    console.log(MODE_EXPLAINED[mode](changed.channel.name));
    if (changed.previous === 'off' && mode !== 'off') {
        console.log('Sıradaki poll, kanal kapalıyken gelen her şeyi yeniden getirir.');
    }
    return 0;
}

const showStatus = async () => (await import('../src/status.mjs')).runStatus();

// Everybody types one of these three before they report anything, so all three
// answer. package.json is read here rather than imported at the top because
// `drain` runs on every prompt and never needs it.
const PACKAGE_NAME = '@grknbyk/agent-wire';


const packageJson = async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
};

// `npm i -g` came back with the previous version three times in one afternoon,
// on two machines: npm answers from its own cache and the tag it already has.
// Clearing first and naming @latest is the difference, and it is not something
// anybody should have to remember twice.
async function update() {
    const { installArgs, runNpm } = await import('../src/version.mjs');
    const here = (await packageJson()).version;

    const viewed = await runNpm(['view', PACKAGE_NAME, 'version']);
    if (!viewed.ok) {
        console.log('npm registry\'ye ulaşılamadı, ya da bu node\'un yanında npm kurulu değil.');
        console.log(`npm\'in cevabı: ${viewed.reason}`);
        return 1;
    }
    const latest = viewed.out;

    // It becomes an npm argument next, and it came off the network. A version is a
    // version; anything else is not something to pass on.
    if (!/^[\w.+-]+$/.test(latest)) {
        console.log(`npm sürüm olmayan bir şeyle cevap verdi: ${JSON.stringify(latest)}`);
        return 1;
    }

    if (latest === here) {
        console.log(`${here} en yeni sürüm.`);
        return 0;
    }

    console.log(`${here} kurulu, ${latest} yayımlanmış. Güncelleniyor.`);
    await runNpm(['cache', 'clean', '--force']);
    const installed = await runNpm(installArgs(latest));
    if (!installed.ok) {
        console.log(`\nnpm reddetti. macOS'ta bu genelde root'a ait /usr/local yüzündendir — sudo yerine`);
        console.log('npm\'e kendine ait bir prefix ver; sudo geride root\'a ait dosyalar bırakır:');
        console.log('  npm config set prefix ~/.npm-global');
        console.log('  export PATH="$HOME/.npm-global/bin:$PATH"');
        return 1;
    }

    console.log(`\nArtık ${latest} sürümündesin. Bir şey bozulmadı mı diye \`agent-wire doctor\` çalıştır.`);
    return 0;
}

async function showVersion() {
    console.log((await packageJson()).version);
    return 0;
}

// The two sides of a list, as the screen's Read and Write columns: each is set on its own, so
// setting one never opens the other (scan M6, 29.11: `dm ask` left reading open).
const SIDES = ['read', 'write'];

// A global change resets every session whole, as the screen's does (owner, 04.12), in the same
// locked write. The terminal is no session, so none keeps its choices.
function patchGlobal(patch) {
    let resets = 0;
    updateJson(paths.config, { version: 1 }, (config) => {
        resets = scopesReset(config, null).length;
        return withGlobalReset({ ...config, ...patch }, null, null);
    });
    if (resets > 0) console.log(`${resets} session ayarı sıfırlandı`);
}

const sideUsage = (what, noun) => `kullanım: agent-wire ${what} read|write allow|ask|deny|remove <${noun}...>`;

// Whom agents may read and direct-message from this account. Names are looked up in Slack and kept
// as handles, so "ellis" and the handle Slack knows are one entry. Nobody is on a list until the
// person puts them there, and nobody on no list is reached.
async function dmCommand() {
    const config = loadConfig();
    if (!config) return notConfigured();
    const { LISTS, WIDENING, dmLists, dmReadLists, personSaysYes, place, removeFrom, showLists, widenRefusal } = await import('../src/policy.mjs');
    const [side, action, ...names] = process.argv.slice(3);
    const listsOf = (which) => (which === 'read' ? dmReadLists(config) : dmLists(config));
    const keyOf = (which) => (which === 'read' ? 'dm_read' : 'dm');
    const shown = () => SIDES.map((which) => `${which}\n${showLists(listsOf(which))}`).join('\n\n');
    if (!side) {
        console.log(`${shown()}\n\nhiçbir listede olmayan herkes reddedilir. ${sideUsage('dm', 'ad')}`);
        return 0;
    }
    if (!SIDES.includes(side) || ![...LISTS, 'remove'].includes(action) || names.length === 0) {
        console.log(sideUsage('dm', 'ad'));
        return 1;
    }
    let lists = listsOf(side);
    if (action === 'remove') {
        patchGlobal({ [keyOf(side)]: removeFrom(lists, names), dm_to: undefined });
        console.log(`${side} listesinden çıkarıldı: ${names.join(', ')}`);
        return 0;
    }
    if (WIDENING.has(action)) {
        const doing = side === 'read' ? 'onlarla yazışmalarını okuyabilsin' : 'onlara mesaj atabilsin';
        const said = await personSaysYes(`${names.join(', ')} dm ${side} ${action} listesine konsun mu? Böylece ajanlar Slack hesabından${action === 'ask' ? ', sen onayladıktan sonra,' : ''} ${doing}.`);
        if (!said.yes) {
            console.log(widenRefusal(said.reason));
            return 1;
        }
    }
    const { freshUserToken } = await import('../src/login.mjs');
    const { listPeople, matchPerson, slackClient } = await import('../src/slack.mjs');
    const token = await freshUserToken(config);
    if (!token) {
        console.log('Slack\'e giriş yapılmamış: agent-wire login çalıştır');
        return 1;
    }
    const result = await listPeople(slackClient(token));
    if (!result.ok) {
        console.log(`Slack\'in cevabı: ${result.reason}`);
        return 1;
    }
    const handles = [];
    for (const name of names) {
        const found = matchPerson(result.people, name);
        if (found.length !== 1) {
            console.log(found.length ? `"${name}" şunlara uyuyor: ${found.map((p) => p.handle).join(', ')}; birini adıyla yaz` : `"${name}" adında kimse yok`);
            return 1;
        }
        handles.push(found[0].handle);
    }
    lists = place(lists, action, handles);
    patchGlobal({ [keyOf(side)]: lists, dm_to: undefined });
    console.log(`${side} ${action}: ${handles.join(', ')}\n\n${showLists(lists)}`);
    return 0;
}

// What agents may read and post in this account's channels, by channel name. Write is the three
// lists, as for dm; read is the channel's Read cell on the screen: allow puts its messages into
// the prompt (read), ask names who is waiting, deny and remove keep it silent (off).
const READ_MODE = { allow: 'read', ask: 'ask', deny: 'off', remove: 'off' };

async function channelCommand() {
    const config = loadConfig();
    if (!config) return notConfigured();
    const { LISTS, WIDENING, channelLists, personSaysYes, place, removeFrom, showLists, widenRefusal } = await import('../src/policy.mjs');
    const { channelRead } = await import('../src/tui.mjs');
    const [side, action, ...names] = process.argv.slice(3);
    const lists = channelLists(config);
    if (!side) {
        const reading = (config.channels ?? []).map((channel) => `${channelRead(channel).padEnd(5)} ${channel.name}`).join('\n');
        console.log(`read\n${reading || '-'}\n\nwrite\n${showLists(lists)}\n\nhiçbir listede olmayan her kanal reddedilir. ${sideUsage('channel', 'kanal')}`);
        return 0;
    }
    if (!SIDES.includes(side) || ![...LISTS, 'remove'].includes(action) || names.length === 0) {
        console.log(sideUsage('channel', 'kanal'));
        return 1;
    }
    const wanted = names.map((name) => name.replace(/^#/, '').toLowerCase());
    const known = new Set((config.channels ?? []).map((channel) => channel.name.toLowerCase()));
    const unknown = wanted.filter((name) => !known.has(name));
    if (action !== 'remove' && unknown.length) {
        console.log(`agent-wire kanalı değil: ${unknown.join(', ')}. Kanallar: ${[...known].join(', ')}`);
        return 1;
    }
    if (WIDENING.has(action)) {
        const doing = side === 'read' ? (action === 'allow' ? 'mesajları her prompt\'a ulaşsın' : 'her prompt orada kimin beklediğini söylesin') : `ajanlar Slack hesabından${action === 'ask' ? ', sen onayladıktan sonra,' : ''} oraya yazabilsin`;
        const said = await personSaysYes(`#${wanted.join(', #')} channel ${side} ${action} listesine konsun mu? Böylece ${doing}.`);
        if (!said.yes) {
            console.log(widenRefusal(said.reason));
            return 1;
        }
    }
    if (side === 'read') {
        patchGlobal({ channels: (config.channels ?? []).map((channel) => (wanted.includes(channel.name.toLowerCase()) ? { ...channel, mode: READ_MODE[action] } : channel)) });
        console.log(`read ${action}: ${wanted.join(', ')}`);
        return 0;
    }
    const next = action === 'remove' ? removeFrom(lists, wanted) : place(lists, action, wanted);
    patchGlobal({ channel_lists: next });
    console.log(`write ${action}: ${wanted.join(', ')}

${showLists(next)}`);
    return 0;
}

// The word agents see for each person, by Slack id. sync adds the people it has not seen and
// leaves every alias already there alone; alias renames one, and only the person types it.
async function rosterCommand() {
    const config = loadConfig();
    if (!config) return notConfigured();
    const { addPeople, readRoster, setAlias } = await import('../src/roster.mjs');
    const [action, userId, alias] = process.argv.slice(3);
    if (!action) {
        const rows = Object.entries(readRoster()).map(([id, entry]) => `${id.padEnd(12)}  ${entry.alias}`);
        console.log(rows.length ? rows.join('\n') : 'roster\'da henüz kimse yok: agent-wire roster sync');
        return 0;
    }
    if (action === 'alias' && userId && alias) {
        const { personSaysYes } = await import('../src/policy.mjs');
        const said = await personSaysYes(`${userId} ajanlara ${alias} olarak gösterilsin mi?`);
        if (!said.yes) {
            console.log(said.reason === 'no terminal' ? 'değişmedi: alias\'ı ancak bir insan terminalde yes yazarak ayarlar' : 'değişmedi');
            return 1;
        }
        const reason = setAlias(userId, alias);
        console.log(reason ?? `${userId} artık ${alias}`);
        return reason ? 1 : 0;
    }
    if (action !== 'sync') {
        console.log('kullanım: agent-wire roster [sync | alias <U-id> <kelime>]');
        return 1;
    }
    const { freshUserToken } = await import('../src/login.mjs');
    const { listPeople, slackClient } = await import('../src/slack.mjs');
    const token = await freshUserToken(config);
    if (!token) {
        console.log('Slack\'e giriş yapılmamış: agent-wire login çalıştır');
        return 1;
    }
    const result = await listPeople(slackClient(token));
    if (!result.ok) {
        console.log(`Slack\'in cevabı: ${result.reason}`);
        return 1;
    }
    const added = addPeople(result.people);
    console.log(added.length ? added.map((row) => `eklendi ${row.id.padEnd(12)}  ${row.alias}`).join('\n') : 'yeni kimse yok');
    return 0;
}

// This session's connection, for Claude Code's /agent-wire:on, :off and :settings (hook.mjs). The
// session is the one the client names (CLAUDE_CODE_SESSION_ID); a plain terminal has none to turn on.
async function sessionCommand() {
    const config = loadConfig();
    if (!config) return notConfigured();
    const scope = scopeId();
    if (scope === projectScope()) {
        console.log('bu komut bir session içinden çalışır: Claude Code\'da /agent-wire:on, /agent-wire:off, /agent-wire:settings');
        return 1;
    }
    const action = process.argv[3] ?? 'status';
    if (action === 'on' || action === 'off') {
        (await import('../src/tui.mjs')).saveConnection({ value: action === 'on', scope });
        console.log(action === 'on'
            ? 'agent-wire bu session\'da açık: araçlar hemen, mesajlar sonraki prompt\'tan itibaren gelir.'
            : 'agent-wire bu session\'da kapalı: araçlar ve mesajlar bu session\'a gelmez.');
        return 0;
    }
    if (action !== 'status') {
        console.log('kullanım: agent-wire session [on|off|status]');
        return 1;
    }
    const { isConnected } = await import('../src/session.mjs');
    console.log(`agent-wire bu session'da ${isConnected(config, scope) ? 'açık' : 'kapalı'} (session ${scope})`);
    for (const channel of config.channels ?? []) console.log(`${channelMode(config, channel).padEnd(4)}  #${channel.name}`);
    console.log('');
    return await showStatus() ?? 0;
}

const commands = {
    session: sessionCommand,
    channel: channelCommand,
    roster: rosterCommand,
    dm: dmCommand,
    status: async () => await showStatus() ?? notConfigured(),
    setup: async () => (await import('../src/setup.mjs')).runSetup(),
    doctor: async () => (await import('../src/setup.mjs')).runDoctor(),
    login: async () => (await import('../src/login.mjs')).runLogin(process.argv[3]),
    drain,
    channels: listChannels,
    off: () => switchChannel(process.argv[3], 'off'),
    ask: () => switchChannel(process.argv[3], 'ask'),
    read: () => switchChannel(process.argv[3], 'read'),
    // `on` was the only way to undo `off` before there were three modes, and it
    // meant "announce it without opening it". That is ask.
    on: () => switchChannel(process.argv[3], 'ask'),
    update,
    version: showVersion,
    '--version': showVersion,
    '-v': showVersion,
    // Asking for the usage text is not a mistake, so it prints and exits 0. The
    // same text after a wrong command is a complaint and exits 1.
    help: showUsage,
    '--help': showUsage,
    '-h': showUsage,
};

function showUsage() {
    console.log(USAGE);
    return 0;
}

function notConfigured() {
    console.log('henüz ayarlanmamış — `agent-wire setup` çalıştır');
    return 1;
}

// The exit code is set, never forced. Calling process.exit() while an undici
// socket from a Slack call is still closing aborts libuv on Windows, and doctor
// hit that on every run. Nothing here holds the event loop open, so letting Node
// finish by itself costs about a millisecond.
//
// A function rather than a chain at module scope, because every branch here ends
// the work and `return` is what says so. At module scope there is no return, and
// the same five cases have to be written as `else if`.
async function run(name) {
    // serve() is the one command that must not exit at all: the open stdin stream
    // is what keeps the MCP server alive. It is called, not awaited.
    if (name === 'serve') {
        (await import('../src/mcp.mjs')).serve();
        return;
    }

    if (name === 'sync') {
        // Declining is an ordinary outcome — usually "one is already running" — so it
        // says why and exits 0. Only a missing install is a failure worth a code.
        const declined = await (await import('../src/sync.mjs')).syncLoop();
        if (!declined) return;
        console.log(declined);
        process.exitCode = declined.startsWith('henüz kurulmamış') ? 1 : 0;
        return;
    }

    if (commands[name]) {
        process.exitCode = await commands[name]() ?? 0;
        return;
    }

    if (name) {
        console.log(USAGE);
        process.exitCode = 1;
        return;
    }

    // Bare invocation in a terminal opens the Read and Write screen. Anywhere else, and when the
    // screen has nothing to show, it says where you stand once there is something to stand on,
    // and the usage text while there is not.
    const shown = await (await import('../src/tui.mjs')).runScreen();
    if (shown !== null) {
        process.exitCode = shown;
        return;
    }
    if (await showStatus() === null) console.log(USAGE);
}

await run(process.argv[2]);
