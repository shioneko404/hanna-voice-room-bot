'use strict';

require('dotenv').config();
// 魔女聊天的共用設定（Gemini 金鑰等）放在另一個檔案，.env 的 WITCH_CHAT_ENV 指向它
if (process.env.WITCH_CHAT_ENV) require('dotenv').config({ path: process.env.WITCH_CHAT_ENV });
const {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  MessageFlags,
  OverwriteType,
  ActivityType,
  REST,
  Routes,
} = require('discord.js');
const config = require('./config.json');
const { getGuildConfig, setGuildConfig } = require('./lib/guildStore');
const rooms = require('./lib/roomStore');

const { createWitchChat } = require('./lib/witchChat');

// 魔女聊天：有填 Gemini 金鑰才要求 GuildMessages＋MessageContent（被 @ 或回覆時讀對話）
const chatOn = Boolean(process.env.GEMINI_CHAT_API_KEY);
const client = new Client({
  // GuildVoiceStates：知道誰進出哪個語音頻道（不是特權 Intent）
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, ...(chatOn ? [GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] : [])],
});
const chat = createWitchChat(client, { dir: __dirname });

const L = config.lines;
const EPHEMERAL = MessageFlags.Ephemeral;
const P = PermissionFlagsBits;
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const fill = (tpl, vars) =>
  tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

function applyPresence() {
  try {
    client.user?.setPresence({
      status: 'online',
      activities: [{ name: '本小姐的包廂', type: ActivityType.Watching }],
    });
  } catch (err) {
    console.error('setPresence failed:', err.message);
  }
}

const humans = (channel) => channel.members.filter((m) => !m.user.bot);

// --- 開包廂 / 收包廂 ------------------------------------------------------------

const lastCreate = new Map(); // `${guildId}:${userId}` → 上次開包廂的時間（防止進出入口洗頻道）
const creating = new Set();
const pendingCreate = new Set(); // 冷卻中、等時間到再開包廂的人

async function removeRoom(channel, reason = '包廂裡沒人了') {
  rooms.deleteRoom(channel.id);
  await channel.delete(`遠野ハンナ：${reason}`).catch((err) => {
    console.error(`刪除包廂 ${channel.id} 失敗：`, err.message);
  });
}

async function createRoom(member, lobby, gc) {
  const guild = member.guild;
  const key = `${guild.id}:${member.id}`;
  if (creating.has(key)) return;

  // 已經有自己的包廂 → 直接送回去，不再開新的
  const ownedId = rooms.findRoomByOwner(guild.id, member.id);
  if (ownedId) {
    const owned = await guild.channels.fetch(ownedId).catch(() => null);
    if (owned) {
      await member.voice.setChannel(owned).catch(() => {});
      return;
    }
    rooms.deleteRoom(ownedId);
  }

  // 冷卻中（剛開過包廂又馬上回入口）：不是直接不理他，而是等冷卻結束，
  // 如果他還待在入口，再幫他開——防止洗頻道，但不會讓人卡在入口
  const now = Date.now();
  const wait = config.createCooldownSeconds * 1000 - (now - (lastCreate.get(key) || 0));
  if (wait > 0) {
    if (!pendingCreate.has(key)) {
      pendingCreate.add(key);
      setTimeout(() => {
        pendingCreate.delete(key);
        if (member.voice?.channelId === lobby.id) {
          createRoom(member, lobby, getGuildConfig(guild.id)).catch((err) =>
            console.error('延後開包廂失敗：', err)
          );
        }
      }, wait);
    }
    return;
  }
  lastCreate.set(key, now);
  creating.add(key);

  try {
    const parentId = gc.categoryId || lobby.parentId || null;
    const parent = parentId ? await guild.channels.fetch(parentId).catch(() => null) : null;
    const me = guild.members.me ?? (await guild.members.fetchMe());

    // 沿用分類原本的權限（例如只有某身分組看得到的分類），再加上主人和漢娜自己。
    // Discord 只讓機器人寫入「自己有的權限」，而且「管理權限」(ManageRoles) 要有管理員才能寫，
    // 所以分類裡漢娜沒資格給的項目一律略過，不然整個開包廂會被擋（Missing Permissions）。
    const myPerms = parent ? parent.permissionsFor(me) : me.permissions;
    let grantable = myPerms.bitfield;
    if (!myPerms.has(P.Administrator)) grantable &= ~P.ManageRoles;
    const inherited = parent
      ? parent.permissionOverwrites.cache
          .filter((o) => o.id !== member.id && o.id !== me.id)
          .map((o) => ({
            id: o.id,
            type: o.type,
            allow: o.allow.bitfield & grantable,
            deny: o.deny.bitfield & grantable,
          }))
      : [];

    const channel = await guild.channels.create({
      name: fill(config.roomNameFormat, { name: member.displayName }).slice(0, 100),
      type: ChannelType.GuildVoice,
      parent: parent?.id,
      permissionOverwrites: [
        ...inherited,
        { id: member.id, type: OverwriteType.Member, allow: [P.ViewChannel, P.Connect, P.Speak] },
        {
          id: me.id,
          type: OverwriteType.Member,
          allow: [P.ViewChannel, P.Connect, P.ManageChannels, P.MoveMembers, P.SendMessages],
        },
      ],
      reason: `遠野ハンナ 為 ${member.user.tag} 開包廂`,
    });
    rooms.setRoom(channel.id, {
      guildId: guild.id,
      ownerId: member.id,
      createdAt: new Date().toISOString(),
    });

    try {
      await member.voice.setChannel(channel, '遠野ハンナ：帶到包廂');
    } catch {
      // 開包廂的這一兩秒內他已經離開入口了 → 包廂沒人，直接收掉
      await removeRoom(channel, '主人沒進來');
      return;
    }

    await channel
      .send({
        content: fill(pick(L.created), { user: `<@${member.id}>` }),
        allowedMentions: { users: [member.id] },
      })
      .catch(() => {});
  } finally {
    creating.delete(key);
  }
}

