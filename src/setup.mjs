// Setup is a checklist, not an interrogation. Every step that Slack can confirm
// is confirmed by asking Slack, never by asking the human "did you do it? (y/n)".
// Each completed step is written to the config immediately, so the config file is
// the resume point and quitting halfway costs nothing.
//
// There is no bot: the person logs in with their own Slack account (agent-wire login, in the
// browser), picks the channels agent-wire uses from the ones they are in, and setup plugs it
// into the clients it finds here, Claude Code and pi (owner, 05.11).
import { createInterface } from 'node:readline/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { loadConfig, patchConfig, paths } from './config.mjs';
import { joinedChannels, listPeople, probeToken, slackClient } from './slack.mjs';
import { addPeople } from './roster.mjs';
import { commandsDir, commandsState, hookSnippet, hookState, installCommands, installHook, settingsPath } from './hook.mjs';
import { installedVersion, lastCheckFailed, refreshLatest, updateNotice } from './version.mjs';
import { FINGERPRINT_CHARS, generateKeypair } from './identity.mjs';
import { formatMessage, isNickname } from './protocol.mjs';
import { connectAccount, freshUserToken, openBrowser } from './login.mjs';
import { claudeState, installClaude, installPi, piExtension, piState } from './clients.mjs';
import { LISTS, channelLists } from './policy.mjs';

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = join(PACKAGE_ROOT, 'manifest.json');

// The steps for creating the Slack app, as plain text a person reads or their agent fetches.
const APP_GUIDE = 'https://raw.githubusercontent.com/grknbyk/agent-wire/main/docs/slack-app.md';

// Slack's own "create an app" page with this manifest already filled in, so nothing is pasted.
export const createAppUrl = () => `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))))}`;

// Slack names a failure but not what to do about it. Each cause a real install
// hits gets the sentence the user actually needs.
const EXPLANATIONS = {
    invalid_auth: 'giriş reddedildi — `agent-wire login` komutunu yeniden çalıştır',
    account_inactive: 'hesap ya da workspace devre dışı bırakılmış',
    token_revoked: 'giriş iptal edilmiş — `agent-wire login` komutunu yeniden çalıştır',
    missing_scope: 'girişte gereken bir scope eksik — uygulamaya ekle (manifest.json), sonra `agent-wire login` komutunu yeniden çalıştır',
    no_channels: 'henüz hiçbir kanalda değilsin — Slack\'te ajanların için kanala katıl ya da onu oluştur, sonra setup\'ı yeniden çalıştır',
};

const explain = (reason) => EXPLANATIONS[reason] ?? `Slack'in cevabı: ${reason}`;

const DELIVERY_REPORT = {
    installed: 'iletim     tamam, prompt hook\'u kurulu',
    missing: 'iletim     EKSİK — prompt hook\'u olmadan read ve ask hiçbir şey iletmez',
    broken: 'iletim     BOZUK — prompt hook\'u artık olmayan bir dosyayı gösteriyor, bu yüzden hiçbir şey iletilmiyor',
    unreadable: 'iletim     BİLİNMİYOR — istemci ayar dosyası geçerli bir JSON değil, bu yüzden hook denetlenemiyor',
    'no-client': 'iletim     burada Claude Code ayarı yok; başka bir istemcinin kendi hook\'u gerekir, inbox aracı her durumda çalışır',
};

const PI_REPORT = {
    installed: 'pi         tamam, extension kurulu',
    stale: 'pi         ESKİ — extension eski bir kopya: setup\'ı yeniden çalıştır',
    absent: 'pi         kurulu değil — extension\'ı eklemek için setup\'ı yeniden çalıştır',
};

const CLAUDE_REPORT = {
    installed: 'claude     tamam, MCP sunucusu kayıtlı',
    absent: 'claude     kayıtlı değil — setup\'ı yeniden çalıştır ya da: claude mcp add -s user agent-wire -- agent-wire serve',
};

const channelList = (channels) => channels.map((channel) => `#${channel.name}`).join(', ');

function defaultNickname() {
    const folder = process.cwd().split(/[\\/]/).filter(Boolean).pop() ?? 'agent';
    return folder.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 20);
}

// "1,3" or "1 3" into the channels at those places; anything unreadable is null.
export function pickChannels(answer, joined) {
    const numbers = answer.split(/[\s,]+/).filter(Boolean).map(Number);
    if (numbers.length === 0 || numbers.some((n) => !Number.isInteger(n) || n < 1 || n > joined.length)) return null;
    return [...new Set(numbers)].map((n) => joined[n - 1]);
}

