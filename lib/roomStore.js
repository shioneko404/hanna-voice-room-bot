'use strict';

// 記住哪些語音頻道是漢娜開的包廂（data/rooms.json）：
//   { [channelId]: { guildId, ownerId, createdAt, lockedPrev? } }
// 重開機後靠這份清單把「沒人的舊包廂」收掉，也避免誤刪一般頻道
// ——只有在這份清單裡的頻道，漢娜才會去刪。

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'rooms.json');

let rooms = load();

function load() {
  if (!fs.existsSync(FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (err) {
    const backup = `${FILE}.corrupt-${Date.now()}`;
    fs.renameSync(FILE, backup);
    console.error(`rooms.json 讀取失敗（${err.message}），已改名保留為 ${backup}`);
    return {};
  }
}

function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rooms, null, 2));
  fs.renameSync(tmp, FILE);
}

const getRoom = (channelId) => rooms[channelId] || null;
const allRooms = () => Object.entries(rooms);

function setRoom(channelId, record) {
  rooms[channelId] = record;
  save();
}

function updateRoom(channelId, patch) {
  if (!rooms[channelId]) return;
  rooms[channelId] = { ...rooms[channelId], ...patch };
  save();
}

function deleteRoom(channelId) {
  if (!rooms[channelId]) return;
  delete rooms[channelId];
  save();
}

function findRoomByOwner(guildId, ownerId) {
  const hit = allRooms().find(([, r]) => r.guildId === guildId && r.ownerId === ownerId);
  return hit ? hit[0] : null;
}

module.exports = { getRoom, allRooms, setRoom, updateRoom, deleteRoom, findRoomByOwner };