// 有人離開包廂：沒人了就收掉；主人走了就交給下一個人
async function onLeaveRoom(channel, leaverId) {
  const room = rooms.getRoom(channel.id);
  if (!room) return;

  const remaining = humans(channel);
  if (remaining.size === 0) {
    await removeRoom(channel);
    return;
  }

  if (room.ownerId === leaverId) {
    const heir = remaining.first();
    rooms.updateRoom(channel.id, { ownerId: heir.id });
    await channel.permissionOverwrites
      .edit(heir.id, { ViewChannel: true, Connect: true, Speak: true })
      .catch(() => {});
    await channel
      .send({
        content: fill(pick(L.transferred), { user: `<@${heir.id}>` }),
        allowedMentions: { users: [heir.id] },
      })
      .catch(() => {});
  }
}

async function onVoiceUpdate(oldState, newState) {
  if (oldState.channelId === newState.channelId) return; // 只是靜音/拒聽之類的變化
  const guild = newState.guild;

  if (oldState.channelId && rooms.getRoom(oldState.channelId)) {
    const ch = oldState.channel ?? (await guild.channels.fetch(oldState.channelId).catch(() => null));
    if (ch) await onLeaveRoom(ch, oldState.id);
    else rooms.deleteRoom(oldState.channelId);
  }

  const gc = getGuildConfig(guild.id);
  const member = newState.member;
  if (
    newState.channelId &&
    newState.channelId === gc.lobbyChannelId &&
    member &&
    !member.user.bot
  ) {
    await createRoom(member, newState.channel, gc);
  }
}

// 重開機後：清單裡的包廂如果已經沒人（或被手動刪了）就收掉
async function sweepRooms() {
  for (const [id, room] of rooms.allRooms()) {
    const guild = client.guilds.cache.get(room.guildId);
    if (!guild) continue;
    const ch = await guild.channels.fetch(id).catch(() => null);
    if (!ch) rooms.deleteRoom(id);
    else if (humans(ch).size === 0) await removeRoom(ch, '重開機後發現沒人');
  }
}

// --- 斜線指令 -----------------------------------------------------------------