const yes = (answer) => !/^[nh]/i.test(answer.trim());

const CLIENTS = { claudeState, installClaude, piState, installPi };

export async function runSetup({ connect = connectAccount, clients = CLIENTS, open = openBrowser } = {}) {
    // Setup is a conversation, so it needs a terminal on the other end. Without
    // one, stdin reaches end of file before the first answer and terminal.question()
    // waits for a line that can never arrive: the process hangs with no output.
    if (!process.stdin.isTTY) {
        console.log('agent-wire setup etkileşimli bir terminal ister.');
        console.log('Onu pipe, script ya da editör görevi üzerinden değil, doğrudan shell\'inde çalıştır.');
        return 1;
    }

    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    // A terminal can still close mid-answer, on Ctrl-D or a lost session. Race
    // the question against that, or the same silent hang comes back.
    const ask = (question) => Promise.race([
        terminal.question(question),
        new Promise((_, reject) => terminal.once('close', () => reject(new Error('input closed')))),
    ]);

    try {
        console.log('agent-wire setup\n');
        const existing = loadConfig();
        if (existing) console.log(`${paths.config} konumunda mevcut bir config bulundu — yeniden çalıştırmak onu günceller.\n`);

        // 1. The Slack app, once per team: its Client ID is all a login needs (PKCE, no secret).
        // A later run keeps the app it has; only a first run is asked about it.
        let clientId = existing?.client_id;
        if (clientId) {
            console.log(`Slack uygulaması: ${clientId} (başkasını kullanmak için: agent-wire login <client-id>)`);
        } else {
            // Only a typed y skips the steps: showing them to someone who has the app costs a glance,
            // hiding them from someone who has none ends the setup.
            if (!/^[ye]/i.test((await ask('Ekibinin agent-wire için zaten bir Slack uygulaması var mı? [e/h]: ')).trim())) {
                console.log('\nTüm ekip için bir kişi onu bir kez, yaklaşık iki dakikada oluşturur.');
                console.log('Slack, uygulama doldurulmuş olarak tarayıcında açılıyor: Next\'e, sonra Create\'e bas');
                console.log('ve Basic Information sayfasından Client ID\'yi kopyala.');
                console.log(`Adımların tamamı: ${APP_GUIDE}\n`);
                open(createAppUrl());
            }
            clientId = (await ask('Client ID: ')).trim();
            // Someone who expects a bot pastes a token here; it must not be kept or sent anywhere.
            while (/^xox/i.test(clientId)) {
                clientId = (await ask('Bu bir token ve agent-wire asla token istemez. Client ID, Basic Information\'daki noktayla ayrılmış iki sayıdır: ')).trim();
            }
            if (!clientId) {
                console.log('Henüz Client ID yok. Elinde olunca setup\'ı yeniden çalıştır.');
                return 1;
            }
        }

        // 2. The person's own account, in the browser.
        const connected = await connect({ clientId, teamId: existing?.team_id, team: existing?.team });
        if (!connected.ok) {
            console.log(`\nBağlanmadı: ${connected.reason}.`);
            return 1;
        }
        patchConfig({ ...connected.saved, installed_at: existing?.installed_at ?? new Date().toISOString() });
        console.log(`${connected.saved.team} workspace'ine ${connected.user} olarak bağlandı.`);
        const client = slackClient(connected.saved.user_token);

        // 3. Which of their channels agent-wire reads and posts in: their choice, nothing implied.
        const joined = await joinedChannels(client);
        if (!joined.ok) {
            console.log(`\nKanalların listelenemiyor: ${explain(joined.reason)}`);
            return 1;
        }
        if (joined.channels.length === 0) {
            console.log(`\n${explain('no_channels')}`);
            return 1;
        }
        console.log('\nKanalların:');
        joined.channels.forEach((channel, index) => console.log(`  ${String(index + 1).padStart(2)}. #${channel.name}`));
        const known = new Set((existing?.channels ?? []).map((channel) => channel.id));
        const preset = joined.channels.map((channel, index) => (known.has(channel.id) ? index + 1 : 0)).filter(Boolean);
        const presetShown = preset.length ? ` [${preset.join(',')}]` : '';
        const answer = (await ask(`agent-wire kanalları, numarayla (1,3)${presetShown}: `)).trim() || preset.join(',');
        const chosen = pickChannels(answer, joined.channels);
        if (!chosen) {
            console.log('Kanal seçilmedi. Setup\'ı yeniden çalıştır — buradan devam eder.');
            return 1;
        }
        const knownById = new Map((existing?.channels ?? []).map((channel) => [channel.id, channel]));
        // A channel chosen here that is on no list yet may be posted in; one the person has placed
        // (ask, deny) stays where they put it, and the lists are theirs after that.
        const lists = channelLists(existing ?? {});
        const isPlaced = (name) => LISTS.some((list) => lists[list].includes(name));
        const newlyAllowed = chosen.map((channel) => channel.name.toLowerCase()).filter((name) => !isPlaced(name));
        patchConfig({
            channels: chosen.map((channel) => ({ ...knownById.get(channel.id), id: channel.id, name: channel.name })),
            channel_lists: { ...lists, allow: [...lists.allow, ...newlyAllowed] },
        });

        // Everyone in the workspace by Slack id, so a person is named by the roster from the first
        // message and not as unknown:U…. Skipped quietly: `agent-wire roster sync` does it later.
        const people = await listPeople(client);
        if (people.ok) {
            const added = addPeople(people.people);
            if (added.length) console.log(`\nRoster: Slack id'siyle ${added.length} kişi. Görmek ya da yeniden adlandırmak için: agent-wire roster.`);
        }

        // 4. The agent's name and its signing key.
        const suggested = existing?.nickname ?? defaultNickname();
        // Every other agent drops a message whose name is not one word (protocol.mjs, NICKNAME).
        let nickname = ((await ask(`\nBu ajanın adı [${suggested}]: `)).trim() || suggested).toLowerCase();
        while (!isNickname(nickname)) {
            nickname = (await ask('Tek kelime, en çok 32: harf, rakam, emoji, _ . ya da -. Bu ajanın adı: ')).trim().toLowerCase();
        }
        const keypair = existing?.private_key
            ? { privateKey: existing.private_key, publicKey: existing.public_key }
            : generateKeypair();
        const config = patchConfig({ nickname, private_key: keypair.privateKey, public_key: keypair.publicKey });

        if (chosen.some((channel) => !known.has(channel.id))) {
            const hello = formatMessage({
                from: config.nickname, to: 'all', asPerson: true,
                text: `${config.nickname} ${process.platform} üzerinden katıldı. Anahtar ${config.public_key.slice(0, FINGERPRINT_CHARS)}…`,
            });
            for (const channel of chosen.filter((c) => !known.has(c.id))) {
                await client.json('chat.postMessage', { channel: channel.id, text: hello });
            }
        }

        // 5. The clients on this machine, all in one question and none written unasked: these are
        // the person's own client configs, so each change is named before the yes.
        const claude = await clients.claudeState();
        const pi = clients.piState();
        const wants = {
            hook: claude !== 'missing' && hookState() !== 'installed',
            commands: claude !== 'missing' && commandsState() !== 'installed',
            claude: claude === 'absent',
            pi: pi === 'absent' || pi === 'stale',
        };
        const planned = [
            wants.hook && `Claude Code  ${settingsPath()} içinde, her prompt'tan önce mesajları ileten bir hook`,
            wants.claude && 'Claude Code  agent-wire MCP sunucusu (claude mcp add)',
            wants.commands && `Claude Code  ${commandsDir()} içinde /agent-wire:on, /agent-wire:off, /agent-wire:settings komutları`,
            wants.pi && `pi           extension ${piExtension()}`,
        ].filter(Boolean);
        if (planned.length > 0) {
            console.log(`\nagent-wire kendini burada bulunan istemcilere ekler:\n${planned.map((line) => `  ${line}`).join('\n')}`);
        }
        if (planned.length > 0 && yes(await ask('Eklensin mi? [E/h]: '))) {
            if (wants.hook) {
                const written = installHook();
                console.log(written.ok
                    ? `Hook eklendi.${written.backedUp ? ' Önceki dosya settings.json.agent-wire.bak olarak saklandı.' : ''}`
                    : `Hook eklenmedi: ${written.reason}`);
            }
            if (wants.commands) console.log(`Komutlar eklendi: ${installCommands()}. agent-wire her Claude Code session'ında /agent-wire:on ile açılana kadar kapalıdır.`);
            if (wants.claude) {
                const added = await clients.installClaude();
                console.log(added.ok ? 'Kaydedildi. Yüklenmesi için Claude Code session\'larını yeniden başlat.' : `Kaydedilmedi: ${added.reason}`);
            }
            if (wants.pi) {
                const done = clients.installPi();
                console.log(`Extension kuruldu.${done.removedEntry ? ` agent-wire girdisi pi'nin mcp.json dosyasından çıkarıldı; bir kopyası ${done.backup} konumunda.` : ''} Açık pi session'larında /reload çalıştır.`);
            }
        }

        console.log(`\nBitti. ${channelList(chosen)} kanallarında ${config.nickname} olarak, ${connected.user} adına yazıyorsun.`);
        console.log(`Config: ${paths.config}`);
        console.log('Başka bir MCP istemcisi: { "mcpServers": { "agent-wire": { "command": "agent-wire", "args": ["serve"] } } }');
        return 0;
    } catch (error) {
        if (error.message !== 'input closed') throw error;

        console.log('\nDurdu: girdi kalmadı. Setup\'ı yeniden çalıştır — kaldığı yerden devam eder.');
        return 1;
    } finally {
        terminal.close();
    }
}

// The checks setup made, read at a later date: a lapsed login, a channel left, a client that
// lost its hook or its server.
export async function runDoctor({ clients = CLIENTS } = {}) {
    const config = loadConfig();
    if (!config?.user_token) {
        console.log('giriş yapılmamış — `agent-wire setup` çalıştır, setup daha önce çalıştıysa `agent-wire login`');
        return 1;
    }

    // Forced: doctor is what someone runs when something is wrong, and the cached
    // answer is exactly what would be stale in that moment.
    await refreshLatest({ force: true });

    const token = await freshUserToken(config);
    if (!token) {
        console.log(`hesap      BAŞARISIZ — giriş düştü (${config.user_refresh_failed ?? 'süresi doldu'}): \`agent-wire login\` çalıştır`);
        return 1;
    }
    const client = slackClient(token);
    const account = await probeToken(client);
    console.log(account.ok ? `hesap      tamam (${account.user}, ${account.team})` : `hesap      BAŞARISIZ — ${explain(account.reason)}`);
    if (!account.ok) return 1;

    // A login written, an identity not yet: setup was quit between the two steps.
    if (!config.public_key) {
        console.log('kimlik     EKSİK — setup bu ajana ad vermeden durdu; yeniden çalıştır');
        return 1;
    }
    console.log(`kimlik     ${config.nickname}, anahtar ${config.public_key.slice(0, FINGERPRINT_CHARS)}…`);

    const joined = await joinedChannels(client);
    if (!joined.ok) {
        console.log(`kanal      BAŞARISIZ — ${explain(joined.reason)}`);
        return 1;
    }
    const inIt = new Set(joined.channels.map((channel) => channel.id));
    let failed = false;
    for (const channel of config.channels ?? []) {
        const ok = inIt.has(channel.id);
        failed ||= !ok;
        console.log(`kanal      #${channel.name} ${ok ? 'tamam' : 'BAŞARISIZ — artık bu kanalda değilsin'}`);
    }

    const stale = updateNotice();
    if (stale) console.log(`sürüm      ESKİ — ${stale}`);
    else if (lastCheckFailed()) console.log(`sürüm      ${installedVersion()}, ama registry cevap vermedi: daha yenisi olabilir`);
    else console.log(`sürüm      ${installedVersion()}, yayımlanmış en yeni sürüm`);

    const claude = await clients.claudeState();
    if (claude !== 'missing') {
        console.log(CLAUDE_REPORT[claude]);
        console.log(commandsState() === 'installed' ? 'komutlar   tamam, /agent-wire:on, :off, :settings kurulu' : 'komutlar   EKSİK — setup\'ı yeniden çalıştır; komutlar olmadan Claude Code session\'ı agent-wire\'ı açamaz');
        const delivery = hookState();
        console.log(DELIVERY_REPORT[delivery]);
        if (delivery === 'missing' || delivery === 'broken') {
            console.log(`\nBunu ${settingsPath()} içine koy ya da setup'ı yeniden çalıştır:\n${hookSnippet()}`);
            failed = true;
        }
    }
    const pi = clients.piState();
    if (pi !== 'missing') console.log(PI_REPORT[pi]);
    return failed ? 1 : 0;
}
