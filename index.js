const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    delay
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ==========================================
// 🛡️ SYSTEM CONFIGURATION & DATABASE (IN-MEMORY)
// ==========================================
const settings = {
    botName: "ALLY SCOTT - VIPER SEC-BOT",
    ownerNumber: "255602945578", // Weka namba yako bila '+'
    antiLink: true,
    antiSpam: true,
    antiDelete: true,
    autoWelcome: true,
    autoGoodbye: true,
    startTime: Date.now()
};

const messageStore = new Map();
const userWarnings = new Map();      // Map<Jid, Count>
const userActivity = new Map();      // Map<GroupJid, Map<UserJid, Count>>
const spamTracker = new Map();       // Map<UserJid, Array<Timestamp>>
const groupRules = new Map();        // Map<GroupJid, RulesText>

let sock;

function formatRuntime(seconds) {
    const d = Math.floor(seconds / (3600 * 24));
    const h = Math.floor((seconds % (3600 * 24)) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return `${d}d ${h}h ${m}m ${s}s`;
}

// Helper to resolve target JID from argument or quoted msg
function resolveTargetJid(msg, text) {
    const args = text.trim().split(/\s+/);
    if (args.length > 1) {
        const rawNum = args[1].replace(/[^0-9]/g, '');
        if (rawNum) return rawNum + '@s.whatsapp.net';
    }
    const quotedSender = msg.message?.extendedTextMessage?.contextInfo?.participant;
    if (quotedSender) return quotedSender;
    return null;
}

// ==========================================
// 🌐 WEB SERVER FOR PAIRING PORTAL
// ==========================================
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

app.post('/api/pair', async (req, res) => {
    let phone = req.body.phone;
    if (!phone) return res.status(400).json({ error: 'Please provide a valid phone number!' });

    phone = phone.replace(/[^0-9]/g, '');

    try {
        if (!sock.authState.creds.registered) {
            await delay(1500);
            const code = await sock.requestPairingCode(phone);
            return res.json({ success: true, code: code });
        } else {
            return res.json({ error: 'Bot session is already active!' });
        }
    } catch (err) {
        return res.status(500).json({ error: 'System Error: ' + err.message });
    }
});

// ==========================================
// 🚀 BOT CORE ENGINE
// ==========================================
async function startScottHackerBot() {
    const { state, saveCreds } = await useMultiFileAuthState('./session');
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" })),
        },
        generateHighQualityLinkPreview: true,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            const shouldReconnect = (lastDisconnect.error)?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('❌ [SYSTEM DISCONNECT] Re-establishing connection...');
            if (shouldReconnect) startScottHackerBot();
        } else if (connection === 'open') {
            console.log('✅ [SECURITY BOT ONLINE] ALLY SCOTT SYSTEM READY!');
        }
    });

    // ==========================================
    // 👋 WELCOME & GOODBYE + AUTO RULES ENGINE
    // ==========================================
    sock.ev.on('group-participants.update', async (update) => {
        try {
            const { id, participants, action } = update;
            
            // Welcome
            if (action === 'add' && settings.autoWelcome) {
                for (let user of participants) {
                    let welcomeText = `👋 *WELCOME TO THE GROUP*\n\nWelcome @${user.split('@')[0]}! Glad to have you here.\n\n`;
                    if (groupRules.has(id)) {
                        welcomeText += `📋 *GROUP RULES:*\n${groupRules.get(id)}\n\n`;
                    } else {
                        welcomeText += ` Please respect group members and refrain from sending illegal links or spam.\n\n`;
                    }
                    welcomeText += `*Powered by Ally Scott*`;
                    await sock.sendMessage(id, { text: welcomeText, mentions: [user] });
                }
            }

            // Goodbye
            if ((action === 'remove' || action === 'leave') && settings.autoGoodbye) {
                for (let user of participants) {
                    const goodbyeText = `👋 *MEMBER LEFT*\n\nGoodbye @${user.split('@')[0]}. We wish you all the best!\n\n*Powered by Ally Scott*`;
                    await sock.sendMessage(id, { text: goodbyeText, mentions: [user] });
                }
            }
        } catch (err) {
            console.log("Group Participants Event Error:", err);
        }
    });

    // ==========================================
    // 📩 MESSAGES & SECURITY ENGINE
    // ==========================================
    sock.ev.on('messages.upsert', async (chatUpdate) => {
        for (const msg of chatUpdate.messages) {
            if (!msg.message) continue;
            const from = msg.key.remoteJid;
            const isGroup = from.endsWith('@g.us');
            const sender = msg.key.participant || from;

            const formattedOwner = settings.ownerNumber.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
            const isOwner = msg.key.fromMe || sender === formattedOwner;

            if (msg.key.id) messageStore.set(msg.key.id, msg);

            const text = (msg.message.conversation ||
                msg.message.extendedTextMessage?.text ||
                msg.message.imageMessage?.caption ||
                msg.message.videoMessage?.caption || '').trim();

            const lowerText = text.toLowerCase();

            // 1. TRACK ACTIVITY
            if (isGroup) {
                if (!userActivity.has(from)) userActivity.set(from, new Map());
                const groupMap = userActivity.get(from);
                const currentCount = groupMap.get(sender) || 0;
                groupMap.set(sender, currentCount + 1);
            }

            // 2. ANTI-SPAM / FLOOD CONTROL
            if (isGroup && settings.antiSpam && !isOwner) {
                const now = Date.now();
                if (!spamTracker.has(sender)) spamTracker.set(sender, []);
                const timestamps = spamTracker.get(sender).filter(t => now - t < 3000); // Check last 3 seconds
                timestamps.push(now);
                spamTracker.set(sender, timestamps);

                if (timestamps.length >= 4) { // More than 4 messages in 3 seconds
                    await sock.sendMessage(from, { delete: msg.key });
                    await sock.sendMessage(from, { 
                        text: `⚠️ *[ANTI-SPAM DETECTED]*\n@${sender.split('@')[0]} Please stop spamming/flooding the group!`, 
                        mentions: [sender] 
                    });
                    continue;
                }
            }

            // 3. ANTI-LINK FIREWALL
            if (isGroup && settings.antiLink && (text.includes('chat.whatsapp.com') || text.includes('http://') || text.includes('https://'))) {
                if (!isOwner) {
                    await sock.sendMessage(from, { delete: msg.key });
                    await sock.sendMessage(from, { 
                        text: `⚠️ *[ANTI-LINK PROTOCOL]*\n@${sender.split('@')[0]} External links are strictly prohibited! Message removed.`, 
                        mentions: [sender] 
                    });
                    continue;
                }
            }

            // COMMAND PARSER
            const firstWord = lowerText.split(/\s+/)[0];

            // OWNER ONLY ACCESS CONTROL FOR COMMANDS
            const commandList = [
                'menu', 'help', 'ping', 'system', 'runtime', 
                'warn', 'unwarn', 'warns', 'kick', 'mute', 'unmute', 'tagall',
                'setrules', 'rules', 'activity', 'groupinfo',
                'antilink', 'antispam', 'antidelete'
            ];

            if (commandList.includes(firstWord) && !isOwner) {
                await sock.sendMessage(from, { text: '🚫 *ACCESS DENIED!* Security & Management commands are restricted to *Ally Scott*.' }, { quoted: msg });
                continue;
            }

            // ==========================================
            // 🤖 COMMAND HANDLERS
            // ==========================================

            // MENU
            if (firstWord === 'menu' || firstWord === 'help') {
                const uptime = formatRuntime(Math.floor((Date.now() - settings.startTime) / 1000));
                const menuMsg = `
💻 *[ ${settings.botName} ]* 💻
---------------------------------------
⚙️ *SECURITY STATUS*
• *Anti-Link:* ${settings.antiLink ? 'ACTIVE 🛡️' : 'OFF ❌'}
• *Anti-Spam:* ${settings.antiSpam ? 'ACTIVE 🛡️' : 'OFF ❌'}
• *Anti-Delete:* ${settings.antiDelete ? 'ACTIVE 🛡️' : 'OFF ❌'}
• *Uptime:* ${uptime}

👑 *ADMIN & MODERATION*
• *warn @user* - Issue warning (3 warns = kick)
• *unwarn @user* - Reset user warnings
• *warns @user* - View warning status
• *kick @user* - Remove member immediately
• *mute* - Close group (Admins only)
• *unmute* - Open group (All members)
• *tagall* - Mention all group members

📋 *GROUP & RULES*
• *setrules <text>* - Set group rules
• *rules* - Display group rules
• *activity* - View top active members
• *groupinfo* - View full group metadata

🛡️ *SETTINGS TOGGLES*
• *antilink on/off* - Toggle Link Shield
• *antispam on/off* - Toggle Flood Control
• *antidelete on/off* - Toggle Deleted Msg Logger

---------------------------------------
*Powered by Ally Scott*`;
                await sock.sendMessage(from, { text: menuMsg }, { quoted: msg });
            }

            // WARN SYSTEM
            else if (firstWord === 'warn') {
                const targetJid = resolveTargetJid(msg, text);
                if (!targetJid) {
                    await sock.sendMessage(from, { text: '⚠️ *Usage:* `warn @user` or reply to a user message.' }, { quoted: msg });
                } else {
                    let currentWarns = userWarnings.get(targetJid) || 0;
                    currentWarns += 1;
                    userWarnings.set(targetJid, currentWarns);

                    if (currentWarns >= 3) {
                        await sock.sendMessage(from, { 
                            text: `🚨 *[MAX WARNINGS REACHED]*\nUser @${targetJid.split('@')[0]} reached 3 warnings and is being removed.`,
                            mentions: [targetJid]
                        });
                        await sock.groupParticipantsUpdate(from, [targetJid], 'remove');
                        userWarnings.delete(targetJid);
                    } else {
                        await sock.sendMessage(from, { 
                            text: `⚠️ *[WARNING ISSUED]*\nUser: @${targetJid.split('@')[0]}\nWarnings: *${currentWarns}/3*`,
                            mentions: [targetJid]
                        });
                    }
                }
            } else if (firstWord === 'unwarn') {
                const targetJid = resolveTargetJid(msg, text);
                if (targetJid) {
                    userWarnings.delete(targetJid);
                    await sock.sendMessage(from, { text: `✅ Cleared warnings for @${targetJid.split('@')[0]}`, mentions: [targetJid] });
                }
            } else if (firstWord === 'warns') {
                const targetJid = resolveTargetJid(msg, text) || sender;
                const warns = userWarnings.get(targetJid) || 0;
                await sock.sendMessage(from, { text: `📊 @${targetJid.split('@')[0]} has *${warns}/3* warnings.`, mentions: [targetJid] });
            }

            // KICK, MUTE, UNMUTE
            else if (firstWord === 'kick' && isGroup) {
                const targetJid = resolveTargetJid(msg, text);
                if (targetJid) {
                    await sock.groupParticipantsUpdate(from, [targetJid], 'remove');
                    await sock.sendMessage(from, { text: `❌ Removed @${targetJid.split('@')[0]} from group.`, mentions: [targetJid] });
                }
            } else if (firstWord === 'mute' && isGroup) {
                await sock.groupSettingUpdate(from, 'announcement');
                await sock.sendMessage(from, { text: '🔒 *[GROUP MUTED]* Only admins can send messages now.' });
            } else if (firstWord === 'unmute' && isGroup) {
                await sock.groupSettingUpdate(from, 'not_announcement');
                await sock.sendMessage(from, { text: '🔓 *[GROUP UNMUTED]* All members can send messages.' });
            }

            // RULES SYSTEM
            else if (firstWord === 'setrules' && isGroup) {
                const newRules = text.replace(/setrules/i, '').trim();
                if (!newRules) return sock.sendMessage(from, { text: '⚠️ Please provide rule text!' });
                groupRules.set(from, newRules);
                await sock.sendMessage(from, { text: '✅ *Group rules updated successfully!*' });
            } else if (firstWord === 'rules' && isGroup) {
                const rules = groupRules.get(from) || 'No specific rules set for this group yet.';
                await sock.sendMessage(from, { text: `📋 *GROUP RULES:*\n\n${rules}\n\n*Powered by Ally Scott*` });
            }

            // ACTIVITY REPORT
            else if (firstWord === 'activity' && isGroup) {
                const groupMap = userActivity.get(from);
                if (!groupMap || groupMap.size === 0) {
                    await sock.sendMessage(from, { text: '📊 No activity recorded yet.' });
                } else {
                    const sorted = [...groupMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
                    let report = `📊 *TOP ACTIVE MEMBERS*\n\n`;
                    let mentions = [];
                    sorted.forEach(([user, count], index) => {
                        report += `${index + 1}. @${user.split('@')[0]} - *${count} messages*\n`;
                        mentions.push(user);
                    });
                    report += `\n*Powered by Ally Scott*`;
                    await sock.sendMessage(from, { text: report, mentions: mentions });
                }
            }

            // GROUP METADATA & INFO
            else if (firstWord === 'groupinfo' && isGroup) {
                const meta = await sock.groupMetadata(from);
                const admins = meta.participants.filter(p => p.admin !== null).length;
                const infoText = `
🏢 *GROUP METADATA*
---------------------------------------
• *Name:* ${meta.subject}
• *ID:* ${meta.id}
• *Total Members:* ${meta.participants.length}
• *Admins Count:* ${admins}
• *Description:* ${meta.desc || 'No description available'}

*Powered by Ally Scott*`;
                await sock.sendMessage(from, { text: infoText });
            }

            // TAGALL
            else if (firstWord === 'tagall' && isGroup) {
                const meta = await sock.groupMetadata(from);
                let tagMsg = `📢 *ATTENTION EVERYONE IN ${meta.subject}*\n\n`;
                let mentions = [];
                for (let mem of meta.participants) {
                    tagMsg += `@${mem.id.split('@')[0]}\n`;
                    mentions.push(mem.id);
                }
                tagMsg += `\n*Powered by Ally Scott*`;
                await sock.sendMessage(from, { text: tagMsg, mentions: mentions });
            }

            // TOGGLES
            else if (lowerText === 'antilink on') {
                settings.antiLink = true;
                await sock.sendMessage(from, { text: '🛡️ *Anti-Link Shield:* ENABLED' });
            } else if (lowerText === 'antilink off') {
                settings.antiLink = false;
                await sock.sendMessage(from, { text: '❌ *Anti-Link Shield:* DISABLED' });
            } else if (lowerText === 'antispam on') {
                settings.antiSpam = true;
                await sock.sendMessage(from, { text: '🛡️ *Anti-Spam Control:* ENABLED' });
            } else if (lowerText === 'antispam off') {
                settings.antiSpam = false;
                await sock.sendMessage(from, { text: '❌ *Anti-Spam Control:* DISABLED' });
            } else if (lowerText === 'antidelete on') {
                settings.antiDelete = true;
                await sock.sendMessage(from, { text: '👁️ *Anti-Delete Log:* ENABLED' });
            } else if (lowerText === 'antidelete off') {
                settings.antiDelete = false;
                await sock.sendMessage(from, { text: '❌ *Anti-Delete Log:* DISABLED' });
            }
        }
    });

    // ==========================================
    // 👁️ DELETED MESSAGE LOG SYSTEM
    // ==========================================
    sock.ev.on('messages.update', async (updates) => {
        for (const update of updates) {
            if (update.update.protocolMessage && update.update.protocolMessage.type === 0) {
                const deletedKey = update.update.protocolMessage.key;
                const originalMsg = messageStore.get(deletedKey.id);

                if (originalMsg && settings.antiDelete) {
                    const from = deletedKey.remoteJid;
                    const deleter = update.key.participant || from;
                    const deletedText = originalMsg.message.conversation || 
                                        originalMsg.message.extendedTextMessage?.text || 
                                        '[Media / Image / Sticker]';

                    await sock.sendMessage(from, {
                        text: `👁️ *[DELETED MESSAGE RECOVERED]*\n\n👤 *User:* @${deleter.split('@')[0]}\n🗑️ *Message:* ${deletedText}\n\n*Powered by Ally Scott*`,
                        mentions: [deleter]
                    });
                }
            }
        }
    });
}

// START SERVER & BOT
app.listen(PORT, () => {
    console.log(`🌐 Pairing Web Portal hosted on port: ${PORT}`);
    startScottHackerBot();
});