const commands = [
  new SlashCommandBuilder()
    .setName('hanna-setup')
    .setDescription('臨時語音包廂設定（僅限管理員）')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand((s) =>
      s
        .setName('set')
        .setDescription('設定「入口」語音頻道：成員一加入，就幫他開一間專屬包廂')
        .addChannelOption((o) =>
          o
            .setName('入口頻道')
            .setDescription('大家要加入哪個語音頻道來開包廂')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildVoice)
        )
        .addChannelOption((o) =>
          o
            .setName('分類')
            .setDescription('（選填）包廂要開在哪個分類；不填就跟入口頻道同一個分類')
            .addChannelTypes(ChannelType.GuildCategory)
        )
    )
    .addSubcommand((s) => s.setName('off').setDescription('關閉臨時包廂（已經開的包廂照樣會在沒人時消失）'))
    .addSubcommand((s) => s.setName('status').setDescription('查看目前設定')),

  new SlashCommandBuilder()
    .setName('room')
    .setDescription('吩咐漢娜整理你的包廂（要在自己的包廂裡用）')
    .addSubcommand((s) =>
      s
        .setName('rename')
        .setDescription('幫包廂改名')
        .addStringOption((o) =>
          o.setName('名稱').setDescription('新的包廂名稱').setRequired(true).setMaxLength(80)
        )
    )
    .addSubcommand((s) =>
      s
        .setName('limit')
        .setDescription('設定包廂人數上限')
        .addIntegerOption((o) =>
          o.setName('人數').setDescription('0 = 不限人數').setRequired(true).setMinValue(0).setMaxValue(99)
        )
    )
    .addSubcommand((s) => s.setName('lock').setDescription('上鎖：只有現在在裡面的人能進出'))
    .addSubcommand((s) => s.setName('unlock').setDescription('解鎖：大家都能進來'))
    .addSubcommand((s) =>
      s
        .setName('kick')
        .setDescription('把某人請出包廂（之後也進不來）')
        .addUserOption((o) => o.setName('成員').setDescription('要請出去的人').setRequired(true))
    ),
];

async function registerCommands() {
  try {
    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
    await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), {
      body: commands.map((c) => c.toJSON()),
    });
    console.log('已註冊斜線指令：/hanna-setup /room');
  } catch (err) {
    console.error('註冊指令失敗：', err.message);
  }
}

async function respond(interaction, content) {
  try {
    if (interaction.deferred) await interaction.editReply({ content, allowedMentions: { parse: [] } });
    else await interaction.reply({ content, flags: EPHEMERAL, allowedMentions: { parse: [] } });
  } catch (err) {
    console.error(`回覆 /${interaction.commandName} 失敗：`, err.code || err.message);
  }
}

async function handleSetup(interaction) {
  const guild = interaction.guild;
  const sub = interaction.options.getSubcommand();

  if (sub === 'off') {
    setGuildConfig(guild.id, { lobbyChannelId: null, categoryId: null });
    return respond(interaction, '臨時包廂關閉了。……本小姐也需要休息。');
  }
  if (sub === 'status') {
    const gc = getGuildConfig(guild.id);
    const open = rooms.allRooms().filter(([, r]) => r.guildId === guild.id).length;
    return respond(
      interaction,
      [
        `**入口頻道**：${gc.lobbyChannelId ? `<#${gc.lobbyChannelId}>` : '（沒設定，功能關閉中）'}`,
        `**包廂開在**：${gc.categoryId ? `<#${gc.categoryId}>` : '跟入口頻道同一個分類'}`,
        `**目前開著的包廂**：${open} 間`,
      ].join('\n')
    );
  }

  // set
  const lobby = interaction.options.getChannel('入口頻道', true);
  const category = interaction.options.getChannel('分類');
  const me = guild.members.me ?? (await guild.members.fetchMe());
  const missing = [
    [P.ManageChannels, '管理頻道'],
    [P.MoveMembers, '移動成員'],
    [P.ManageRoles, '管理身分組（設定包廂權限、上鎖用）'],
  ]
    .filter(([flag]) => !me.permissions.has(flag))
    .map(([, name]) => name);

  setGuildConfig(guild.id, { lobbyChannelId: lobby.id, categoryId: category?.id ?? null });
  const warn = missing.length
    ? `\n⚠️ 不過本小姐少了這些權限，包廂會開不起來：${missing.join('、')}`
    : '';
  return respond(
    interaction,
    `設定好了。加入 ${lobby} 的人，本小姐會為他準備專屬包廂。${warn}`
  );
}

async function handleRoom(interaction) {
  const member = interaction.member;
  const channelId = member.voice?.channelId;
  const room = channelId ? rooms.getRoom(channelId) : null;
  if (!room) return respond(interaction, L.notInRoom);
  if (room.ownerId !== member.id) {
    return respond(interaction, fill(L.notOwner, { owner: `<@${room.ownerId}>` }));
  }

  const channel = await interaction.guild.channels.fetch(channelId);
  const sub = interaction.options.getSubcommand();
  const everyoneId = interaction.guild.roles.everyone.id;

  if (sub === 'rename') {
    const name = interaction.options.getString('名稱', true);
    await interaction.deferReply({ flags: EPHEMERAL });
    // Discord 規定同一頻道 10 分鐘最多改名 2 次；超過時 discord.js 會排隊等，
    // 這裡最多等 5 秒，等不到就先告訴對方「之後會生效」
    const done = channel.setName(name, '包廂主人改名').then(() => 'ok', () => 'fail');
    const result = await Promise.race([done, new Promise((r) => setTimeout(() => r('wait'), 5000))]);
    if (result === 'ok') return respond(interaction, fill(L.renamed, { name }));
    if (result === 'wait') return respond(interaction, `${L.renameFailed}\n（已經排隊了，時間到會自動改好。）`);
    return respond(interaction, L.renameFailed);
  }

  if (sub === 'limit') {
    const n = interaction.options.getInteger('人數', true);
    await channel.setUserLimit(n, '包廂主人設定人數');
    return respond(interaction, n === 0 ? L.unlimited : fill(L.limited, { n }));
  }

  if (sub === 'lock') {
    if (!room.locked) {
      // 記住上鎖前 @everyone 的「連接」權限，解鎖時恢復原狀
      const prev = channel.permissionOverwrites.cache.get(everyoneId);
      const prevConnect = prev?.deny.has(P.Connect) ? false : prev?.allow.has(P.Connect) ? true : null;
      rooms.updateRoom(channel.id, { locked: true, lockedPrev: prevConnect });
    }
    for (const m of humans(channel).values()) {
      await channel.permissionOverwrites.edit(m.id, { Connect: true });
    }
    await channel.permissionOverwrites.edit(everyoneId, { Connect: false });
    return respond(interaction, L.locked);
  }

  if (sub === 'unlock') {
    await channel.permissionOverwrites.edit(everyoneId, { Connect: room.lockedPrev ?? null });
    rooms.updateRoom(channel.id, { locked: false, lockedPrev: null });
    return respond(interaction, L.unlocked);
  }

  if (sub === 'kick') {
    const target = interaction.options.getMember('成員');
    if (!target) return respond(interaction, fill(L.kickNotHere, { user: '那個人' }));
    if (target.id === member.id) return respond(interaction, L.kickSelf);
    if (target.voice?.channelId !== channel.id) {
      return respond(interaction, fill(L.kickNotHere, { user: `<@${target.id}>` }));
    }
    await channel.permissionOverwrites.edit(target.id, { Connect: false });
    await target.voice.disconnect('包廂主人請出');
    return respond(interaction, fill(L.kicked, { user: `<@${target.id}>` }));
  }
}

async function onInteraction(interaction) {
  if (!interaction.isChatInputCommand()) return;
  if (!['hanna-setup', 'room'].includes(interaction.commandName)) return;
  if (!interaction.inGuild()) return respond(interaction, '在伺服器裡才能用。');
  if (
    interaction.commandName === 'hanna-setup' &&
    !interaction.memberPermissions?.has(P.ManageGuild)
  ) {
    return respond(interaction, '這是給管理員的。……你不是吧？');
  }
  try {
    if (interaction.commandName === 'hanna-setup') await handleSetup(interaction);
    else await handleRoom(interaction);
  } catch (err) {
    console.error(`/${interaction.commandName} 失敗：`, err);
    await respond(interaction, '……出了點狀況。本小姐沒有慌，你再試一次。');
  }
}

// --- 事件綁定 -----------------------------------------------------------------

client.on('voiceStateUpdate', (oldState, newState) => {
  onVoiceUpdate(oldState, newState).catch((err) => console.error('處理語音狀態失敗：', err));
});

client.on('channelDelete', (channel) => {
  if (rooms.getRoom(channel.id)) rooms.deleteRoom(channel.id);
});

client.on('interactionCreate', (interaction) => {
  onInteraction(interaction).catch((err) => console.error('處理互動失敗：', err));
});

// --- 魔女聊天（只在開放的伺服器、被 @ 或被回覆時）------------------------------
client.on('messageCreate', (message) => {
  chat.handle(message);
});

client.once('clientReady', async () => {
  console.log(`遠野ハンナ 已登入：${client.user.tag}`);
  applyPresence();
  await registerCommands();
  await sweepRooms().catch((err) => console.error('清理舊包廂失敗：', err.message));
});

client.on('error', (err) => console.error('Discord client 錯誤：', err));
process.on('unhandledRejection', (err) => console.error('未處理的 Promise 錯誤：', err));

if (require.main === module) {
  client.login(process.env.DISCORD_TOKEN);
}

module.exports = { client, commands, onVoiceUpdate, onInteraction, sweepRooms };
