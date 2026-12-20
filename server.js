/**
 * 电商视觉接单流程系统 - 局域网服务端版
 * 零依赖：仅需 Node.js，无需 npm install
 * 启动：node server.js  或双击 start.bat
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const zlib = require("zlib");
const { execFile } = require("child_process");

/* ================= 配置 ================= */
// ┌──────────────────────────────────────────────────────────────┐
// │ 测试模式开关（开发期用）                                        │
// │ true  = 超级管理员可「切换成任意账号」查看对方界面，便于单机验收    │
// │ false = 关闭该能力（正式上线改为 false，或把这一行注释掉）          │
// │ 相关代码标记为 [TEST]，注释/删除本行不会影响其他功能              │
// └──────────────────────────────────────────────────────────────┘
const TEST_MODE = false;

const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const PUBLIC_DIR = path.join(ROOT, "public");
const DB_FILE = path.join(DATA_DIR, "db.json");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const UPLOAD_DIR = path.join(ROOT, "uploads");
const WORK_FILE = path.join(DATA_DIR, "work.json");
// 回收站：人员删除的工单/工作记录/附件先移到这里，保留期内可还原
const TRASH_DIR = path.join(DATA_DIR, "trash");
const TRASH_INDEX = path.join(TRASH_DIR, "index.json");
const TRASH_FILES = path.join(TRASH_DIR, "files");
const DEFAULT_TRASH_RETENTION = 30; // 默认保留 30 天
const MAX_UPLOAD = 100 * 1024 * 1024; // 单文件 100MB（psd 等源文件较大）
// 图片可直接缩略图；其余工作格式显示文件图标
const IMG_EXT = { ".png":1, ".jpg":1, ".jpeg":1, ".gif":1, ".webp":1, ".bmp":1 };
const ALLOW_EXT = Object.assign({}, IMG_EXT, {
  ".psd":1, ".ai":1, ".blend":1,
  ".doc":1, ".docx":1, ".xls":1, ".xlsx":1, ".ppt":1, ".pptx":1, ".pdf":1, ".txt":1,
  ".zip":1, ".rar":1, ".7z":1,
  ".mp4":1, ".webm":1, ".mov":1,
});
const SESSION_TTL = 12 * 3600 * 1000; // 12h
const REMEMBER_TTL = 30 * 24 * 3600 * 1000; // 自动登录 30 天
const REMEMBER_FILE = path.join(DATA_DIR, "remember.json");
// 绩效文件的上一份「已验证可用」副本：损坏自愈的第一优先级来源
const WORK_PREV_FILE = path.join(DATA_DIR, "work.prev.json");
// 数据管理：清理一律「移入归档」，不直接删除，可一键还原
const CLEANUP_ARCHIVE_DIR = path.join(ROOT, "_cleanup_archive");
// 上传文件保留期：未被引用的附件默认只清理超过该天数的文件，避免误伤刚上传未挂单的资料
const ORPHAN_GRACE_DAYS = 30;

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(CLEANUP_ARCHIVE_DIR)) fs.mkdirSync(CLEANUP_ARCHIVE_DIR, { recursive: true });
if (!fs.existsSync(TRASH_DIR)) fs.mkdirSync(TRASH_DIR, { recursive: true });
if (!fs.existsSync(TRASH_FILES)) fs.mkdirSync(TRASH_FILES, { recursive: true });

/* ================= 工具 ================= */
function fmtDT(d) {
  const t = d ? new Date(d) : new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
}
function fmtDay() {
  const t = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}`;
}
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

/* ================= 零依赖 ZIP 归档（用于 xlsx / 图片打包） ================= */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
// files: [{ name:路径, data:Buffer|string }]，返回 ZIP Buffer
function makeZip(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data);
    const comp = zlib.deflateRawSync(data, { level: 6 });
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);   // UTF-8 文件名
    lh.writeUInt16LE(8, 8);       // deflate
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    parts.push(lh, nameBuf, comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12); cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30); cd.writeUInt16LE(0, 32); cd.writeUInt16LE(0, 34); cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBuf]));
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

/* ================= 零依赖 XLSX 生成（OOXML，inlineStr，带样式） ================= */
const XLSX_STYLE = {
  TITLE:1, SUB:2, HEAD_BLUE:3, HEAD_GREEN:4,
  CELL:5, CELL_LEFT:6, SUM:7, AVG:8, SUM_GREEN:9,
};
function xmlEsc(s){
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
    .replace(/"/g,"&quot;").replace(/'/g,"&#39;");
}
function colLetter(idx){ // 0-based
  let s="";
  idx++;
  while(idx>0){ const m=(idx-1)%26; s=String.fromCharCode(65+m)+s; idx=Math.floor((idx-1)/26); }
  return s;
}
const XLSX_STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="6">
<font><sz val="11"/><name val="Calibri"/></font>
<font><b/><sz val="16"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
<font><sz val="10"/><color rgb="FF808080"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><color rgb="FF1F3864"/><name val="Calibri"/></font>
<font><sz val="11"/><color rgb="FF333333"/><name val="Calibri"/></font>
</fonts>
<fills count="8">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF1F4E79"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF4472C4"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF70AD47"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFD9E1F2"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFEDEDED"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFE2EFDA"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="2">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border>
<left style="thin"><color rgb="FFBFBFBF"/></left>
<right style="thin"><color rgb="FFBFBFBF"/></right>
<top style="thin"><color rgb="FFBFBFBF"/></top>
<bottom style="thin"><color rgb="FFBFBFBF"/></bottom>
</border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="10">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="5" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="5" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
<xf numFmtId="0" fontId="4" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="5" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="4" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function sheetCellXml(ref, cell){
  const c = (cell && typeof cell==="object" && !Array.isArray(cell)) ? cell : { v:cell };
  const sAttr = c.s ? ` s="${c.s}"` : "";
  const v = c.v;
  if(typeof v==="number" && Number.isFinite(v)){
    return `<c r="${ref}"${sAttr}><v>${v}</v></c>`;
  }
  return `<c r="${ref}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v==null?"":v)}</t></is></c>`;
}
function worksheetXml(sheet){
  const rowsXml = sheet.rows.map((cells, ri)=>{
    const r = ri+1;
    const cellsXml = cells.map((cell, ci)=>sheetCellXml(colLetter(ci)+r, cell)).join("");
    return `<row r="${r}">${cellsXml}</row>`;
  }).join("");
  let mergeXml="";
  if(sheet.merges && sheet.merges.length){
    mergeXml = `<mergeCells count="${sheet.merges.length}">`
      + sheet.merges.map(m=>`<mergeCell ref="${m}"/>`).join("") + `</mergeCells>`;
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetData>${rowsXml}</sheetData>${mergeXml}</worksheet>`;
}
// sheets: [{ name, rows:[[cell]], merges:["A1:F1"] }]，返回 xlsx Buffer
function buildXlsx(sheets){
  const files = [
    { name:"[Content_Types].xml", data:`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
${sheets.map((s,i)=>`<Override PartName="/xl/worksheets/sheet${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>` },
    { name:"_rels/.rels", data:`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>` },
    { name:"xl/workbook.xml", data:`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${sheets.map((s,i)=>`<sheet name="${xmlEsc(s.name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join("")}</sheets>
</workbook>` },
    { name:"xl/_rels/workbook.xml.rels", data:`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheets.map((s,i)=>`<Relationship Id="rId${i+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i+1}.xml"/>`).join("")}
<Relationship Id="rId${sheets.length+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>` },
    { name:"xl/styles.xml", data:XLSX_STYLES_XML },
  ];
  sheets.forEach((s,i)=>files.push({ name:`xl/worksheets/sheet${i+1}.xml`, data:worksheetXml(s) }));
  return makeZip(files);
}
function day(offset) {
  return new Date(Date.now() + offset * 86400000).toISOString();
}
function hoursBetween(a, b) {
  return Math.round(((new Date(b) - new Date(a)) / 3600000) * 10) / 10;
}
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

/* ================= 存储 ================= */
let DB = null;
let USERS = null;

function atomicWrite(file, data) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, file);
}
function saveDB() {
  DB.rev = (DB.rev || 0) + 1;
  DB.updatedAt = new Date().toISOString();
  atomicWrite(DB_FILE, DB);
}
function saveUsers() {
  atomicWrite(USERS_FILE, USERS);
}

/* ================= 工作绩效数据 ================= */
// 平面组（sheji）评分模板：单张分值小，按月目标 1200
function defaultShejiRules() {
  const mk = (level, name, score, minutes) => ({ id: uid(), level, name, score, minutes, targetQty: 0 });
  return {
    dailyTarget: 60, monthTarget: 1200,
    levels: [
      mk("困难", "核心全案/复杂KV首图", 50, 480),
      mk("困难", "整套详情页设计", 40, 360),
      mk("复杂", "精修主图/复杂海报", 30, 240),
      mk("复杂", "复杂主图/活动页", 25, 200),
      mk("正常", "普通主图/辅图", 20, 150),
      mk("正常", "SKU图/套版设计", 15, 100),
      mk("简单", "简单排版/文案图", 10, 60),
      mk("简单", "换图改字/抠图", 5, 30),
      mk("简单", "简单切图/调色", 3, 20),
      mk("其它", "其它工作折算", 15, 90),
    ],
  };
}
function defaultScoreRules() {
  const mk = (level, name, score, minutes) => ({ id: uid(), level, name, score, minutes, targetQty: 0 });
  const jianmo = {
    dailyTarget: 80, monthTarget: 1440,
    levels: [
      mk("困难", "困难模拟场景/复杂海报KV图", 160, 960),
      mk("困难", "困难动态场景", 120, 720),
      mk("复杂", "复杂产品+复杂场景（飞机杯、阳具、水剂等/KV首图）", 80, 480),
      mk("复杂", "复杂产品+一般场景", 60, 360),
      mk("复杂", "复杂产品+普通场景", 50, 300),
      mk("复杂", "复杂场景/一般动态场景", 40, 240),
      mk("正常", "中等场景（产品+水/人体/丰富搭配）", 35, 210),
      mk("正常", "普通场景（产品+布料/雕刻/肢体/一般搭配）", 25, 150),
      mk("正常", "极简场景（地板/简单几何体）", 15, 90),
      mk("简单", "复杂产品纯底图", 20, 120),
      mk("简单", "白底图", 10, 60),
      mk("简单", "换贴图/换色", 5, 30),
      mk("产品建模", "产品建模（复杂）", 80, 480),
      mk("产品建模", "产品建模（一般）", 40, 240),
      mk("产品建模", "产品建模（简单）", 20, 120),
      mk("其它", "其它工作折算", 80, 480),
    ],
  };
  return {
    version: 2, updatedAt: new Date().toISOString(),
    roles: { jianmo, sheji: defaultShejiRules() },
  };
}
let WORK = { scoreRules: defaultScoreRules(), items: [] };
// 绩效文件健康状态：会随 /api/state 下发给前端「数据管理」页展示
let WORK_HEALTH = { status: "ok", at: null, source: "work.json", message: "", quarantined: null };

/* ---- 结构校验：解析成功但结构被同步盘写坏，也算损坏 ---- */
function normalizeWorkShape(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("顶层不是对象");
  if (raw.items !== undefined && !Array.isArray(raw.items)) throw new Error("items 不是数组");
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  const out = {
    scoreRules: isObj(raw.scoreRules) ? JSON.parse(JSON.stringify(raw.scoreRules)) : defaultScoreRules(),
    items: Array.isArray(raw.items) ? raw.items : [],
    attendance: isObj(raw.attendance) ? raw.attendance : {},
    bonuses: Array.isArray(raw.bonuses) ? raw.bonuses : [],
    monthLocks: isObj(raw.monthLocks) ? raw.monthLocks : {},
    analyticsSnapshots: isObj(raw.analyticsSnapshots) ? raw.analyticsSnapshots : {},
  };
  // 保留未知字段，避免以后加字段时被静默丢弃
  for (const k of Object.keys(raw)) if (!(k in out)) out[k] = raw[k];
  const fresh = defaultScoreRules();
  if (!isObj(out.scoreRules.roles)) out.scoreRules.roles = fresh.roles;
  if (!isObj(out.scoreRules.roles.jianmo) || !Array.isArray(out.scoreRules.roles.jianmo.levels))
    out.scoreRules.roles.jianmo = fresh.roles.jianmo;
  if (!isObj(out.scoreRules.roles.sheji) || !Array.isArray(out.scoreRules.roles.sheji.levels))
    out.scoreRules.roles.sheji = defaultShejiRules();
  return out;
}
function readWorkCandidate(fp) {
  try {
    if (!fs.existsSync(fp)) return null;
    return normalizeWorkShape(JSON.parse(fs.readFileSync(fp, "utf8")));
  } catch (e) { return null; }
}
/* ---- 写入保护：临时文件先校验再原子替换，并滚动保留上一份可用副本 ---- */
function saveWork() {
  const tmp = WORK_FILE + ".tmp";
  const json = JSON.stringify(WORK, null, 2);
  fs.writeFileSync(tmp, json, "utf8");
  JSON.parse(fs.readFileSync(tmp, "utf8")); // 序列化异常绝不落到正式文件
  if (fs.existsSync(WORK_FILE)) {
    try {
      JSON.parse(fs.readFileSync(WORK_FILE, "utf8"));
      fs.copyFileSync(WORK_FILE, WORK_PREV_FILE);
    } catch (e) { /* 磁盘文件已损坏，不覆盖上一份好副本 */ }
  }
  fs.renameSync(tmp, WORK_FILE);
}
/* ---- 损坏自动恢复：work.json → work.prev.json → 备份 work-*.json → work*.bak → 重建 ---- */
function loadWork() {
  let raw = null, source = "work.json", quarantined = null;
  if (fs.existsSync(WORK_FILE)) {
    try {
      raw = normalizeWorkShape(JSON.parse(fs.readFileSync(WORK_FILE, "utf8")));
    } catch (e) {
      const q = WORK_FILE + ".corrupt-" + Date.now();
      try { fs.renameSync(WORK_FILE, q); } catch (e2) {}
      quarantined = path.basename(q);
      console.error("[work] 绩效文件损坏，已隔离为 " + quarantined + "：" + e.message);
    }
  }
  if (!raw) {
    const candidates = [WORK_PREV_FILE];
    try {
      fs.readdirSync(BACKUP_DIR).filter((f) => /^work-.*\.json$/.test(f)).sort().reverse()
        .forEach((f) => candidates.push(path.join(BACKUP_DIR, f)));
    } catch (e) {}
    try {
      fs.readdirSync(DATA_DIR).filter((f) => /^work.*\.bak/i.test(f))
        .map((f) => ({ f, mt: fs.statSync(path.join(DATA_DIR, f)).mtimeMs }))
        .sort((a, b) => b.mt - a.mt)
        .forEach((x) => candidates.push(path.join(DATA_DIR, x.f)));
    } catch (e) {}
    const viable = [];
    for (const fp of candidates) {
      const ok = readWorkCandidate(fp);
      if (ok) viable.push({ fp, data: ok, items: (ok.items || []).length });
    }
    // 安全兜底：旧版本可能在绩效损坏时生成过「空数据」备份。
    // 若排在前面的候选是空占位，而后面存在有数据的历史副本，优先保住数据。
    const pick = viable.find((v) => v.items > 0) || viable[0];
    if (pick) { raw = pick.data; source = path.basename(pick.fp); }
  }
  if (!raw) { raw = normalizeWorkShape({}); source = "重建空白数据"; }
  const recovered = source !== "work.json";
  WORK = raw;
  // v1→v2：平面组改用独立模板（建模保留，避免旧 ruleId 失效）
  if (!WORK.scoreRules.version || WORK.scoreRules.version < 2) {
    WORK.scoreRules.roles.sheji = defaultShejiRules();
    WORK.scoreRules.version = 2;
    WORK.scoreRules.updatedAt = new Date().toISOString();
  }
  // 自愈：已选档位但分为0的历史条目，按档位ID跨模板补分
  let healed = 0;
  const allLevels = Object.values(WORK.scoreRules.roles || {}).flatMap((r) => r.levels || []);
  for (const it of WORK.items) {
    if (it.ruleId && !it.manual && !(+it.score > 0)) {
      const rk = allLevels.find((l) => l.id === it.ruleId);
      if (rk && +rk.score > 0) { it.score = rk.score; healed++; }
    }
  }
  // 卡槽压缩：真实数据导入曾产生 50+ 的稀疏 slotIndex，导致工作表右侧几十列、只读页只显示前 8 格。
  // 按「归属人 + 日期」保持原顺序，重排为连续的 0..n-1，不改动任何图片/分数/备注。
  let slotsHealed = 0;
  const slotGroups = new Map();
  for (const it of WORK.items) {
    const key = String(it.ownerId || "") + "|" + String(it.date || "").slice(0, 10);
    if (!slotGroups.has(key)) slotGroups.set(key, []);
    slotGroups.get(key).push(it);
  }
  for (const arr of slotGroups.values()) {
    arr.sort((a, b) => (Number(a.slotIndex) || 0) - (Number(b.slotIndex) || 0)
      || String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
    arr.forEach((it, i) => { if ((Number(it.slotIndex) || 0) !== i) { it.slotIndex = i; slotsHealed++; } });
  }
  if (slotsHealed) WORK.slotSchemaVersion = 1;
  if (recovered || healed || slotsHealed || !fs.existsSync(WORK_FILE)) saveWork();
  if (slotsHealed) console.log(`[work] 卡槽已压缩为连续序号，调整 ${slotsHealed} 条工作记录`);
  WORK_HEALTH = {
    status: recovered ? "recovered" : "ok",
    at: new Date().toISOString(),
    source,
    quarantined,
    message: recovered
      ? `检测到绩效文件损坏或缺失，已从「${source}」自动恢复${healed ? `，并补分 ${healed} 条记录` : ""}。请核对最近绩效数据。`
      : (healed ? `已自动补齐 ${healed} 条绩效记录分值` : ""),
  };
  if (recovered && DB && Array.isArray(DB.auditLogs)) {
    console.warn("[work] 自动恢复完成，来源：" + source);
    try { audit("系统", "绩效数据自愈", `从 ${source} 恢复${quarantined ? "，坏文件 " + quarantined : ""}`); saveDB(); } catch (e) {}
  }
}
/* ---- 运行期巡检：同步盘/外部程序写坏 work.json 时，用内存中的正确副本回写 ---- */
function guardWorkFile() {
  try {
    if (!fs.existsSync(WORK_FILE)) { saveWork(); return; }
    JSON.parse(fs.readFileSync(WORK_FILE, "utf8"));
  } catch (e) {
    const q = WORK_FILE + ".corrupt-" + Date.now();
    try { fs.renameSync(WORK_FILE, q); } catch (e2) {}
    try { saveWork(); } catch (e3) { console.error("[work] 运行期回写失败:", e3.message); }
    WORK_HEALTH = {
      status: "recovered", at: new Date().toISOString(), source: "内存副本",
      quarantined: path.basename(q),
      message: "运行期检测到绩效文件被外部写坏，已用内存中的正确数据自动回写，请核对。",
    };
    console.warn("[work] 运行期检测并修复损坏的绩效文件");
    try { audit("系统", "绩效数据自愈", "运行期检测并回写 work.json"); saveDB(); } catch (e4) {}
  }
}
setInterval(guardWorkFile, 5 * 60 * 1000);
// 某角色的评分档位
function ruleLevels(roleKey) {
  const r = WORK.scoreRules.roles[roleKey] || WORK.scoreRules.roles.jianmo;
  return r.levels;
}
function roleKeyOf(user) {
  // 与前端 roleKeyOf 同口径：含建模→建模模板，其余（含管理员/运营等）→平面模板
  const rid = (user && user.roleId) || ""; const rn = (user && (user.roleName || user.role)) || "";
  return rid.includes("jianmo") || rn.includes("建模") ? "jianmo" : "sheji";
}
// 成员归属：建模组/建模角色 → 渲染(render)，平面组/设计角色 → 设计(design)
function memberKind(m) {
  if (!m) return "design";
  if (m.team === "建模组") return "render";
  if (m.team === "平面组") return "design";
  return /建模|渲染/.test(m.role || "") ? "render" : "design";
}
// 记录需求者历史（按账号独立、去重置顶、最近在前）
function rememberRequester(userId, name) {
  const nm = String(name || "").trim();
  if (!nm) return;
  DB.requesterHistory = DB.requesterHistory || {};
  const arr = DB.requesterHistory[userId] || [];
  DB.requesterHistory[userId] = [nm, ...arr.filter((x) => x !== nm)].slice(0, 50);
}
// 仅下发当前账号自己的需求者历史，做到账号隔离
function requesterHistoryFor(user) {
  return { [user.id]: (DB.requesterHistory || {})[user.id] || [] };
}
// 新建工单表单：按账号记忆上次填写（项目组/设计类型/优先级/张数/备注），仅下发本人
function rememberNewOrderForm(userId, payload) {
  DB.newOrderForm = DB.newOrderForm || {};
  DB.newOrderForm[userId] = {
    projectGroup: String(payload.projectGroup || "").slice(0, 50),
    designType: String(payload.designType || "").slice(0, 30),
    priority: String(payload.priority || "").slice(0, 30),
    sheetCount: Math.min(999, Math.max(1, Math.floor(Number(payload.sheetCount) || 1))),
    remark: String(payload.remark || "").slice(0, 100),
  };
}
function newOrderFormFor(user) {
  return { [user.id]: (DB.newOrderForm || {})[user.id] || null };
}
// 仅下发当前账号自己的界面偏好（筛选/排序/每页条数/列显隐/表格缩放），跨设备记忆
function prefsFor(user) {
  return (DB.userPrefs || {})[user.id] || null;
}
// 规范化前端提交的绩效模板：仅保留 jianmo/sheji，复用旧档位 id（保护历史 ruleId 关联）
function normalizeScoreRules(incoming) {
  const old = WORK.scoreRules || { roles: {} };
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const out = { version: old.version || 2, updatedAt: new Date().toISOString(), roles: {} };
  ["jianmo", "sheji"].forEach((key) => {
    const oldRole = (old.roles && old.roles[key]) || { levels: [] };
    const oldIds = new Set((oldRole.levels || []).map((l) => l.id));
    const src = (incoming && incoming.roles && incoming.roles[key]) || {};
    const levels = (Array.isArray(src.levels) ? src.levels : []).map((l) => {
      const id = l && l.id && oldIds.has(l.id) ? l.id : uid();
      return {
        id,
        level: String((l && l.level) || "").trim() || "其它",
        name: String((l && l.name) || "").trim(),
        score: num(l && l.score, 0),
        minutes: num(l && l.minutes, 0),
        targetQty: num(l && l.targetQty, 0),
      };
    }).filter((l) => l.name);
    out.roles[key] = {
      dailyTarget: num(src.dailyTarget, oldRole.dailyTarget || 0),
      monthTarget: num(src.monthTarget, oldRole.monthTarget || 0),
      levels,
    };
  });
  return out;
}

/* ================= 权限模型 ================= */
// 三组权限 key：pages(可见页面) / actions(业务操作) / admin(管理操作)
// 扁平引用格式 "组.key"，如 "admin.user_add"；不带点的 key 在 actions 里查。
const PAGE_DEFS = ["workbench", "orders", "neworder", "analytics", "team", "dispatch", "logs", "perms", "accounts", "roles", "notices", "fields", "datamgr", "publicwork", "hall", "teamimg", "mgmtstats", "scoretpl"];
// 4 状态流程的业务动作：下单 → 派平面 → 建模? → 派建模 → 完成
const ACTION_DEFS = ["create","dispatch","start","model","assignmodel","submit","review_render","review_design","change","reassign"];
// 旧流程动作 → 新流程动作（迁移用，跑一次即生效）
const OLD_ACTION_KEYS = ["accept","return","take","suspend","review","check","close"];
const ACTION_KEY_MIGRATE = {
  create:"create", accept:"dispatch", return:"dispatch", take:"submit",
  submit:"submit", suspend:"submit", model:"model", review:"review_design",
  check:"review_design", close:"submit", change:"change", reassign:"reassign",
};
function migrateActionPerms(oldActions) {
  const next = {};
  ACTION_DEFS.forEach((k) => (next[k] = false));
  Object.keys(oldActions || {}).forEach((k) => {
    if (!oldActions[k]) return;
    const to = ACTION_KEY_MIGRATE[k];
    if (to) next[to] = true;
  });
  // 原来能「建模子单」的人，现在可以派建模单
  if (oldActions && oldActions.model) next.assignmodel = true;
  // 旧审核/检查人，渲染与设计两个审核环节都可审
  if (oldActions && (oldActions.review || oldActions.check)) next.review_render = true;
  return next;
}
function needsActionMigrate(actions) {
  return !!actions && OLD_ACTION_KEYS.some((k) => actions[k] !== undefined);
}
// 旧工单状态 → 新状态
const STATUS_MIGRATE = {
  "待受理": "待接单", "待接单": "待接单", "已退回": "待接单",
  "制作中": "设计中", "返工中": "设计中", "已挂起": "设计中", "待内审": "设计中",
  "建模中": "渲染中",
  "渲染待审": "待设计", "设计待审": "已完成",
  "待验收": "已完成", "已交付": "已完成", "已关闭": "已完成",
};
const NEW_STATUSES = ["待接单", "待设计", "设计中", "待渲染", "渲染中", "已完成"];
const ADMIN_DEFS = ["users","user_add","user_edit","user_del","roles","grant","notice","settings","data","backup","adjustlog","daily","monthlock","order_ops"];
const PERM_GROUPS = ["pages", "actions", "admin"];
const DEFAULT_SHOULD_DAYS = 22;                 // 未设置时的当月应工作天数兜底

/* ============================================================
   菜单展示配置（纯表现层，与功能权限完全隔离）
   ──────────────────────────────────────────────────────────────
   · 这里只保存「分类顺序 / 菜单顺序 / 是否显示 / 默认推荐常用」。
   · 不含任何 pages/actions/admin 权限标记，也不参与 effectivePerms 计算。
   · 隐藏菜单 = 侧边栏不渲染，页面权限判断、/api/state 数据过滤、各业务接口
     的服务端鉴权全部保持原样，个人无法通过改前端配置获得额外权限。
   · 全局配置存 DB.menuConfig；个人收藏存 DB.userPrefs[用户id].menuFavs，
     两者物理隔离，管理员保存全局配置不会触碰任何人的个人收藏。
   ============================================================ */
// 与前端 MENU_REGISTRY 一一对应；workbench 为顶部固定入口，不参与分组
const MENU_IDS = [
  "workbench",
  "orders", "neworder", "analytics", "dispatch",
  "mywork", "logs",
  "publicwork", "teamimg", "hall", "team",
  "scoretpl", "mgmtstats",
  "perms", "daily", "fields", "notices", "menumgr",
  "accounts", "roles",
  "databackup", "datatrash", "datastorage",
  "feedback",
];
const MENU_PINNED = "workbench";
const MENU_DEFAULT_GROUPS = [
  { id: "g_order",   label: "工单管理",   icon: "order",          items: ["orders", "neworder", "analytics", "dispatch"] },
  { id: "g_work",    label: "工作数据",   icon: "report",         items: ["mywork", "logs"] },
  { id: "g_team",    label: "团队管理",   icon: "team",           items: ["publicwork", "teamimg", "hall", "team"] },
  { id: "g_perf",    label: "绩效管理",   icon: "stats",          items: ["scoretpl", "mgmtstats"] },
  { id: "g_sys",     label: "系统设置",   icon: "settings",       items: ["perms", "daily", "fields", "notices", "menumgr", "feedback"] },
  { id: "g_account", label: "账号与组织", icon: "user",           items: ["accounts", "roles"] },
  { id: "g_data",    label: "数据管理",   icon: "folder",         items: ["databackup", "datatrash", "datastorage"] },
];
const MENU_DEFAULT_RECOMMENDED = ["orders", "neworder", "mywork", "analytics", "dispatch", "publicwork"];
const MENU_DEFAULT_GROUP_IDS = new Set(MENU_DEFAULT_GROUPS.map((g) => g.id));
const MENU_ID_SET = new Set(MENU_IDS);
const MENU_GROUPABLE_IDS = MENU_IDS.filter((id) => id !== MENU_PINNED);
function defaultMenuConfig() {
  return {
    version: 1,
    groups: MENU_DEFAULT_GROUPS.map((g) => ({ id: g.id, label: g.label, icon: g.icon, custom: false, items: g.items.slice() })),
    hidden: [],
    recommended: MENU_DEFAULT_RECOMMENDED.slice(),
    updatedAt: null,
    updatedBy: "",
  };
}
function cleanMenuLabel(v, fallback) {
  const s = String(v == null ? "" : v).replace(/[\r\n\t<>]/g, "").trim().slice(0, 12);
  return s || fallback;
}
/* 任何异常配置都会被修复或整体回退到默认，保证侧边栏永远可用、菜单永不丢失 */
function normalizeMenuConfig(raw) {
  const fallback = defaultMenuConfig();
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      !Array.isArray(raw.groups) || !raw.groups.length || raw.groups.length > 20) {
    return { config: fallback, repaired: true };
  }
  const seen = new Set(), groups = [];
  for (const g of raw.groups) {
    if (!g || typeof g !== "object") continue;
    const id = String(g.id || "");
    const isDefault = MENU_DEFAULT_GROUP_IDS.has(id);
    const isCustom = /^custom_[a-z0-9_]{1,30}$/.test(id);
    if (!isDefault && !isCustom) continue;
    if (groups.some((x) => x.id === id)) continue;
    const def = isDefault ? MENU_DEFAULT_GROUPS.find((x) => x.id === id) : null;
    const items = [];
    for (const it of (Array.isArray(g.items) ? g.items : [])) {
      const k = String(it || "");
      if (!MENU_ID_SET.has(k) || k === MENU_PINNED || seen.has(k)) continue;
      seen.add(k); items.push(k);
      if (items.length >= 40) break;
    }
    groups.push({
      id, label: cleanMenuLabel(g.label, def ? def.label : "自定义分组"),
      icon: def ? def.icon : "folder", custom: !isDefault, items,
    });
  }
  // 补齐所有内置分类，以及任何被配置遗漏的菜单（绝不允许菜单丢失）
  for (const def of MENU_DEFAULT_GROUPS) {
    let g = groups.find((x) => x.id === def.id);
    if (!g) { g = { id: def.id, label: def.label, icon: def.icon, custom: false, items: [] }; groups.push(g); }
    for (const k of def.items) {
      if (!seen.has(k)) { seen.add(k); g.items.push(k); }
    }
  }
  for (const k of MENU_GROUPABLE_IDS) {
    if (seen.has(k)) continue;
    const def = MENU_DEFAULT_GROUPS.find((x) => x.items.includes(k)) || MENU_DEFAULT_GROUPS[0];
    const g = groups.find((x) => x.id === def.id);
    if (g) { seen.add(k); g.items.push(k); }
  }
  const uniq = (arr, cap) => {
    const out = [], s = new Set();
    for (const x of (Array.isArray(arr) ? arr : [])) {
      const k = String(x || "");
      if (!MENU_ID_SET.has(k) || s.has(k)) continue;
      s.add(k); out.push(k);
      if (out.length >= cap) break;
    }
    return out;
  };
  return {
    config: {
      version: 1,
      groups,
      hidden: uniq(raw.hidden, MENU_IDS.length),
      recommended: uniq(raw.recommended, 12),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt.slice(0, 40) : null,
      updatedBy: typeof raw.updatedBy === "string" ? raw.updatedBy.slice(0, 20) : "",
    },
    repaired: false,
  };
}
function menuConfigFor() {
  try { return normalizeMenuConfig(DB && DB.menuConfig).config; }
  catch (e) { return defaultMenuConfig(); }
}
function canEditMenuConfig(user) {
  return isSuperUser(user) || can(user, "admin.settings") || can(user, "admin.data") || can(user, "admin.backup");
}

function emptyPerms() {
  const p = {};
  PERM_GROUPS.forEach((g) => (p[g] = {}));
  PAGE_DEFS.forEach((k) => (p.pages[k] = false));
  ACTION_DEFS.forEach((k) => (p.actions[k] = false));
  ADMIN_DEFS.forEach((k) => (p.admin[k] = false));
  return p;
}
function permsFrom(pages, actions, admin) {
  const p = emptyPerms();
  (pages || []).forEach((k) => (p.pages[k] = true));
  (actions || []).forEach((k) => (p.actions[k] = true));
  (admin || []).forEach((k) => (p.admin[k] = true));
  return p;
}
function allPerms() { return permsFrom(PAGE_DEFS, ACTION_DEFS, ADMIN_DEFS); }
function clonePerms(p) {
  const out = {};
  PERM_GROUPS.forEach((g) => (out[g] = Object.assign({}, (p && p[g]) || {})));
  return out;
}
function grantedKeys(perms) {
  const s = new Set();
  PERM_GROUPS.forEach((g) => {
    const t = (perms && perms[g]) || {};
    Object.keys(t).forEach((k) => { if (t[k]) s.add(g + "." + k); });
  });
  return s;
}
function blankUserPerms() { return { pages: {}, actions: {}, admin: {} }; }
// 把权限表补齐到当前所有已定义的 key（缺省 = false），避免新增权限点后旧数据出现 undefined
function normalizePerms(p) {
  const out = emptyPerms();
  if (p) {
    PERM_GROUPS.forEach((g) => {
      Object.keys(p[g] || {}).forEach((k) => { out[g][k] = !!p[g][k]; });
    });
  }
  return out;
}

/* ---- 字段标签 & 排单工期（管理员可自定义） ---- */
function defaultTags() {
  return {
    department: ["市场运营部", "品牌运营部", "电商运营部", "渠道运营部"],
    projectGroup: ["天猫-古士臣-女用", "视觉策划组", "天猫-古士臣-道具", "天猫-女用-跳蛋", "天猫-女用-器具", "抖音电商部", "天猫-古士臣-男用"],
    goodsLevel: ["S级", "A级", "B级", "C级"],
    priority: ["加急-核心货品", "加急-重点货品", "加急-普通货品", "核心货品", "重点货品", "普通货品"],
    remark: ["简单修改", "侵权", "违规", "下滑", "客服急需", "领导安排", "趋势链接", "新品上架", "小红书图文", "新店铺首页", "短视频种草", "控价", "整体优化", "店铺首页", "由设计部策划"],
  };
}
// 每个设计类型的排单工期：days=不需要建模(纯排版)天数，modelDays=需要建模时的附加天数
// 区间口径来自《设计部排单指南》：daysMin/daysMax 纯排版区间，modelMin/modelMax 建模附加区间
function defaultDesignTypes() {
  return [
    { name: "主图",         days: 1, modelDays: 2, daysMin: 1, daysMax: 1, modelMin: 2, modelMax: 2 },
    { name: "辅图",         days: 1, modelDays: 2, daysMin: 1, daysMax: 1, modelMin: 2, modelMax: 2 },
    { name: "SKU",          days: 1, modelDays: 2, daysMin: 1, daysMax: 1, modelMin: 2, modelMax: 2 },
    { name: "详情页",       days: 3, modelDays: 6, daysMin: 3, daysMax: 3, modelMin: 5, modelMax: 7 },
    { name: "核心项目全案", days: 4, modelDays: 6, daysMin: 3, daysMax: 5, modelMin: 5, modelMax: 7 },
  ];
}
// 管理统计口径：图片素材四分类（固定，不随字段设置变化）
const IMAGE_TYPES = ["主图", "SKU", "详情", "其他"];
// 项目分工：项目→平面负责人 / 建模负责人（来源《设计部接单及排单操作指南》）
// 项目名同时保留「指南名」与可匹配的别名，便于派单台按工单 projectGroup 推荐
function defaultProjectLeads() {
  return [
    { project: "视觉策划组",        aliases: ["视觉策划组"],                          designLead: "李文杰", modelLead: "何榆安" },
    { project: "天猫女用器具",      aliases: ["天猫女用器具", "天猫-女用-器具"],      designLead: "李文杰", modelLead: "周千宇" },
    { project: "天猫女用跳蛋",      aliases: ["天猫女用跳蛋", "天猫-女用-跳蛋"],      designLead: "周梓端", modelLead: "吴杨烈" },
    { project: "天猫男用",          aliases: ["天猫男用", "天猫-古士臣-男用"],        designLead: "杨宗迪", modelLead: "贾文磊" },
    { project: "天猫道具",          aliases: ["天猫道具", "天猫-古士臣-道具"],        designLead: "梁启金", modelLead: "周碧波" },
    { project: "天猫水剂",          aliases: ["天猫水剂", "天猫-古士臣-水剂"],        designLead: "黄嘉豪", modelLead: "周碧波" },
    { project: "综合项目",          aliases: ["综合项目", "星链业务部", "私域业务部", "直播业务部"], designLead: "黄嘉豪", modelLead: "周碧波" },
    { project: "抖音电商部",        aliases: ["抖音电商部"],                          designLead: "苏盼盼", modelLead: "刘嘉兴" },
    { project: "天猫计生",          aliases: ["天猫计生"],                            designLead: "黄嘉豪", modelLead: "刘嘉兴" },
    { project: "唯品会电商部",      aliases: ["唯品会电商部", "唯品会业务部"],        designLead: "梁紫兰", modelLead: "余林彬" },
  ];
}
// 按项目查负责人（与前端 leadForProject 同口径）：先精确匹配项目名/别名，再按包含匹配
function leadForProject(projectGroup, kind) {
  const p = String(projectGroup || "").trim();
  if (!p) return "";
  const list = (DB.settings && DB.settings.projectLeads) || defaultProjectLeads();
  const key = kind === "model" ? "modelLead" : "designLead";
  for (const row of list) {
    const names = [row.project].concat(row.aliases || []).filter(Boolean);
    if (names.some((n) => String(n) === p)) return row[key] || "";
  }
  for (const row of list) {
    const names = [row.project].concat(row.aliases || []).filter(Boolean);
    if (names.some((n) => p.includes(String(n)) || String(n).includes(p))) return row[key] || "";
  }
  return "";
}
// 渲染编号：无强制格式，任意内容均可（如「1、3」「T-024」「主图1,主图3」），但必须填写内容
function normalizeRenderNo(raw) {
  const value = String(raw == null ? "" : raw).trim();
  if (!value) return { ok: false, error: "请填写渲染编号内容" };
  if (value.length > 200) return { ok: false, error: "渲染编号过长（最多 200 字）" };
  return { ok: true, value };
}
// 个人分工：主责项目 / 机动补位项目（来源《设计部接单及排单操作指南》）
function defaultMemberAssign() {
  return [
    { name: "李文杰", team: "平面组", main: ["视觉策划组", "天猫女用器具"], support: [] },
    { name: "周梓端", team: "平面组", main: ["天猫女用跳蛋"], support: ["视觉策划组"] },
    { name: "杨宗迪", team: "平面组", main: ["天猫男用"], support: ["天猫女用器具", "天猫道具", "天猫水剂", "综合项目"] },
    { name: "梁启金", team: "平面组", main: ["天猫道具"], support: ["天猫女用器具", "天猫男用", "抖音电商部", "唯品会电商部"] },
    { name: "黄嘉豪", team: "平面组", main: ["天猫水剂", "天猫计生", "综合项目"], support: ["天猫女用跳蛋", "抖音电商部", "唯品会电商部"] },
    { name: "梁紫兰", team: "平面组", main: ["唯品会电商部"], support: ["天猫计生", "抖音电商部"] },
    { name: "苏盼盼", team: "平面组", main: ["抖音电商部"], support: ["天猫计生", "唯品会电商部"] },
    { name: "何榆安", team: "建模组", main: ["视觉策划组"], support: ["天猫女用跳蛋", "天猫女用器具"] },
    { name: "周千宇", team: "建模组", main: ["天猫女用器具"], support: ["视觉策划组", "天猫男用"] },
    { name: "吴杨烈", team: "建模组", main: ["天猫女用跳蛋"], support: ["视觉策划组", "天猫男用"] },
    { name: "贾文磊", team: "建模组", main: ["天猫男用"], support: ["视觉策划组", "天猫女用跳蛋", "天猫女用器具"] },
    { name: "周碧波", team: "建模组", main: ["天猫道具", "天猫水剂", "综合项目"], support: ["视觉策划组", "天猫女用器具", "天猫男用"] },
    { name: "刘嘉兴", team: "建模组", main: ["抖音电商部", "天猫计生"], support: ["天猫女用跳蛋"] },
    { name: "余林彬", team: "建模组", main: ["唯品会电商部"], support: ["天猫男用", "天猫道具", "天猫女用器具"] },
  ];
}
function defaultSettings() {
  return {
    orderPrefix: "TMND",
    overdueWarnRatio: 0.5,
    backupKeep: 30,
    backupDir: "",
    trashRetentionDays: DEFAULT_TRASH_RETENTION,
    tags: defaultTags(),
    designTypes: defaultDesignTypes(),
    warnRatio: 0.5,
    holidays: { offs: [], works: [] },
    projectLeads: defaultProjectLeads(),
    memberAssign: defaultMemberAssign(),
  };
}

function defaultRoles() {
  return [
    { id: "role_yunying", name: "运营", builtin: true, isSuper: false, desc: "下单与跟进",
      perms: permsFrom(["workbench","orders","neworder","analytics","logs"], ["create"], []) },
    { id: "role_zhuguan", name: "主管", builtin: true, isSuper: false, desc: "受理并派单",
      perms: permsFrom(["workbench","orders","neworder","analytics","team","dispatch","logs"], ["dispatch","change","reassign"], []) },
    { id: "role_sheji", name: "设计师", builtin: true, isSuper: false, desc: "平面设计",
      perms: permsFrom(["workbench","orders","analytics","logs"], ["start","model","submit"], []) },
    { id: "role_jianmo", name: "建模", builtin: true, isSuper: false, desc: "建模渲染",
      perms: permsFrom(["workbench","orders","logs"], ["start","assignmodel","submit"], []) },
    { id: "role_admin", name: "管理员", builtin: true, isSuper: true, desc: "系统管理，权限不受限",
      perms: allPerms() },
  ];
}

/* ---- 有效权限：职称权限 + 个人追加 − 个人削减 ---- */
function isSuperUser(u) { return !!(u && u.isSuper); }
function resolveRole(user) {
  return DB.roles.find((r) => r.id === (user && user.roleId)) || null;
}
function rolesOfUser(user){
  const list=[];
  const main=resolveRole(user);
  if(main)list.push(main);
  (user.extraRoleIds||[]).forEach(rid=>{
    const r=DB.roles.find(x=>x.id===rid);
    if(r&&!list.includes(r))list.push(r);
  });
  return list;
}
// 规范化兼任职称：去重、排除主角色/超管，并校验每个职称都在操作者可下放范围内
function normalizeExtraRoles(ids, mainRoleId, actor){
  const out=[];
  for(const rid of Array.isArray(ids)?ids:[]){
    const r=DB.roles.find(x=>x.id===rid);
    if(!r) return { error:"兼任职称不存在："+rid };
    if(r.isSuper) return { error:"不能兼任超级管理员职称" };
    if(r.id===mainRoleId || out.includes(r.id)) continue;
    const ge=assertGrantable(actor,r.perms);
    if(ge) return { error:"兼任职称「"+r.name+"」超出你可下放范围："+ge };
    out.push(r.id);
  }
  return { ids:out };
}
function effectivePerms(user) {
  if (!user) return emptyPerms();
  if (isSuperUser(user)) return allPerms();
  const roles = rolesOfUser(user);
  // 基础权限：主角色 + 所有兼任角色取并集（任一职称授予即拥有）
  let out = roles.length ? clonePerms(roles[0].perms) : emptyPerms();
  for (let i=1;i<roles.length;i++){
    const rp=roles[i].perms||{};
    PERM_GROUPS.forEach(g=>Object.keys(rp[g]||{}).forEach(k=>{ if(rp[g][k])out[g][k]=true; }));
  }
  // 二期：团队公开页默认对团队公开（仅旧数据未显式定义时）；显式 false 或个人削减仍可关闭
  if (roles.some(r=>r.perms&&r.perms.pages)) {
    if (out.pages.publicwork===undefined) out.pages.publicwork=true;
    if (out.pages.hall===undefined) out.pages.hall=true;
    if (out.pages.teamimg===undefined) out.pages.teamimg=true;
  }
  const add = user.permAdd || {};
  const rem = user.permRemove || {};
  PERM_GROUPS.forEach((g) => {
    Object.keys(add[g] || {}).forEach((k) => { if (add[g][k]) out[g][k] = true; });
    Object.keys(rem[g] || {}).forEach((k) => { if (rem[g][k]) out[g][k] = false; });
  });
  // 部门负责人自动获得「建单 + 派本组 + 绩效模板」能力（范围由服务端按本组限制）
  if (user.isLead) {
    out.pages.neworder = true;
    out.pages.scoretpl = true;
    out.actions.create = true;
    out.actions.reassign = true; // 规则 D：主管仅本组线内转派（服务端按 user.team 与目标组双重校验）
    // 规则 E：主管名下的单可自己做，按本组身份走；分派权之外的做单能力按 team 补齐，
    // 且仅限本组阶段（见 leadStageOK），管理员/超管仍为权限例外。
    if (user.team === "建模组") {
      out.actions.assignmodel = true; // 派建模单
      out.actions.start = true;        // 建模线：开始渲染
      out.actions.submit = true;       // 建模线：交回平面终稿
    } else {
      out.actions.dispatch = true;     // 派平面单
      out.actions.start = true;        // 平面线：开始设计
      out.actions.submit = true;       // 平面线：交付完成 / 交终稿
      out.actions.model = true;        // 平面线：填渲染编号转建模
    }
  }
  return normalizePerms(out);
}
function can(user, key) {
  const p = effectivePerms(user);
  const dot = key.indexOf(".");
  if (dot > 0) {
    const g = key.slice(0, dot), k = key.slice(dot + 1);
    return !!(p[g] && p[g][k]);
  }
  return !!(p.actions[key] || p.pages[key] || p.admin[key]);
}
// 规则 E：主管「按本组身份走」的阶段隔离——平面主管只做平面线阶段（待接单/待设计/设计中），
// 建模主管只做建模线阶段（待渲染/渲染中），不跨组。管理员/超管/admin.grant 为例外。
// 仅对 isLead 生效；普通责任人不经此门控。
function leadStageOK(user, o) {
  if (!user || !user.isLead) return true;
  if (isSuperUser(user) || can(user, "admin.grant")) return true;
  const renderStage = (o.status === "待渲染" || o.status === "渲染中");
  if (user.team === "建模组") return renderStage;   // 建模主管只能做建模线
  return !renderStage;                               // 平面主管（含未标注组的兜底主管）只做平面线
}

/* ---- 委托约束：防止越权下放 ---- */
// R1 不越权授予：目标权限必须 ⊆ 操作者有效权限 ∩ 操作者可下放范围
function assertGrantable(actor, targetPerms) {
  if (isSuperUser(actor)) return null;
  const actorKeys = grantedKeys(effectivePerms(actor));
  const scopeKeys = grantedKeys(actor.permScope || blankUserPerms());
  const allow = new Set([...actorKeys].filter((k) => scopeKeys.has(k)));
  for (const k of grantedKeys(targetPerms)) {
    if (!allow.has(k)) return "越权下放：你无权授予「" + k + "」（不在你的权限或可下放范围内）";
  }
  return null;
}
// R2/R3 不下属不超上、不自提权：只能管理权限不超过自己的人，且不能动超管
function assertManageable(actor, target, opts) {
  opts = opts || {};
  if (isSuperUser(actor)) return null;
  if (isSuperUser(target)) return "无权操作超级管理员账号";
  if (!opts.allowSelf && actor.id === target.id) return "不能对自己执行该操作";
  const aKeys = grantedKeys(effectivePerms(actor));
  for (const k of grantedKeys(effectivePerms(target))) {
    if (!aKeys.has(k)) return "无权管理权限高于你的账号（" + (target.name || target.username) + "）";
  }
  return null;
}

/* ---- 工单可见范围：管理者/负责人看全部；其他人只看自己创建的 + 指派给自己的 ---- */
function canSeeOrderServer(user, o) {
  if (!o) return false;
  if (isSuperUser(user) || can(user, "admin.grant")) return true;
  if (user.isLead) return true;
  return o.createdBy === user.name || o.assignee === user.name;
}
function ordersFor(user) {
  // 工单中心全员统一可见全部工单；前端个人工作台/待办再按本人过滤
  return (DB.orders || []);
}

/* ================= 种子数据 ================= */
function seedUsers() {
  const mk = (username, password, name, role, dept) => {
    const salt = crypto.randomBytes(16).toString("hex");
    return {
      id: uid(), username, name, dept,
      salt, passHash: hashPassword(password, salt),
      avatar: name[0] || role[0],
      roleId: role, roleName: role,
      isSuper: username === "admin",
      enabled: true,
      permAdd: blankUserPerms(), permRemove: blankUserPerms(),
      permScope: allPerms(), grantedBy: null,
      createdAt: new Date().toISOString(), lastLoginAt: null,
    };
  };
  return [
    mk("admin", "admin123", "系统管理员", "role_admin", "信息中心"),
    mk("yunying", "123456", "王运营", "role_yunying", "市场运营部"),
    mk("zhuguan", "123456", "李主管", "role_zhuguan", "视觉设计部"),
    mk("sheji", "123456", "张设计", "role_sheji", "平面设计组"),
    mk("jianmo", "123456", "陈建模", "role_jianmo", "三维制作组"),
  ];
}

function seedDB() {
  const orders = [];
  const mk = (o) =>
    Object.assign(
      {
        id: "", title: "", desc: "",
        createdBy: "王运营", createdAt: day(-5),
        department: "市场运营部", projectGroup: "天猫旗舰店",
        designType: "详情页", goodsLevel: "A级",
        sheetCount: 3, sizeSpec: "750×1000px 详情页",
        expectedDelivery: day(2), priority: "普通货品", urgentReason: "",
        estimateHours: 8, estimatedStart: day(-1), deadline: day(2),
        assignee: "", collaborators: [],
        status: "待接单", version: 1,
        suspendedAt: null, suspendReason: "", suspendedTotal: 0,
        startedAt: null, completedAt: null, submittedAt: null,
        reviewInfo: null, acceptInfo: null,
        renderReview: null, designReview: null,
        renderDelivery: { images: [], sharePath: "" },
        designDelivery: { images: [], sharePath: "" },
        deliveryPath: "", previewImages: [],
        reworkCount: 0, reworkRecords: [],
        changeRequests: [], subOrders: [],
        logs: [], actualHours: 0,
      },
      o
    );
  const log = (o, by, action, detail, at) =>
    o.logs.push({ id: uid(), at: at || new Date().toISOString(), by, action, detail });

  const o1 = mk({
    id: `${fmtDay()}-TMND-001`, title: "双十二活动主会场详情页",
    desc: "双十二主会场承接页 + 3个分会场入口图，需突出满减机制，整体红色喜庆风格。",
    createdAt: day(-0.2), expectedDelivery: day(3),
    designType: "详情页", goodsLevel: "S级", sheetCount: 5,
    sizeSpec: "750×1500px 详情页 + 1242×330px Banner",
    priority: "加急-普通货品", urgentReason: "双十二会场报名截止提前",
    status: "待接单",
  });
  log(o1, "王运营", "创建工单", "提交需求，等待主管受理");

  const o2 = mk({
    id: `${fmtDay()}-TMND-002`, title: "新款保温杯主图5张",
    desc: "5张主图：白底图、场景图、细节图、卖点图、尺码图。",
    createdAt: day(-1.5), expectedDelivery: day(2),
    designType: "主图/车图", goodsLevel: "A级", sheetCount: 5,
    sizeSpec: "800×800px 主图",
    estimateHours: 10, estimatedStart: day(-0.5), deadline: day(1.5),
    assignee: "张设计", status: "待接单",
  });
  log(o2, "王运营", "创建工单", "提交需求");
  log(o2, "李主管", "受理排期", "审核通过，工时10h");
  log(o2, "李主管", "派单", "分配给 张设计");

  const o3 = mk({
    id: `${fmtDay()}-TMND-003`, title: "天猫店首页月度改版Banner",
    desc: "首页轮播Banner 3张，冬季保暖主题，需符合品牌蓝VI规范。",
    createdAt: day(-2), expectedDelivery: day(0.5),
    designType: "海报Banner", goodsLevel: "B级", sheetCount: 3,
    sizeSpec: "1920×600px 首页轮播",
    estimateHours: 6, estimatedStart: day(-1.5), deadline: day(0.5),
    assignee: "张设计", status: "设计中", startedAt: day(-1.2),
  });
  log(o3, "王运营", "创建工单", "提交需求");
  log(o3, "李主管", "受理排期", "排期通过");
  log(o3, "李主管", "派单", "分配给 张设计");
  log(o3, "张设计", "接单确认", "确认接单，自动记录开始时间");

  const o4 = mk({
    id: `${fmtDay()}-TMND-004`, title: "智能手表建模渲染",
    desc: "智能手表3D建模 + 渲染8张多角度图，银色表带款。",
    createdAt: day(-3), expectedDelivery: day(1),
    designType: "建模渲染", goodsLevel: "S级", sheetCount: 8,
    sizeSpec: "4000×4000px 渲染图",
    estimateHours: 24, estimatedStart: day(-2.5), deadline: day(1),
    assignee: "陈建模", status: "渲染中", startedAt: day(-2.2),
  });
  log(o4, "王运营", "创建工单", "提交建模需求");
  log(o4, "李主管", "受理排期", "排期通过");
  log(o4, "李主管", "派单", "分配给 陈建模");
  log(o4, "陈建模", "接单确认", "确认接单");

  const o5 = mk({
    id: `${fmtDay()}-TMND-005`, title: "年货节礼盒包装展开图",
    desc: "坚果礼盒包装展开图 2款，中国红+金色烫金工艺。",
    createdAt: day(-4), expectedDelivery: day(-0.2),
    designType: "包装", goodsLevel: "S级", sheetCount: 2,
    sizeSpec: "展开图 350×500mm",
    estimateHours: 16, estimatedStart: day(-3.5), deadline: day(-0.2),
    assignee: "张设计", status: "设计中",
    startedAt: day(-3.3), completedAt: day(-0.5), submittedAt: day(-0.5),
    deliveryPath: "共享盘/视觉部/2026/年货节/礼盒包装/",
  });
  log(o5, "王运营", "创建工单", "提交需求");
  log(o5, "李主管", "受理排期", "排期通过");
  log(o5, "李主管", "派单", "分配给 张设计");
  log(o5, "张设计", "接单确认", "确认接单");
  log(o5, "张设计", "送审", "制作完成，提交内审");

  const o6 = mk({
    id: `${fmtDay()}-TMND-006`, title: "抖音直播间背景板",
    desc: "直播间背景板 2张（日间/夜间模式）。",
    createdAt: day(-5), expectedDelivery: day(-1),
    designType: "活动会场", goodsLevel: "A级", sheetCount: 2,
    sizeSpec: "1230×750px 直播背景",
    estimateHours: 5, estimatedStart: day(-4), deadline: day(-1),
    assignee: "张设计", status: "已完成",
    startedAt: day(-3.8), completedAt: day(-1.5), submittedAt: day(-1.5),
    reviewInfo: { by: "赵审核", at: day(-1.2), result: "通过", note: "符合品牌规范" },
    deliveryPath: "共享盘/视觉部/2026/抖音直播/",
  });
  log(o6, "王运营", "创建工单", "提交需求");
  log(o6, "李主管", "受理排期", "排期通过");
  log(o6, "李主管", "派单", "分配给 张设计");
  log(o6, "张设计", "接单确认", "确认接单");
  log(o6, "张设计", "送审", "制作完成");
  log(o6, "赵审核", "内审通过", "符合品牌规范");

  const o7 = mk({
    id: `${fmtDay()}-TMND-007`, title: "双十一复盘海报",
    desc: "双十一战报复盘海报，数据可视化风格。",
    createdAt: day(-8), expectedDelivery: day(-4),
    designType: "海报Banner", goodsLevel: "B级", sheetCount: 1,
    sizeSpec: "1080×1350px 海报",
    estimateHours: 4, estimatedStart: day(-7), deadline: day(-4),
    assignee: "张设计", status: "已完成",
    startedAt: day(-6.8), completedAt: day(-4.5), submittedAt: day(-4.5),
    reviewInfo: { by: "赵审核", at: day(-4.2), result: "通过", note: "" },
    acceptInfo: { by: "王运营", at: day(-4), result: "通过", note: "" },
    deliveryPath: "共享盘/视觉部/2026/双十一/",
  });
  log(o7, "王运营", "创建工单", "提交需求");
  log(o7, "李主管", "受理排期", "排期通过");
  log(o7, "张设计", "接单确认", "确认接单");
  log(o7, "张设计", "送审", "制作完成");
  log(o7, "赵审核", "内审通过", "符合品牌规范");
  log(o7, "王运营", "验收通过", "验收通过，确认交付");

  const o8 = mk({
    id: `${fmtDay()}-TMND-008`, title: "春促活动首页首屏",
    desc: "春季促销首页首屏，需体现满199减30。",
    createdAt: day(-3), expectedDelivery: day(1),
    designType: "详情页", goodsLevel: "A级", sheetCount: 1,
    sizeSpec: "750×1000px 首屏",
    estimateHours: 6, estimatedStart: day(-2), deadline: day(1),
    assignee: "张设计", status: "设计中",
    startedAt: day(-2), completedAt: day(-1), submittedAt: day(-1),
    reworkCount: 1,
    reworkRecords: [{ id: uid(), at: day(-0.8), by: "赵审核", category: "质量问题", reason: "满减机制文案错误，且字体不符合VI规范" }],
  });
  log(o8, "王运营", "创建工单", "提交需求");
  log(o8, "李主管", "受理排期", "排期通过");
  log(o8, "张设计", "接单确认", "确认接单");
  log(o8, "张设计", "送审", "制作完成");
  log(o8, "赵审核", "内审驳回", "质量问题：满减机制文案错误");

  const o9 = mk({
    id: `${fmtDay()}-TMND-009`, title: "品牌联名款海报",
    desc: "品牌联名款预热海报，需等联名方确认Logo使用规范。",
    createdAt: day(-2), expectedDelivery: day(3),
    designType: "海报Banner", goodsLevel: "A级", sheetCount: 2,
    sizeSpec: "1080×1920px 竖版海报",
    estimateHours: 6, estimatedStart: day(-1), deadline: day(3),
    assignee: "张设计", status: "设计中",
    startedAt: day(-1), suspendedAt: day(-0.5), suspendReason: "等确认",
  });
  log(o9, "王运营", "创建工单", "提交需求");
  log(o9, "李主管", "受理排期", "排期通过");
  log(o9, "张设计", "接单确认", "确认接单");
  log(o9, "张设计", "挂起", "等确认：联名方Logo规范未确认，暂停计时");

  const o10 = mk({
    id: `${fmtDay()}-TMND-010`, title: "3C配件详情页",
    desc: "手机壳详情页，待补充产品图与卖点文案。",
    createdAt: day(-1), expectedDelivery: day(4),
    designType: "详情页", goodsLevel: "B级", sheetCount: 3,
    sizeSpec: "750×1200px 详情页",
    status: "待接单",
  });
  log(o10, "王运营", "创建工单", "提交需求");
  log(o10, "李主管", "退回补充", "资料不全：缺少产品图与卖点文案");

  const o11 = mk({
    id: `${fmtDay()}-TMND-011`, title: "新品详情页套版",
    desc: "4个SKU套版详情页，复用现有模板。",
    createdAt: day(-6), expectedDelivery: day(-3),
    designType: "详情页", goodsLevel: "C级", sheetCount: 4,
    sizeSpec: "750×1200px 详情页",
    estimateHours: 3, estimatedStart: day(-5), deadline: day(-3),
    assignee: "张设计", status: "已完成",
    startedAt: day(-5), completedAt: day(-3.2), submittedAt: day(-3.2),
    acceptInfo: { by: "王运营", at: day(-3), result: "通过", note: "" },
    actualHours: 4.2,
    deliveryPath: "共享盘/视觉部/2026/套版/",
  });
  log(o11, "王运营", "创建工单", "套版改图需求");
  log(o11, "李主管", "受理排期", "轻流程，免内审");
  log(o11, "张设计", "送审", "套版完成");
  log(o11, "王运营", "验收通过", "验收通过");
  log(o11, "王运营", "签收归档", "订单关闭");

  const o12 = mk({
    id: `${fmtDay()}-TMND-012`, title: "跨年晚会主视觉",
    desc: "跨年晚会主视觉KV。",
    createdAt: day(-7), expectedDelivery: day(-1),
    designType: "海报Banner", goodsLevel: "S级", sheetCount: 3,
    sizeSpec: "1920×1080px 主KV",
    estimateHours: 12, estimatedStart: day(-6), deadline: day(-1),
    assignee: "张设计", status: "设计中", startedAt: day(-5),
    deadlineOverdue: true,
  });
  log(o12, "王运营", "创建工单", "提交需求");
  log(o12, "李主管", "受理排期", "排期通过");
  log(o12, "张设计", "接单确认", "确认接单");
  log(o12, "张设计", "开始制作", "开始时间自动记录");

  orders.push(o1, o2, o3, o4, o5, o6, o7, o8, o9, o10, o11, o12);

  return {
    orders,
    members: [
      { id: "m1", name: "张设计", role: "设计师", dept: "平面设计组", skills: ["详情页", "主图/车图", "海报Banner", "包装"] },
      { id: "m2", name: "刘设计", role: "设计师", dept: "平面设计组", skills: ["海报Banner", "活动会场", "VI物料"] },
      { id: "m3", name: "陈建模", role: "建模", dept: "三维制作组", skills: ["建模渲染"] },
      { id: "m4", name: "吴建模", role: "建模", dept: "三维制作组", skills: ["建模渲染", "视频封面"] },
    ],
    settings: defaultSettings(),
    roles: defaultRoles(),
    announcements: [],
    feedbacks: [],
    auditLogs: [],
    schemaVersion: 2,
    autoNo: 12,
    rev: 1,
  };
}

/* ================= 会话 ================= */
// token -> { userId, createdAt, authVersion }
// authVersion：账号每次停用 / 改密 / 改权限时自增；旧会话在下次请求即失效
const SESSIONS = new Map();
function authVersionOf(u) { return Number(u && u.authVersion) || 0; }
function createSession(userId) {
  const token = crypto.randomBytes(24).toString("hex");
  const u = USERS.find((x) => x.id === userId);
  SESSIONS.set(token, { userId, createdAt: Date.now(), authVersion: authVersionOf(u) });
  return token;
}
function revokeUserSessions(userId) {
  for (const [t, s] of SESSIONS) if (s.userId === userId) SESSIONS.delete(t);
}
function clearAllSessions() { SESSIONS.clear(); }
/* 账号安全变更统一入口：递增版本 + 清空在线会话 + 撤销全部自动登录令牌 */
function bumpAuthVersion(u) {
  if (!u) return;
  u.authVersion = authVersionOf(u) + 1;
  revokeUserSessions(u.id);
  dropRememberByUser(u.id);
}
function sessionUserValid(u, s) {
  if (!u) return false;                       // 账号已删除
  if (u.enabled === false) return false;      // 账号已停用
  if (u.approval === "pending") return false; // 待审批账号即使残留会话也不能进入
  if (authVersionOf(u) !== (Number(s && s.authVersion) || 0)) return false; // 改密/改权限后旧会话
  return true;
}
function getSessionUser(req) {
  const cookie = req.headers.cookie || "";
  const m = cookie.match(/(?:^|;\s*)sid=([a-f0-9]+)/);
  if (!m) return null;
  const s = SESSIONS.get(m[1]);
  if (!s) return null;
  if (Date.now() - s.createdAt > SESSION_TTL) {
    SESSIONS.delete(m[1]);
    return null;
  }
  const u = USERS.find((x) => x.id === s.userId) || null;
  if (!sessionUserValid(u, s)) { SESSIONS.delete(m[1]); return null; }
  return u;
}
function clearExpiredSessions() {
  for (const [t, s] of SESSIONS) {
    if (Date.now() - s.createdAt > SESSION_TTL) SESSIONS.delete(t);
  }
}
setInterval(clearExpiredSessions, 3600 * 1000);

/* ================= 自动登录（长期令牌） ================= */
// token -> { userId, expiresAt, authVersion }，落盘以便重启后仍可自动登录
let REMEMBER = new Map();
function loadRemember() {
  try {
    if (fs.existsSync(REMEMBER_FILE)) {
      const arr = JSON.parse(fs.readFileSync(REMEMBER_FILE, "utf8"));
      REMEMBER = new Map(arr.filter((x) => x && x.token && x.expiresAt > Date.now())
        .map((x) => [x.token, { userId: x.userId, expiresAt: x.expiresAt, authVersion: Number(x.authVersion) || 0 }]));
    }
  } catch (e) {
    console.error("[remember] load failed:", e.message);
    REMEMBER = new Map();
  }
}
function saveRemember() {
  try {
    const arr = [...REMEMBER.entries()].map(([token, v]) => ({ token, userId: v.userId, expiresAt: v.expiresAt, authVersion: v.authVersion || 0 }));
    atomicWrite(REMEMBER_FILE, arr);
  } catch (e) {
    console.error("[remember] save failed:", e.message);
  }
}
function createRemember(userId) {
  const token = crypto.randomBytes(24).toString("hex");
  const u = USERS.find((x) => x.id === userId);
  REMEMBER.set(token, { userId, expiresAt: Date.now() + REMEMBER_TTL, authVersion: authVersionOf(u) });
  saveRemember();
  return token;
}
function dropRemember(token) {
  if (token && REMEMBER.delete(token)) saveRemember();
}
function dropRememberByUser(userId) {
  let hit = false;
  for (const [t, v] of REMEMBER) {
    if (v.userId === userId) { REMEMBER.delete(t); hit = true; }
  }
  if (hit) saveRemember();
}
function getRememberUser(req) {
  const cookie = req.headers.cookie || "";
  const m = cookie.match(/(?:^|;\s*)rem=([a-f0-9]+)/);
  if (!m) return null;
  const rec = REMEMBER.get(m[1]);
  if (!rec) return null;
  if (Date.now() > rec.expiresAt) { dropRemember(m[1]); return null; }
  const u = USERS.find((x) => x.id === rec.userId) || null;
  if (!sessionUserValid(u, rec)) { dropRemember(m[1]); return null; }
  return { user: u, token: m[1] };
}
function cookieHeader(name, value, maxAge) {
  return `${name}=${value}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}`;
}

/* ================= 业务动作 ================= */
function addLog(order, by, action, detail) {
  order.logs.push({ id: uid(), at: new Date().toISOString(), by, action, detail });
}
// 账号与派单成员表同步：新建/改名/改职称后，新人即可被派单
function syncMemberFromUser(u) {
  if (!DB.members) DB.members = [];
  const idx = DB.members.findIndex((m) => m.userId === u.id || (!m.userId && m.name === u.name));
  const base = {
    id: u.id, userId: u.id, name: u.name,
    role: u.roleName || u.role || "",
    dept: u.dept || "",
    team: u.team || "",
    isLead: !!u.isLead,
  };
  if (idx >= 0) {
    DB.members[idx] = Object.assign({}, DB.members[idx], base);
  } else {
    DB.members.push(Object.assign({ skills: [] }, base));
  }
}
function removeMemberByUser(u) {
  if (!DB.members) return;
  const idx = DB.members.findIndex((m) => m.userId === u.id || (!m.userId && m.name === u.name));
  if (idx >= 0) DB.members.splice(idx, 1);
}
// 当前有效账号名字集合
function validNameSet(){ return new Set(USERS.map((u) => u.name)); }
// 统计某人在制数据引用（活跃工单 + 未锁定工作记录），用于删除前安全校验
function countActiveRefs(personName){
  const activeOrders = DB.orders.filter((o) => o.status !== "已完成" &&
    [o.assignee, o.designer, o.renderer].includes(personName));
  const openItems = WORK.items.filter((it) => it.ownerName === personName && !it.locked);
  return { orders: activeOrders.length, items: openItems.length, orderIds: activeOrders.map((o) => o.id) };
}
// 改名联动：把所有引用旧名字的地方同步为新名字（id 不变，故 ownerId/userId 无需改）
function renamePersonRefs(oldName, newName){
  if(oldName === newName) return;
  const fields = ["assignee", "designer", "renderer"];
  DB.orders.forEach((o) => fields.forEach((f) => { if(o[f] === oldName) o[f] = newName; }));
  WORK.items.forEach((it) => { if(it.ownerName === oldName) it.ownerName = newName; });
  WORK.bonuses.forEach((b) => { if(b.userName === oldName) b.userName = newName; });
}
// 管理操作审计（权限变更/账号增删/公告/数据）
function audit(by, action, detail) {
  if (!DB.auditLogs) DB.auditLogs = [];
  DB.auditLogs.push({ id: uid(), at: new Date().toISOString(), by, action, detail });
  if (DB.auditLogs.length > 2000) DB.auditLogs = DB.auditLogs.slice(-1500);
}
function nextOrderId() {
  DB.autoNo = (DB.autoNo || 0) + 1;
  return `${fmtDay()}-${(DB.settings && DB.settings.orderPrefix) || "TMND"}-${String(DB.autoNo).padStart(3, "0")}`;
}
// 排单工期：按设计类型 + 是否需要建模 计算天数
function designDuration(designType, needModel) {
  const list = (DB.settings && DB.settings.designTypes) || [];
  const t = list.find((x) => x.name === designType);
  const base = t ? Number(t.days) || 0 : 3;
  const extra = t && needModel ? Number(t.modelDays) || 0 : 0;
  return Math.max(1, base + extra);
}
function addDaysISO(from, days) {
  return new Date(new Date(from).getTime() + days * 86400000).toISOString();
}

/* ---- 工作日计算：周六周日默认休息；settings.holidays = { offs:[额外放假日], works:[补班日] } ---- */
function holKeyOf(d) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function isWorkDayDate(d) {
  const h = (DB.settings && DB.settings.holidays) || {};
  const offs = new Set(Array.isArray(h.offs) ? h.offs : []);
  const works = new Set(Array.isArray(h.works) ? h.works : []);
  const key = holKeyOf(d);
  if (works.has(key)) return true;
  const w = d.getDay();
  if (w === 0 || w === 6) return false;
  return !offs.has(key);
}
// 从 from 起顺延 days 个工作日（跳过休息日），时刻保持不变
function addWorkDaysISO(fromISO, days) {
  const cur = new Date(fromISO);
  let left = Number(days) || 0, guard = 0;
  while (left > 0 && guard++ < 1000) {
    cur.setDate(cur.getDate() + 1);
    if (isWorkDayDate(cur)) left--;
  }
  return cur.toISOString();
}
// 统计 (startISO, endISO] 区间内的休息日天数（存量工单交期顺延用）
function restDaysBetweenISO(startISO, endISO) {
  const s = new Date(startISO), e = new Date(endISO);
  if (isNaN(s) || isNaN(e) || e.getTime() <= s.getTime()) return 0;
  let rest = 0;
  const cur = new Date(s);
  while (cur.getTime() < e.getTime()) {
    cur.setDate(cur.getDate() + 1);
    if (cur.getTime() > e.getTime()) break;
    if (!isWorkDayDate(cur)) rest++;
  }
  return rest;
}

function generateWorkItems(o, user) {
  const ownerName = o.assignee || user.name;
  const owner = USERS.find((u) => u.name === ownerName) || user;
  const exist = WORK.items.filter((it) => it.orderId === o.id);
  const need = Math.max(0, (Number(o.sheetCount) || 1) - exist.length);
  const now = new Date().toISOString();
  const dayKey = (o.completedAt || now).slice(0, 10);
  const usedSlots = WORK.items
    .filter((it) => it.ownerId === owner.id && (it.date || "").slice(0, 10) === dayKey)
    .map((it) => it.slotIndex || 0);
  let nextSlot = usedSlots.length ? Math.max.apply(null, usedSlots) + 1 : 0;
  for (let i = 0; i < need; i++) {
    WORK.items.push({
      id: uid(), ownerId: owner.id, ownerName: owner.name,
      orderId: o.id, orderNo: o.id,
      date: o.completedAt || now,
      projectGroup: o.projectGroup || "", designType: o.designType || "",
      slotIndex: nextSlot++,
      sheetIndex: exist.length + i + 1,
      imageUrl: "", ruleId: "", score: 0, excellent: false, note: "",
      manual: false, locked: false, adjustments: [],
      createdAt: now, updatedAt: now,
    });
  }
  saveWork();
}
// 下发给前端的绩效数据：本人条目；管理者可看全部
function shouldDaysOf(month) {
  const a = WORK.attendance[month];
  return a && Number(a.shouldDays) > 0 ? Number(a.shouldDays) : DEFAULT_SHOULD_DAYS;
}
function actualDaysOf(month, userId) {
  const a = WORK.attendance[month];
  const u = a && a.users && a.users[userId];
  return u && Number(u.actualDays) > 0 ? Number(u.actualDays) : shouldDaysOf(month);
}
function bonusTotalOf(month, userId) {
  return WORK.bonuses
    .filter((b) => b.month === month && b.userId === userId)
    .reduce((s, b) => s + (Number(b.score) || 0), 0);
}
// 月度锁定（封账）：锁定后该月不可再增删改
function isMonthLocked(month) {
  return !!(WORK.monthLocks && WORK.monthLocks[month]);
}
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
function workPayload(user) {
  const canAll = isSuperUser(user) || can(user, "admin.grant");
  const payload = {
    scoreRules: WORK.scoreRules,
    items: canAll ? WORK.items : WORK.items.filter((it) => it.ownerId === user.id),
  };
  // 团队公开页 / 团队图片 / 优秀图片：任一页面有权限即下发全员精简只读数据（不含备注/档位/调整等敏感字段）
  if (can(user, "pages.publicwork") || can(user, "pages.teamimg") || can(user, "pages.hall")
      || can(user, "pages.mgmtstats")) {
    payload.publicItems = WORK.items.map((it) => ({
      id: it.id, ownerId: it.ownerId, ownerName: it.ownerName, date: it.date,
      score: it.score, excellent: it.excellent, featured: it.featured,
      imageUrl: it.imageUrl, designType: it.designType,
      slotIndex: it.slotIndex, ruleId: it.ruleId, projectGroup: it.projectGroup,
      imageType: it.imageType || "",
    }));
  }
  // 工作天数 / 加分：管理者下发全部；普通员工仅下发本人相关
  if (can(user, "admin.daily")) {
    payload.attendance = WORK.attendance;
    payload.bonuses = WORK.bonuses;
  } else {
    const att = {};
    Object.keys(WORK.attendance).forEach((m) => {
      const src = WORK.attendance[m];
      att[m] = { shouldDays: src.shouldDays };
      const me = src.users && src.users[user.id];
      if (me) att[m].users = { [user.id]: me };
    });
    payload.attendance = att;
    payload.bonuses = WORK.bonuses.filter((b) => b.userId === user.id);
  }
  // 数据看板月度快照：仅向有看板访问权限者下发
  if (can(user, "pages.analytics")) payload.analyticsSnapshots = WORK.analyticsSnapshots;
  payload.monthLocks = WORK.monthLocks;
  return payload;
}

/* ================= 导出：后端统计口径（与前端管理统计一致） ================= */
function round1(n){ return Math.round(n * 10) / 10; }
// 工单设计类型：取配置五类 + 兜底“其他”
function orderDTypes(){ return (DB.settings.designTypes||[]).map(d=>d.name); }
function orderStatTypes(){ return orderDTypes().concat(["其他"]); }
function orderDTypeOf(o){
  return orderDTypes().includes(o.designType) ? o.designType : "其他";
}
function orderMonthOf(o){ return (o.completedAt || o.createdAt || "").slice(0,7); }
function orderZero(){
  const z = { total:0 };
  orderStatTypes().forEach(t=>{ z[t]=0; });
  return z;
}
function userByAssignee(name){
  return name ? (USERS.find(u=>u.name===name) || null) : null;
}
// 已完成且归属该月的工单（月份按完成时间，回退下单时间）
function monthDoneOrders(month){
  return DB.orders.filter(o=>o.status==="已完成" && orderMonthOf(o)===month);
}
function bePersonRows(month, roleId){
  const m = {};
  monthDoneOrders(month).forEach(o=>{
    const u = userByAssignee(o.assignee);
    if(!u || u.roleId!==roleId) return;
    if(!m[u.id]) m[u.id] = Object.assign({ name:u.name }, orderZero());
    const r = m[u.id], qty = Number(o.sheetCount)||0;
    r[orderDTypeOf(o)] += qty; r.total += qty;
  });
  return Object.values(m).sort((a,b)=>b.total-a.total);
}
function beTeamRows(month){
  return [
    { role:"role_jianmo", name:"建模组" },
    { role:"role_sheji",  name:"平面组" },
  ].map(g=>{
    const rows = bePersonRows(month, g.role);
    const total = rows.reduce((s,r)=>s+r.total,0);
    return { name:g.name, people:rows.length, total,
      avg: rows.length ? round1(total/rows.length) : 0 };
  });
}
function beProjectRows(month){
  const legal = (DB.settings.tags && DB.settings.tags.projectGroup) || [];
  const m = {};
  monthDoneOrders(month).forEach(o=>{
    if(!o.projectGroup || !legal.includes(o.projectGroup)) return;
    if(!m[o.projectGroup]) m[o.projectGroup] = orderZero();
    const r = m[o.projectGroup], qty = Number(o.sheetCount)||0;
    r[orderDTypeOf(o)] += qty; r.total += qty;
  });
  return Object.entries(m).map(([k,v])=>Object.assign({ name:k },v))
    .sort((a,b)=>b.total-a.total);
}
function sumRows(rows){
  const s = orderZero();
  rows.forEach(r=>{ orderStatTypes().forEach(t=>s[t]+=r[t]); s.total+=r.total; });
  return s;
}
function avgRows(rows){
  const n = rows.length || 1, a = { total:0 };
  orderStatTypes().forEach(t=>{
    a[t]=round1(rows.reduce((s,r)=>s+r[t],0)/n);
  });
  a.total = round1(rows.reduce((s,r)=>s+r.total,0)/n);
  return a;
}
// 管理统计工作簿（单 sheet，含个人/团队/项目）
function buildMgmtWorkbook(month){
  const types = orderStatTypes();
  const NCOL = 1 + types.length + 1;
  const lastCol = colLetter(NCOL-1);
  const rows = [], merges = [];
  const push = (cells)=>{
    rows.push(cells.concat(Array(NCOL).fill(null)).slice(0,NCOL));
    return rows.length;
  };
  const mergeRow = ()=>merges.push(`A${rows.length}:${lastCol}${rows.length}`);
  const num = (n)=>({ v:n, s:XLSX_STYLE.CELL });
  const typeNums = (r)=>types.map(t=>num(r[t]));

  push([{ v:month+" 产能汇总表", s:XLSX_STYLE.TITLE }]); mergeRow();
  push([{ v:"统计方式：仅统计当月已完成工单（按运营下单的设计类型·项目组·张数）", s:XLSX_STYLE.SUB }]); mergeRow();
  push([]);

  const personBlock = (title,data)=>{
    push([{ v:title, s:XLSX_STYLE.HEAD_BLUE }]
      .concat(types.map(t=>({v:t,s:XLSX_STYLE.HEAD_BLUE})))
      .concat([{ v:"个人合计", s:XLSX_STYLE.HEAD_BLUE }]));
    data.forEach(r=>push([{ v:r.name,s:XLSX_STYLE.CELL_LEFT }].concat(typeNums(r)).concat([num(r.total)])));
    const sm=sumRows(data),av=avgRows(data);
    push([{ v:"合计",s:XLSX_STYLE.SUM }].concat(types.map(t=>num(sm[t]))).concat([num(sm.total)]));
    push([{ v:"人均",s:XLSX_STYLE.AVG }].concat(types.map(t=>num(av[t]))).concat([num(av.total)]));
    push([]);
  };
  personBlock("个人维度 · 建模组", bePersonRows(month,"role_jianmo"));
  personBlock("个人维度 · 平面组", bePersonRows(month,"role_sheji"));

  // 团队维度
  push([{ v:"团队维度",s:XLSX_STYLE.HEAD_BLUE },{ v:"总人数",s:XLSX_STYLE.HEAD_BLUE },
    { v:"总产量",s:XLSX_STYLE.HEAD_BLUE },{ v:"人均产量",s:XLSX_STYLE.HEAD_BLUE }]
    .concat(Array(NCOL-4).fill(null).map(()=>({v:"",s:XLSX_STYLE.HEAD_BLUE}))));
  beTeamRows(month).forEach(r=>push([{ v:r.name,s:XLSX_STYLE.CELL_LEFT },num(r.people),num(r.total),num(r.avg)]
    .concat(Array(NCOL-4).fill(null))));
  push([]);

  // 项目维度（绿色）
  const pdata=beProjectRows(month);
  push([{ v:"项目维度 · 各项目组图片数量",s:XLSX_STYLE.HEAD_GREEN }]
    .concat(types.map(t=>({v:t,s:XLSX_STYLE.HEAD_GREEN})))
    .concat([{ v:"组合计",s:XLSX_STYLE.HEAD_GREEN }]));
  pdata.forEach(r=>push([{ v:r.name,s:XLSX_STYLE.CELL_LEFT }].concat(types.map(t=>num(r[t]))).concat([num(r.total)])));
  const psm=sumRows(pdata),pav=avgRows(pdata);
  push([{ v:"合计",s:XLSX_STYLE.SUM_GREEN }].concat(types.map(t=>num(psm[t]))).concat([num(psm.total)]));
  push([{ v:"平均",s:XLSX_STYLE.AVG }].concat(types.map(t=>num(pav[t]))).concat([num(pav.total)]));

  return buildXlsx([{ name: month+"产能汇总", rows, merges }]);
}

/* ============================================================
   数据看板：按月快照（当月实时计算，历史月读取保存的快照）
   ============================================================ */
function beEffectiveStatus(o, nowMs){
  const active = ["待设计","设计中","待渲染","渲染中"];
  if(active.includes(o.status) && o.deadline
     && new Date(o.deadline).getTime() < nowMs) return "已逾期";
  return o.status;
}
// 没开工超时：下单后超过 7 个工作日仍未开工（与前端 notStartedOverdue 同口径）
function beNotStartedOverdue(o, nowMs){
  if(!o || o.status === "已完成" || o.startedAt || !o.createdAt) return false;
  const s = new Date(o.createdAt);
  if(isNaN(s.getTime())) return false;
  const now = new Date(nowMs);
  const today = new Date(now); today.setHours(0,0,0,0);
  const start = new Date(s); start.setHours(0,0,0,0);
  let n = 0; const cur = new Date(start);
  for(let i=0;i<400;i++){ cur.setDate(cur.getDate()+1); if(cur.getTime()>=today.getTime()) break; if(isWorkDayDate(cur)) n++; }
  if(isWorkDayDate(today)) n += (now.getTime()-today.getTime())/86400000;
  return Math.floor(n) > 7;
}
function buildAnalyticsSnapshot(month){
  const nowMs = Date.now();
  const monthOrders = DB.orders.filter(o => orderMonthOf(o) === month);
  const total = monthOrders.length;
  const done = monthOrders.filter(o => o.status === "已完成");
  const active = monthOrders.filter(o => o.status !== "已完成");

  // 状态分布（超时统一口径：没开工超 7 个工作日 或 过 deadline 的在制单 → 「超时」）
  const status = { "待接单":0, "待设计":0, "设计中":0, "待渲染":0, "渲染中":0, "已完成":0, "超时":0 };
  monthOrders.forEach(o => { const s = (beNotStartedOverdue(o,nowMs) || beEffectiveStatus(o,nowMs)==="已逾期") ? "超时" : o.status; status[s]=(status[s]||0)+1; });

  // 返工原因分布
  const rework = { "质量问题":0, "理解偏差":0, "需求变更":0 };
  monthOrders.forEach(o => (o.reworkRecords||[]).forEach(r => {
    rework[r.category]=(rework[r.category]||0)+1;
  }));

  // 标准 vs 实际工时（实际仅累计已完成单）
  const std = monthOrders.reduce((a,o)=>a+(Number(o.estimateHours)||0),0);
  const act = done.reduce((a,o)=>a+(Number(o.actualHours)||0),0);

  // 优先级分布
  const priority = {};
  monthOrders.forEach(o => { priority[o.priority]=(priority[o.priority]||0)+1; });

  // 设计类型分布：全组合计、不分项目组（配置项 + 其他兜底）
  const dtOpts = orderDTypes();
  const designType = {};
  dtOpts.forEach(t=>designType[t]=0);
  designType["其他"]=0;
  monthOrders.forEach(o => {
    const k = dtOpts.includes(o.designType) ? o.designType : "其他";
    designType[k]=(designType[k]||0)+1;
  });

  // 人员载荷：保存时刻全员在手数（与前端 loadOf 同口径：指派/设计/渲染任一身份都算）
  const loads = {};
  (DB.members||[]).forEach(m => {
    loads[m.name] = DB.orders.filter(o => {
      const involved = o.assignee === m.name || o.designer === m.name || o.renderer === m.name;
      if(!involved || o.status === "已完成") return false;
      if(o.renderer === m.name && o.designer !== m.name && (o.renderDoneAt || o.renderReview)) return false; // 只做渲染且已交回
      return true;
    }).length;
  });
  // 当月实施记录：每人当月完成单数（仅统计归到本月且已完成的工单）
  const doneLoads = {};
  (DB.members||[]).forEach(m => {
    doneLoads[m.name] = monthOrders.filter(o => o.assignee === m.name && o.status === "已完成").length;
  });

  // 顶部汇总指标
  const overdue = monthOrders.filter(o => beNotStartedOverdue(o,nowMs) || beEffectiveStatus(o,nowMs) === "已逾期").length;
  const urgent = monthOrders.filter(o => String(o.priority).startsWith("加急-")).length;
  const reworkOrders = monthOrders.filter(o => (o.reworkCount||0) > 0);
  const reworkTotal = monthOrders.reduce((a,o)=>a+(o.reworkCount||0),0);
  const onTime = done.filter(o => {
    if(!o.deadline || !o.completedAt) return true;
    return new Date(o.completedAt) <= new Date(o.deadline);
  });
  const onTimeRate = done.length ? Math.round(onTime.length/done.length*100) : 100;
  const withTime = done.filter(o => o.startedAt && o.completedAt);
  const avgHours = withTime.length
    ? Math.round(withTime.reduce((a,o)=>a+hoursBetween(o.startedAt,o.completedAt)
        -(o.suspendedTotal||0)/3600000,0)/withTime.length*10)/10 : 0;

  return {
    month, savedAt: new Date().toISOString(),
    summary: {
      total, active: active.length, done: done.length, overdue, urgent,
      onTimeRate,
      reworkRate: total ? Math.round(reworkOrders.length/total*100) : 0,
      reworkAvg: done.length ? Math.round(reworkTotal/done.length*100)/100 : 0,
      avgHours,
    },
    status, rework, hours: { std: round1(std), act: round1(act) },
    priority, designType, loads, doneLoads,
  };
}

function r2(n){ return Math.round(n*100)/100; }
function r4(n){ return Math.round(n*10000)/10000; }
// 个人绩效工作簿（工作量计算考核表）
function buildPerfWorkbook(month, targetUser){
  const roleKey = roleKeyOf(targetUser);
  const tpl = WORK.scoreRules.roles[roleKey];
  const levels = tpl.levels;
  const should = shouldDaysOf(month), actual = actualDaysOf(month, targetUser.id);
  const done = {};
  WORK.items.forEach(it=>{
    if(it.ownerId!==targetUser.id || (it.date||"").slice(0,7)!==month) return;
    done[it.ruleId] = (done[it.ruleId]||0)+1;
  });
  const headers = ["岗位","本月应该工作天数","本月实际工作天数","每日需要完成分值","本月需要完成总分值",
    "级别","类型","分值","数量","本月已完成","完成率","完成分值","分钟","小时","天"];
  const rows = [headers.map(h=>({ v:h, s:XLSX_STYLE.HEAD_BLUE }))];
  const startRow = 2, endRow = 1 + levels.length;
  let totalDoneScore = 0;
  const blank = (i)=>{ return { v: i===0 ? (roleKey==="sheji"?"平面设计师":"建模师") : "", s:XLSX_STYLE.CELL }; };
  levels.forEach((lv, idx)=>{
    const j = done[lv.id]||0;
    const targetQty = tpl.monthTarget / lv.score;
    const doneScore = j * lv.score;
    totalDoneScore += doneScore;
    rows.push([
      { v: idx===0 ? (roleKey==="sheji"?"平面设计师":"建模师") : "", s:XLSX_STYLE.CELL },
      { v: idx===0 ? should : "", s:XLSX_STYLE.CELL },
      { v: idx===0 ? actual : "", s:XLSX_STYLE.CELL },
      { v: idx===0 ? tpl.dailyTarget : "", s:XLSX_STYLE.CELL },
      { v: idx===0 ? tpl.monthTarget : "", s:XLSX_STYLE.CELL },
      { v: lv.level, s:XLSX_STYLE.CELL },
      { v: lv.name, s:XLSX_STYLE.CELL_LEFT },
      { v: lv.score, s:XLSX_STYLE.CELL },
      { v: r2(targetQty), s:XLSX_STYLE.CELL },
      { v: j, s:XLSX_STYLE.CELL },
      { v: r4(j/targetQty), s:XLSX_STYLE.CELL },
      { v: doneScore, s:XLSX_STYLE.CELL },
      { v: lv.minutes, s:XLSX_STYLE.CELL },
      { v: r2(lv.minutes/60), s:XLSX_STYLE.CELL },
      { v: r2(lv.minutes/480), s:XLSX_STYLE.CELL },
    ]);
  });
  // 汇总行
  const sumRow = Array(15).fill(null).map(()=>({ v:"", s:XLSX_STYLE.SUM }));
  sumRow[6] = { v:"每月工作完成率", s:XLSX_STYLE.SUM };
  sumRow[10] = { v: r4(totalDoneScore/tpl.monthTarget), s:XLSX_STYLE.SUM };
  sumRow[11] = { v: totalDoneScore, s:XLSX_STYLE.SUM };
  rows.push(sumRow);

  const merges = [];
  ["A","B","C","D","E"].forEach(c=>merges.push(`${c}${startRow}:${c}${endRow}`));
  let segStart = startRow;
  for(let i=1;i<=levels.length;i++){
    const prev = levels[i-1].level;
    const cur = i<levels.length ? levels[i].level : null;
    if(cur!==prev){
      const segEnd = startRow + i - 1;
      if(segEnd>segStart) merges.push(`F${segStart}:F${segEnd}`);
      segStart = startRow + i;
    }
  }
  return buildXlsx([{ name:"工作量计算总表", rows, merges }]);
}

// 图片分类导出：姓名/档位文件夹/真实图片，返回 zip
function buildImgZip(month, targetUser){
  const roleKey = roleKeyOf(targetUser);
  const levels = ruleLevels(roleKey);
  const files = [], seen = {};
  const folderOf = (lv, idx)=>`${targetUser.name}/${idx}-${lv.name}（${lv.score}分）`;
  // 先放全部档位的空目录，保证结构完整
  levels.forEach((lv,idx)=>files.push({ name: folderOf(lv,idx)+"/", data: Buffer.alloc(0) }));
  const folderMap = {};
  levels.forEach((lv,idx)=>{ folderMap[lv.id] = folderOf(lv,idx); });
  WORK.items.forEach(it=>{
    if(it.ownerId!==targetUser.id || (it.date||"").slice(0,7)!==month) return;
    if(!it.imageUrl) return;
    const folder = folderMap[it.ruleId] || `${targetUser.name}/其它（未匹配档位）`;
    const fp = path.normalize(path.join(UPLOAD_DIR, it.imageUrl.replace(/^\/uploads/,"")));
    if(!fp.startsWith(UPLOAD_DIR) || !fs.existsSync(fp)) return;
    let base = path.basename(fp);
    let key = folder+"/"+base, n = 1;
    while(seen[key]){
      const ext = path.extname(base);
      key = folder+"/"+path.basename(base,ext)+"_"+n+ext; n++;
    }
    seen[key] = 1;
    files.push({ name:key, data: fs.readFileSync(fp) });
  });
  return makeZip(files);
}

/* ================= 问题反馈 ================= */
// 谁能看到全部反馈：超管 / 管理员职称 / 拥有账号管理权限者
function canSeeAllFeedback(user) {
  return isSuperUser(user) || (user && user.roleId === "role_admin") || can(user, "admin.users");
}
// 按用户裁剪反馈列表：管理者看全部，普通成员只看自己提交的
function feedbacksFor(user) {
  const all = Array.isArray(DB.feedbacks) ? DB.feedbacks : [];
  return canSeeAllFeedback(user) ? all.slice().sort((a, b) => new Date(b.at) - new Date(a.at))
    : all.filter((f) => f.by === user.id).sort((a, b) => new Date(b.at) - new Date(a.at));
}

function applyAction(user, body) {
  const { action, orderId, payload = {} } = body;
  const o = DB.orders.find((x) => x.id === orderId);
  const who = user.name;

  switch (action) {
    /* ---------- 保存个人界面偏好（仅本人账号，跨设备记忆；懒初始化兼容旧数据） ---------- */
    case "save_prefs": {
      const p = payload.prefs;
      if (!p || typeof p !== "object") return { ok: false, error: "参数无效" };
      DB.userPrefs = DB.userPrefs || {};
      const next = Object.assign({}, DB.userPrefs[user.id] || {});
      if (p.orderFilter && typeof p.orderFilter === "object") {
        const f = {};
        ["status", "q", "priority", "time", "type", "assignee", "requester", "cf", "ct", "df", "dt"].forEach((k) => {
          f[k] = String(p.orderFilter[k] == null ? "" : p.orderFilter[k]).slice(0, 100);
        });
        f.page = Math.max(1, Math.floor(Number(p.orderFilter.page) || 1));
        next.orderFilter = f;
      }
      if (p.orderSort && typeof p.orderSort === "object" && p.orderSort.key)
        next.orderSort = { key: String(p.orderSort.key).slice(0, 30), dir: p.orderSort.dir === "asc" ? "asc" : "desc" };
      if ([10, 20, 50, 100].includes(Number(p.pageSize))) next.pageSize = Number(p.pageSize);
      if (Array.isArray(p.ordCols)) next.ordCols = p.ordCols.map((x) => String(x).slice(0, 30)).slice(0, 20);
      if (Number.isFinite(Number(p.sheetZoom))) next.sheetZoom = Math.min(1.5, Math.max(0.5, Number(p.sheetZoom)));
      if (p.workTable === "计生" || p.workTable === "情趣") next.workTable = p.workTable;
      // 个人菜单收藏：只是展示偏好，仅允许白名单内的菜单 id，不携带任何权限含义
      if (Array.isArray(p.menuFavs)) {
        const s = new Set(), out = [];
        for (const x of p.menuFavs) {
          const k = String(x || "");
          if (!MENU_ID_SET.has(k) || s.has(k)) continue;
          s.add(k); out.push(k);
          if (out.length >= 30) break;
        }
        next.menuFavs = out;
      }
      // 个人侧边栏排序：纯展示偏好，仅白名单菜单 id；分组归属必须指向当前存在的分组
      if (Array.isArray(p.menuOrder)) {
        const s = new Set(), out = [];
        for (const x of p.menuOrder) {
          const k = String(x || "");
          if (!MENU_ID_SET.has(k) || k === MENU_PINNED || s.has(k)) continue;
          s.add(k); out.push(k);
          if (out.length >= MENU_GROUPABLE_IDS.length) break;
        }
        next.menuOrder = out; // 空数组 = 恢复默认排序
      }
      if (p.menuGroupOf && typeof p.menuGroupOf === "object" && !Array.isArray(p.menuGroupOf)) {
        const validGroups = new Set(menuConfigFor().groups.map((g) => g.id));
        const m = {}; let n = 0;
        for (const [k, v] of Object.entries(p.menuGroupOf)) {
          if (n >= MENU_GROUPABLE_IDS.length) break;
          if (!MENU_ID_SET.has(k) || k === MENU_PINNED || !validGroups.has(String(v || ""))) continue;
          m[k] = String(v); n++;
        }
        next.menuGroupOf = m; // 空对象 = 恢复默认分组
      }
      if (p.ordColWidths && typeof p.ordColWidths === "object") {
        const w = {}; let n = 0;
        for (const [k, v] of Object.entries(p.ordColWidths)) {
          if (n >= 20) break;
          const num = Number(v);
          if (typeof k === "string" && k.length <= 20 && Number.isFinite(num)) { w[k] = Math.min(600, Math.max(40, Math.round(num))); n++; }
        }
        next.ordColWidths = w;
      }
      DB.userPrefs[user.id] = next;
      saveDB();
      return { ok: true };
    }
    /* ---------- 清空当前账号的需求者历史 ---------- */
    case "clear_requester_history": {
      if (DB.requesterHistory && DB.requesterHistory[user.id]) {
        delete DB.requesterHistory[user.id];
        saveDB();
      }
      return { ok: true };
    }
    /* ---------- 数据看板：保存（覆盖）某月快照 ---------- */
    case "save_analytics_snapshot": {
      if (!can(user, "admin.data")) return { ok: false, error: "无权保存看板数据" };
      const month = String(payload.month || "").slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(month)) return { ok: false, error: "月份无效" };
      WORK.analyticsSnapshots[month] = buildAnalyticsSnapshot(month);
      saveWork();
      return { ok: true, month };
    }
    /* ---------- 创建 ---------- */
    case "create_order": {
      if (!can(user, "create")) return { ok: false, error: "无权创建工单" };
      const req = ["title", "sheetCount"];
      for (const f of req) {
        if (payload[f] === undefined || payload[f] === null || String(payload[f]).trim() === "")
          return { ok: false, error: "必填项缺失：" + f };
      }
      // 下单时直接派单：主管理员可派全体，部门负责人只能派本组
      const assigneeName = String(payload.assignee || "").trim();
      if (assigneeName) {
        const canAll = isSuperUser(user) || can(user, "admin.grant");
        const canTeam = !!(user.isLead && user.team);
        if (!canAll && !canTeam) return { ok: false, error: "你无权在下单时直接派单，请走正常受理流程" };
        const target = (DB.members || []).find((m) => m.name === assigneeName);
        if (!target) return { ok: false, error: "指派对象不存在" };
        if (!canAll && target.team !== user.team)
          return { ok: false, error: "部门负责人只能给本组成员派单" };
        if (memberKind(target) === "render")
          return { ok: false, error: "新工单直接派单进入「待设计」，只能派给平面组成员；建模派单请在渲染阶段操作" };
      }
      // 需求者（下单人）：默认当前登录人，可改；同时记入该账号历史
      const requester = String(payload.requester || "").trim() || who;
      rememberRequester(user.id, requester);
      rememberNewOrderForm(user.id, payload);
      const id = nextOrderId();
      const now = new Date().toISOString();
      // 排单工期：按设计类型 + 是否需要建模 自动计算，不再手填期望交付
      const needModel = payload.needModeling === true || payload.needModeling === "是";
      const durationDays = designDuration(payload.designType, needModel);
      let due = addWorkDaysISO(now, durationDays); // 按工作日排期，自动跳过周末与放假日
      // 管理者安排内部任务时可指定要求完成日期
      if (payload.dueDate) {
        const custom = new Date(payload.dueDate);
        if (!isNaN(custom)) due = custom.toISOString();
      }
      // 流程（指南口径）：
      //   ① 管理者手动指派 → 直接派给指定人，进「待设计」等本人确认
      //   ② 运营普通下单 → 按工单所属项目查分工表,自动派给该项目平面负责人,进「待设计」等本人确认
      //   ③ 项目无负责人配置/负责人无效 → 兜底挂平面主管名下,状态「待接单」,由主管在派单台派单
      const flatLead = (DB.members || []).find((m) => m.team === "平面组" && m.isLead);
      let projLeadName = "";
      if (!assigneeName) {
        const candidate = leadForProject(payload.projectGroup, "design");
        const leadMember = (DB.members || []).find((m) => m.name === candidate);
        // 负责人必须是平面组成员，避免分工表误配到建模人员或已删除成员
        if (leadMember && memberKind(leadMember) === "design") projLeadName = candidate;
      }
      const finalAssignee = assigneeName || projLeadName || (flatLead ? flatLead.name : "");
      const autoAssignedByProject = !assigneeName && !!projLeadName;
      // 双角色责任人：按最终接手人的成员归属记设计/渲染
      let designer = "", renderer = "";
      if (finalAssignee) {
        const tgt = (DB.members || []).find((m) => m.name === finalAssignee);
        if (memberKind(tgt) === "render") renderer = finalAssignee; else designer = finalAssignee;
      }
      const no = {
        id,
        title: payload.title, desc: payload.desc || "",
        createdBy: who, createdAt: now,
        requester,
        department: requester,
        projectGroup: payload.projectGroup || "天猫旗舰店",
        designType: payload.designType || "详情页",
        goodsLevel: payload.goodsLevel || "A级",
        sheetCount: Number(payload.sheetCount) || 1,
        sizeSpec: payload.sizeSpec || "",
        needModeling: needModel,
        durationDays,
        expectedDelivery: due,
        priority: payload.priority || "普通货品",
        urgentReason: payload.urgentReason || "",
        remark: payload.remark || "",
        workTable: payload.workTable === "计生" ? "计生" : "情趣",
        estimateHours: durationDays * 8, estimatedStart: now, deadline: due,
        assignee: finalAssignee, collaborators: [],
        designer, renderer,
        status: (assigneeName || projLeadName) ? "待设计" : "待接单", version: 1,
        suspendedAt: null, suspendReason: "", suspendedTotal: 0,
        startedAt: null, completedAt: null, submittedAt: null,
        reviewInfo: null, acceptInfo: null,
        renderReview: null, designReview: null,
        renderDelivery: { images: [], sharePath: "" },
        designDelivery: { images: [], sharePath: "" },
        deliveryPath: "", previewImages: [],
        reworkCount: 0, reworkRecords: [],
        changeRequests: [], subOrders: [],
        logs: [], actualHours: 0,
        attachments: payload.attachments || [],
      };
      addLog(no, who, "创建工单", assigneeName
        ? `提交需求并直接指派给 ${assigneeName}，等待本人确认开始`
        : (autoAssignedByProject
          ? `提交需求，按项目分工自动派给 ${projLeadName}（${payload.projectGroup} 负责人），等待本人确认开始`
          : (finalAssignee ? `提交需求，项目无负责人配置，暂挂平面主管 ${finalAssignee}` : "提交需求，等待平面主管接单")));
      if (assigneeName) addLog(no, who, "指派", `分配给 ${assigneeName}`);
      if (autoAssignedByProject) addLog(no, who, "自动派单", `项目「${payload.projectGroup}」分工负责人 ${projLeadName}，系统自动派单并进入待设计`);
      DB.orders.push(no);
      saveDB();
      return { ok: true, orderId: id };
    }

    /* ---------- ① 派给平面组员：待接单 → 设计中 ---------- */
    case "dispatch": {
      if (!can(user, "dispatch")) return { ok: false, error: "无权派单" };
      if (!o || o.status !== "待接单") return { ok: false, error: "工单状态不允许派单" };
      const to = String(payload.assignee || "").trim();
      if (!to) return { ok: false, error: "请选择平面组员" };
      const target = (DB.members || []).find((m) => m.name === to);
      if (!target) return { ok: false, error: "组员不存在" };
      const canAll = isSuperUser(user) || can(user, "admin.grant");
      if (!canAll) {
        if (!(user.isLead && user.team)) return { ok: false, error: "无权派单" };
        if (target.team !== user.team) return { ok: false, error: "只能给本组成员派单" };
      }
      o.assignee = to;
      o.designer = to;
      o.status = "待设计";
      addLog(o, who, "派给平面组员", `分配给 ${to}，等待本人确认开始`);
      saveDB();
      return { ok: true, status: o.status };
    }

    /* ---------- ② 组员点「需要建模」：待设计/设计中 → 待渲染（等建模），按项目自动派给建模负责人 ---------- */
    case "request_model": {
      if (!can(user, "model")) return { ok: false, error: "无权发起建模" };
      if (!o || !["待设计", "设计中"].includes(o.status)) return { ok: false, error: "工单状态不允许发起建模" };
      if (o.renderer || o.renderReview) return { ok: false, error: "该单已完成过渲染，不能重复发起建模" };
      if (o.assignee && o.assignee !== who && !isSuperUser(user) && !can(user, "admin.grant"))
        return { ok: false, error: "仅责任人可发起建模" };
      if (!leadStageOK(user, o)) return { ok: false, error: "主管只能按本组身份做单（平面主管走平面线、建模主管走建模线）" };
      // 渲染编号必填但不限制格式；填完即确认需要建模并自动派单
      const rn = normalizeRenderNo(payload.renderNo);
      if (!rn.ok) return { ok: false, error: rn.error };
      // 优先按项目分工的建模负责人派单，未配置则回退建模主管
      let modelOwner = leadForProject(o.projectGroup, "model");
      if (!modelOwner) {
        const lead = (DB.members || []).find((m) => m.team === "建模组" && m.isLead);
        modelOwner = lead ? lead.name : "";
      }
      o.status = "待渲染";
      o.needModeling = true;
      o.renderNo = rn.value;            // 任意非空编号内容，如「1、3」「T-024」
      o.assignee = modelOwner;          // 建模人员待办据此识别为自己的单
      o.renderer = modelOwner;          // 建模进度显示「排单中」
      o.modelRequestedAt = new Date().toISOString();
      o.modelRequestedBy = who;
      addLog(o, who, "需要建模", `渲染编号 ${rn.value}；${modelOwner ? `按项目自动派给建模负责人 ${modelOwner}，等待开始` : "等待建模主管派单"}`);
      saveDB();
      return { ok: true, status: o.status, renderNo: o.renderNo, modelOwner };
    }

    /* ---------- ③ 建模主管派给建模组员：渲染中 ---------- */
    case "dispatch_model": {
      if (!can(user, "assignmodel")) return { ok: false, error: "无权派建模单" };
      if (!o || o.status !== "待渲染") return { ok: false, error: "工单状态不允许派建模单" };
      const to = String(payload.assignee || "").trim();
      if (!to) return { ok: false, error: "请选择建模组员" };
      const target = (DB.members || []).find((m) => m.name === to);
      if (!target) return { ok: false, error: "组员不存在" };
      const canAll = isSuperUser(user) || can(user, "admin.grant");
      if (!canAll) {
        if (!(user.isLead && user.team === "建模组")) return { ok: false, error: "无权派建模单" };
        if (target.team !== "建模组") return { ok: false, error: "只能派给建模组成员" };
      }
      o.assignee = to;
      o.renderer = to;
      addLog(o, who, "派给建模组员", `分配给 ${to}，等待本人确认开始`);
      saveDB();
      return { ok: true, status: o.status };
    }

    /* ---------- 责任人确认开始：待设计 → 设计中，待渲染 → 渲染中 ---------- */
    case "start": {
      if (!can(user, "start")) return { ok: false, error: "无权开始" };
      if (!o) return { ok: false, error: "工单不存在" };
      const now = new Date().toISOString();
      if (o.assignee && o.assignee !== who && !isSuperUser(user) && !can(user, "admin.grant"))
        return { ok: false, error: "仅当前责任人可开始" };
      if (!leadStageOK(user, o)) return { ok: false, error: "主管只能按本组身份做单（平面主管走平面线、建模主管走建模线）" };
      // 规则 E：兜底挂主管名下的「待接单」单，主管可直接开始做（不派给别人），进入设计中
      if (o.status === "待接单") {
        o.status = "设计中";
        o.designer = o.designer || who;
        o.startedAt = o.startedAt || now;
        addLog(o, who, "接单开始设计", "兜底单由主管本人承接，进入设计中");
        saveDB();
        return { ok: true, status: o.status };
      }
      if (o.status === "待设计") {
        o.status = "设计中";
        o.startedAt = o.startedAt || now;
        addLog(o, who, "确认开始设计", "进入设计中");
      } else if (o.status === "待渲染") {
        if (!o.renderer) return { ok: false, error: "请等待主管派单" };
        o.status = "渲染中";
        o.renderStartedAt = o.renderStartedAt || now;
        addLog(o, who, "确认开始渲染", "进入渲染中");
      } else {
        return { ok: false, error: "当前状态不允许开始" };
      }
      saveDB();
      return { ok: true, status: o.status };
    }

    /* ---------- ④ 制作完成：建模交回平面终稿 / 平面直接交付完成（无质检环节） ---------- */
    case "submit": {
      if (!can(user, "submit")) return { ok: false, error: "无权提交" };
      if (!o) return { ok: false, error: "工单不存在" };
      if (o.assignee && o.assignee !== who && !isSuperUser(user) && !can(user, "admin.grant"))
        return { ok: false, error: "仅当前责任人可提交" };
      if (!leadStageOK(user, o)) return { ok: false, error: "主管只能按本组身份做单（平面主管走平面线、建模主管走建模线）" };
      const note = String(payload.note || "").trim();
      // 建模完成标记优先：兼容历史导入数据中 renderReview 已置但 status 仍停在渲染阶段的单
      const renderHandedBack = !!(o.renderReview || o.renderDoneAt);
      const isRenderSubmit = o.status === "渲染中" && !renderHandedBack;
      // 建模交回后平面直接处于「设计中」；历史数据可能停在「待设计/待渲染/渲染中」，同样允许交终稿
      const isDesignSubmit = o.status === "设计中"
        || (renderHandedBack && ["待设计", "待渲染", "渲染中"].includes(o.status));
      const delivery = isRenderSubmit ? o.renderDelivery
        : isDesignSubmit ? o.designDelivery : null;
      if (!delivery || !Array.isArray(delivery.images) || delivery.images.length === 0 || !delivery.sharePath)
        return { ok: false, error: "请先上传图片并填写共享盘地址，再提交" };
      const now = new Date().toISOString();
      // 指南字段只在渲染提交环节写入；建模交回后编号与统计锁定，平面终稿提交不再覆盖
      if (isRenderSubmit) {
        if (payload.renderNo !== undefined && String(payload.renderNo).trim()) {
          const rnSubmit = normalizeRenderNo(payload.renderNo);
          if (!rnSubmit.ok) return { ok: false, error: rnSubmit.error };
          o.renderNo = rnSubmit.value;
        }
        if (payload.modelMinutes !== undefined) o.modelMinutes = Math.max(0, Math.min(100000, Number(payload.modelMinutes) || 0));
        if (payload.renderCount !== undefined) o.renderCount = Math.max(0, Math.min(9999, Number(payload.renderCount) || 0));
      }
      if (isRenderSubmit) {
        // 建模完成 → 交回平面：工单直接进入「设计中」，平面进度从「等建模」变「设计中」，可由原平面直接上传终稿提交
        o.status = "设计中";
        o.assignee = o.designer || o.modelRequestedBy || "";
        o.startedAt = o.startedAt || now;   // 若平面此前未点过开始，交回时起算工时
        o.renderDoneAt = now;
        o.renderReview = o.renderReview || { at: now };
        addLog(o, who, "建模完成交回平面", note || "建模完成，交回平面做终稿");
      } else if (isDesignSubmit) {
        // 平面终稿完成 → 直接交付完成（系统内不设终稿质检）
        o.status = "已完成";
        o.submittedAt = o.submittedAt || now;
        o.completedAt = now;
        o.actualHours = o.startedAt
          ? Math.max(0, hoursBetween(o.startedAt, o.completedAt) - (o.suspendedTotal || 0) / 3600000)
          : 0;
        addLog(o, who, "交付完成", note || "平面终稿完成，工单结束");
        generateWorkItems(o, user);
      } else {
        return { ok: false, error: "当前状态不允许提交" };
      }
      saveDB();
      return { ok: true, status: o.status };
    }

    /* ---------- 品质审核环节已取消（沟通确认在钉钉进行），保留入口仅作停用提示 ---------- */
    case "review": {
      return { ok: false, error: "品质审核环节已取消，请在钉钉沟通确认" };
    }

/* ---------- 保存交付物（图片列表 + 共享盘地址） ---------- */
    case "save_delivery": {
      if (!can(user, "submit") && !can(user, "start")) return { ok: false, error: "无权保存交付物" };
      if (!o) return { ok: false, error: "工单不存在" };
      const kind = payload.kind === "design" ? "design" : payload.kind === "photo" ? "photo" : "render";
      if (kind !== "photo" && o.assignee && o.assignee !== who && !isSuperUser(user) && !can(user, "admin.grant"))
        return { ok: false, error: "仅当前责任人可保存交付物" };
      // 建模已交回：渲染交付物锁定，平面责任人也不能再改；管理员例外
      if (kind === "render" && (o.renderReview || o.renderDoneAt) && !isSuperUser(user) && !can(user, "admin.grant"))
        return { ok: false, error: "渲染已交回平面，渲染交付物已锁定" };
      const images = Array.isArray(payload.images) ? payload.images : [];
      const cleanImages = images.map((u) => String(u || "").trim()).filter(Boolean);
      const sharePath = String(payload.sharePath || "").trim();
      const field = kind === "render" ? "renderDelivery" : kind === "photo" ? "photoDelivery" : "designDelivery";
      // 对比删除前后的图片列表：被移除的图片连物理文件一起进回收站（可还原）
      const oldImages = (o[field] && Array.isArray(o[field].images)) ? o[field].images.slice() : [];
      const removedImages = oldImages.filter((u) => u && !cleanImages.includes(u));
      let trashed = 0;
      for (const u of removedImages) {
        try {
          // 仍被其它字段/工单/工作记录引用时不移动物理文件，只存数据引用快照，避免别处破图
          const shared = urlStillReferenced(u, { orderId: o.id, field });
          addToTrash({
            kind: "delivery_image",
            label: `${o.title || "工单"} · ${kind === "render" ? "建模图" : kind === "photo" ? "摄影图" : "平面图"}${shared ? "（多处共用，仅记录引用）" : ""}`,
            deletedBy: who,
            payload: { orderId: o.id, field, imageUrl: u, shared },
            files: shared ? [] : [{ url: u }],
          });
          trashed++;
        } catch (e) { console.warn("[trash] 交付图入站失败:", e.message); }
      }
      o[field] = { images: cleanImages, sharePath };
      addLog(o, who, kind === "render" ? "更新渲染交付物" : kind === "photo" ? "更新摄影交付物" : "更新平面交付物",
        `图片 ${cleanImages.length} 张${sharePath ? `，地址 ${sharePath}` : ""}${trashed ? `，移除 ${trashed} 张已进回收站` : ""}`);
      saveDB();
      return { ok: true, status: o.status, trashed };
    }

    case "save_photo": {
      if (!can(user, "submit") && !can(user, "start") && !isSuperUser(user)) return { ok: false, error: "无权保存摄影进度" };
      if (!o) return { ok: false, error: "工单不存在" };
      const pstatus = ["待摄影", "进行中", "已完成"].includes(payload.status) ? payload.status : "待摄影";
      const pwho = String(payload.who || "").trim();
      const pstart = String(payload.startedAt || "").trim() || null;
      const pend = String(payload.completedAt || "").trim() || null;
      o.photo = { who: pwho, status: pstatus, startedAt: pstart, completedAt: pend };
      addLog(o, who, "更新摄影进度", `${pstatus}${pwho ? "，" + pwho : ""}`);
      saveDB();
      return { ok: true };
    }

/* ---------- 需求变更 ---------- */
    case "change_request": {
      // 运营下单后不再有任何操作入口：即便被单独授予 change 也不允许
      if (resolveRole(user) && resolveRole(user).id === "role_yunying") return { ok: false, error: "运营下单后不可再操作工单" };
      if (!can(user, "change")) return { ok: false, error: "无权发起变更" };
      if (!o || o.status === "已完成") return { ok: false, error: "工单状态不允许变更" };
      if (!canSeeOrderServer(user, o)) return { ok: false, error: "只能变更自己创建或指派给自己的工单" };
      const reason = String(payload.reason || "").trim();
      if (!reason) return { ok: false, error: "必须填写变更原因" };
      const impact = payload.impact || "工期不变";
      o.version += 1;
      o.changeRequests.push({ id: uid(), at: new Date().toISOString(), by: who, reason, impact, status: "已确认" });
      if (impact.includes("顺延") && o.deadline) {
        const d = impact.includes("1-2") ? 2 : 5;
        o.deadline = addWorkDaysISO(o.deadline, d); // 顺延按工作日
      }
      addLog(o, who, "需求变更", `${reason}（${impact}），版本升至 v${o.version}`);
      saveDB();
      return { ok: true, version: o.version };
    }

    /* ---------- 转派 ---------- */
    case "reassign": {
      if (!can(user, "reassign")) return { ok: false, error: "无权转派" };
      if (!o || o.status === "已完成") return { ok: false, error: "工单状态不允许转派" };
      const to = String(payload.to || "").trim();
      const note = String(payload.note || "").trim();
      if (!to) return { ok: false, error: "请选择转派人" };
      if (!note) return { ok: false, error: "请填写交接说明" };
      const target = (DB.members || []).find((m) => m.name === to);
      if (!target) return { ok: false, error: "转派对象不存在" };
      const isRenderStage = (o.status === "渲染中" || o.status === "待渲染");
      const wantTeam = isRenderStage ? "建模组" : "平面组";
      // 写死规则 D 第 4 条：平面主管只管平面的单、建模主管只管建模的单，两者严格隔开；
      // 管理员/超管为权限例外。校验操作者本人所属组，不能只看工单阶段。
      const canAll = isSuperUser(user) || can(user, "admin.grant");
      if (!canAll && !(user.isLead && user.team === wantTeam))
        return { ok: false, error: "仅" + wantTeam + "主管可重新分配本组工单（平面/建模分配权严格隔开）" };
      if (target.team !== wantTeam)
        return { ok: false, error: "只能转派给同组（" + wantTeam + "）成员，避免跨组错位" };
      const from = o.assignee || "未分配";
      o.assignee = to;
      if (isRenderStage) { o.renderer = to; o.status = "待渲染"; }
      else { o.designer = to; o.status = "待设计"; }
      addLog(o, who, "重新分配", `${from} → ${to}：${note}，等待新人确认开始`);
      saveDB();
      return { ok: true };
    }

    /* ---------- 撤销：按快照回滚 开始/派单/转派（审核不纳入，避免孤儿工作记录） ---------- */
    case "undo_order": {
      if (!o) return { ok: false, error: "工单不存在" };
      const kind = String(payload.kind || "");
      const snap = payload.snap || {};
      // 写死规则 D：撤销「重新分配」同样按主管本人所属组隔离，避免绕过 reassign 的身份校验
      const undoTeam = (o.status === "渲染中" || o.status === "待渲染") ? "建模组" : "平面组";
      const undoCanAll = isSuperUser(user) || can(user, "admin.grant");
      const allowed = undoCanAll
        || (kind === "start" && can(user, "start"))
        || (kind === "reassign" && can(user, "reassign") && user.isLead && user.team === undoTeam)
        || (kind === "dispatch" && (can(user, "dispatch") || can(user, "assignmodel")));
      if (!allowed) return { ok: false, error: "无权撤销该操作" };
      const fields = ["status", "assignee", "renderer", "designer", "startedAt", "renderStartedAt"];
      fields.forEach((f) => { if (snap[f] !== undefined) o[f] = snap[f]; });
      const label = kind === "reassign" ? "重新分配" : kind === "dispatch" ? "派单" : "开始";
      addLog(o, who, "撤销" + label, "回滚到操作前状态（留痕）");
      saveDB();
      return { ok: true };
    }

    /* ---------- 工作条目：保存图片/档位/分值/备注/优秀 ---------- */
    case "save_score_rules": {
      if (isSuperUser(user)) {
        WORK.scoreRules = normalizeScoreRules(payload.scoreRules);
        saveWork();
        return { ok: true };
      }
      if (!user.isLead) return { ok: false, error: "仅管理员与部门主管可调整绩效模板" };
      const allowedKey = user.team === "建模组" ? "jianmo" : "sheji";
      const otherKey = allowedKey === "jianmo" ? "sheji" : "jianmo";
      const inRoles = (payload.scoreRules && payload.scoreRules.roles) || {};
      // 主管只能提交本专业线，夹带其他线直接拒绝
      if (Object.keys(inRoles).some((k) => k !== allowedKey)) {
        return { ok: false, error: "无权调整其他部门的绩效模板" };
      }
      const oldRoles = (WORK.scoreRules && WORK.scoreRules.roles) || {};
      // 未授权的另一条线原样保留，防止被清空
      const merged = { roles: {
        [allowedKey]: inRoles[allowedKey] || {},
        [otherKey]: oldRoles[otherKey] || {},
      } };
      WORK.scoreRules = normalizeScoreRules(merged);
      saveWork();
      return { ok: true };
    }
    case "save_work_item": {
      const it = WORK.items.find((x) => x.id === payload.id);
      if (!it) return { ok: false, error: "条目不存在" };
      if (it.ownerId !== user.id && !isSuperUser(user) && !can(user, "admin.grant"))
        return { ok: false, error: "只能编辑自己的工作条目" };
      if (isMonthLocked((it.date || "").slice(0, 7)))
        return { ok: false, error: "该月已锁定，不可修改" };
      if (payload.imageType !== undefined) it.imageType = String(payload.imageType);
      if (payload.projectGroup !== undefined) it.projectGroup = String(payload.projectGroup);
      if (payload.imageUrl !== undefined) {
        const newUrl = String(payload.imageUrl);
        const oldUrl = it.imageUrl;
        // 图片被清空或替换：旧图连物理文件进回收站（可还原）
        if (oldUrl && oldUrl.startsWith("/uploads/") && oldUrl !== newUrl) {
          try {
            const shared = urlStillReferenced(oldUrl, { itemId: it.id });
            addToTrash({
              kind: "work_image",
              label: "工作记录图片（" + (it.date || "") + "）" + (shared ? "（多处共用，仅记录引用）" : ""),
              deletedBy: user.name,
              payload: { itemId: it.id, imageUrl: oldUrl, shared },
              files: shared ? [] : [{ url: oldUrl }],
            });
          } catch (e) { console.warn("[trash] 工作图入站失败:", e.message); }
        }
        it.imageUrl = newUrl;
      }
      if (payload.note !== undefined) it.note = String(payload.note);
      if (payload.excellent !== undefined) it.excellent = !!payload.excellent;
      // featured：入选公开「优秀图片」，仅管理者可设置；个人自选 excellent 不会自动上墙
      if (payload.featured !== undefined) {
        if (!isSuperUser(user) && !can(user, "admin.grant"))
          return { ok: false, error: "只有管理者能将图片入选优秀图片" };
        it.featured = !!payload.featured;
      }
      if (payload.ruleId !== undefined) {
        it.ruleId = String(payload.ruleId);
        // 档位按条目所有者的角色模板解析，保证管理者代打分也正确
        const itemOwner = USERS.find((u) => u.id === it.ownerId) || user;
        const rk = ruleLevels(roleKeyOf(itemOwner)).find((r) => r.id === it.ruleId)
          || Object.values(WORK.scoreRules.roles || {}).flatMap((r) => r.levels || []).find((r) => r.id === it.ruleId);
        if (rk) { it.score = rk.score; it.manual = false; }
      }
      if (payload.score !== undefined && payload.score !== "") {
        const newScore = Number(payload.score) || 0;
        if (newScore !== it.score) {
          it.adjustments = Array.isArray(it.adjustments) ? it.adjustments : [];
          it.adjustments.push({
            id: uid(), at: new Date().toISOString(),
            by: user.name, byId: user.id,
            from: it.score, to: newScore,
            reason: String(payload.reason || ""),
          });
        }
        it.score = newScore; it.manual = true;
      }
      it.updatedAt = new Date().toISOString();
      saveWork();
      return { ok: true };
    }
    /* ---------- 删除工作条目（同时删磁盘文件） ---------- */
    case "delete_work_item": {
      const it = WORK.items.find((x) => x.id === payload.id);
      if (!it) return { ok: false, error: "条目不存在" };
      if (it.ownerId !== user.id && !isSuperUser(user) && !can(user, "admin.grant"))
        return { ok: false, error: "只能删除自己的工作条目" };
      if (isMonthLocked((it.date || "").slice(0, 7)))
        return { ok: false, error: "该月已锁定，不可删除" };
      // 先完整快照 + 移动文件到回收站，再删数据（不再硬删文件）
      const snap = JSON.parse(JSON.stringify(it));
      const fileRefs = [];
      const collect = (x, d) => {
        if (d > 6 || !x) return;
        if (typeof x === "string") { if (x.startsWith("/uploads/")) fileRefs.push({ url: x }); return; }
        if (Array.isArray(x)) { x.forEach((v) => collect(v, d + 1)); return; }
        if (typeof x === "object") Object.keys(x).forEach((k) => collect(x[k], d + 1));
      };
      collect(it, 0);
      const trashEntry = addToTrash({
        kind: "work_item",
        label: (it.note || it.designType || "工作条目") + "（" + (it.date || "") + "）",
        deletedBy: user.name,
        payload: { item: snap },
        files: fileRefs,
      });
      WORK.items = WORK.items.filter((x) => x.id !== payload.id);
      saveWork();
      return { ok: true, trashed: true, trashId: trashEntry.id };
    }
    /* ---------- 手动新增工作条目（无订单的其它工作） ---------- */
    case "add_work_item": {
      const now = new Date().toISOString();
      if (isMonthLocked(String(payload.date || now).slice(0, 7)))
        return { ok: false, error: "该月已锁定，不可新增" };
      // 管理者可代录到指定员工名下；其他人强制归属本人
      let owner = user;
      if (payload.ownerId && (isSuperUser(user) || can(user, "admin.grant"))) {
        const targetUser = USERS.find((u) => u.id === payload.ownerId);
        if (targetUser) owner = targetUser;
      }
      const it = {
        id: uid(), ownerId: owner.id, ownerName: owner.name,
        orderId: "", orderNo: "",
        date: payload.date || now,
        projectGroup: payload.projectGroup || "", designType: payload.designType || "",
        imageType: payload.imageType || "",
        slotIndex: Number(payload.slotIndex) || 0,
        sheetIndex: 0, imageUrl: "", ruleId: "", score: 0, excellent: false,
        note: String(payload.note || ""), manual: false, locked: false, adjustments: [],
        createdAt: now, updatedAt: now,
      };
      WORK.items.push(it);
      saveWork();
      return { ok: true, itemId: it.id };
    }
    /* ---------- 同一天内交换两个条目的卡槽位置 ---------- */
    /* ---------- 批量删除工单（仅管理员；删除进回收站，保留期内可还原） ---------- */
    case "delete_orders": {
      if (!can(user, "admin.order_ops")) return { ok: false, error: "无工单批量操作权限" };
      const ids = Array.isArray(payload.ids) ? payload.ids.slice(0, 500).map(String) : [];
      if (!ids.length) return { ok: false, error: "未选择工单" };
      const idSet = new Set(ids);
      const targets = DB.orders.filter((o) => idSet.has(o.id));
      if (!targets.length) return { ok: false, error: "选中的工单不存在或已被删除" };
      for (const o of targets) {
        addToTrash({
          kind: "order",
          label: (o.title || o.orderNo || "工单") + "（" + (o.status || "") + "）",
          deletedBy: user.name,
          payload: { order: JSON.parse(JSON.stringify(o)) },
          files: [],
        });
      }
      DB.orders = DB.orders.filter((o) => !idSet.has(o.id));
      const idsPrev = targets.slice(0, 10).map((o) => o.id).join("、") + (targets.length > 10 ? " 等" + targets.length + "张" : "");
      audit(user.name, "批量删除工单", "删除 " + targets.length + " 张（" + idsPrev + "），已移入回收站");
      saveDB();
      return { ok: true };
    }
    case "swap_work_slot": {
      const a = WORK.items.find((x) => x.id === payload.sourceId);
      const b = WORK.items.find((x) => x.id === payload.targetId);
      if (!a || !b) return { ok: false, error: "条目不存在" };
      for (const it of [a, b]) {
        if (it.ownerId !== user.id && !isSuperUser(user) && !can(user, "admin.grant"))
          return { ok: false, error: "只能调整自己的工作条目" };
      }
      if (isMonthLocked((a.date || "").slice(0, 7)))
        return { ok: false, error: "该月已锁定，不可换位" };
      if ((a.date || "").slice(0, 10) !== (b.date || "").slice(0, 10))
        return { ok: false, error: "只能在同一天内换位" };
      const t = a.slotIndex || 0;
      a.slotIndex = b.slotIndex || 0;
      b.slotIndex = t;
      a.updatedAt = b.updatedAt = new Date().toISOString();
      saveWork();
      return { ok: true };
    }

    /* ---------- 日常管理：工作天数 / 表外加分 ---------- */
    case "set_should_days": {
      if (!can(user, "admin.daily")) return { ok: false, error: "无日常管理权限" };
      const month = String(payload.month), days = Number(payload.days);
      if (isMonthLocked(month)) return { ok: false, error: "该月已锁定，不可设置" };
      if (!/^\d{4}-\d{2}$/.test(month) || !(days > 0) || days > 31)
        return { ok: false, error: "天数无效（1–31）" };
      if (!WORK.attendance[month]) WORK.attendance[month] = {};
      WORK.attendance[month].shouldDays = days;
      saveWork();
      return { ok: true };
    }
    case "set_actual_days": {
      if (!can(user, "admin.daily")) return { ok: false, error: "无日常管理权限" };
      const month = String(payload.month), days = Number(payload.days);
      if (isMonthLocked(month)) return { ok: false, error: "该月已锁定，不可设置" };
      const tu = USERS.find((u) => u.id === payload.userId);
      if (!tu) return { ok: false, error: "成员不存在" };
      if (!(days >= 0) || days > 31) return { ok: false, error: "天数无效（0–31）" };
      if (!WORK.attendance[month]) WORK.attendance[month] = {};
      if (!WORK.attendance[month].users) WORK.attendance[month].users = {};
      WORK.attendance[month].users[payload.userId] =
        { actualDays: days, reason: String(payload.reason || "") };
      saveWork();
      return { ok: true };
    }
    case "add_bonus": {
      if (!can(user, "admin.daily")) return { ok: false, error: "无日常管理权限" };
      const tu = USERS.find((u) => u.id === payload.userId);
      if (!tu) return { ok: false, error: "成员不存在" };
      const score = Number(payload.score), month = String(payload.month);
      if (isMonthLocked(month)) return { ok: false, error: "该月已锁定，不可加分" };
      if (!Number.isFinite(score) || score === 0) return { ok: false, error: "加分分值无效" };
      if (!/^\d{4}-\d{2}$/.test(month)) return { ok: false, error: "月份无效" };
      WORK.bonuses.push({
        id: uid(), userId: tu.id, userName: tu.name, month, score,
        reason: String(payload.reason || ""), at: new Date().toISOString(), by: user.name,
      });
      saveWork();
      return { ok: true };
    }
    case "del_bonus": {
      if (!can(user, "admin.daily")) return { ok: false, error: "无日常管理权限" };
      const target = WORK.bonuses.find((b) => b.id === payload.id);
      if (target && isMonthLocked(target.month))
        return { ok: false, error: "该月已锁定，不可删除加分" };
      const before = WORK.bonuses.length;
      WORK.bonuses = WORK.bonuses.filter((b) => b.id !== payload.id);
      if (WORK.bonuses.length === before) return { ok: false, error: "记录不存在" };
      saveWork();
      return { ok: true };
    }

    /* ---------- 月度锁定（封账）/ 解锁 ---------- */
    case "lock_month": {
      if (!can(user, "admin.monthlock")) return { ok: false, error: "无月度锁定权限" };
      const month = String(payload.month);
      if (!MONTH_RE.test(month)) return { ok: false, error: "月份无效" };
      if (WORK.monthLocks[month]) return { ok: false, error: "该月已锁定" };
      WORK.monthLocks[month] = { at: new Date().toISOString(), by: user.name, byId: user.id };
      saveWork();
      return { ok: true };
    }
    case "unlock_month": {
      if (!can(user, "admin.monthlock")) return { ok: false, error: "无月度锁定权限" };
      const month = String(payload.month);
      if (!WORK.monthLocks[month]) return { ok: false, error: "该月未锁定" };
      delete WORK.monthLocks[month];
      saveWork();
      return { ok: true };
    }

    /* ---------- 权限下放 ---------- */
    case "save_perms": {
      if (!can(user, "admin.grant")) return { ok: false, error: "无权配置权限" };
      const { roleId, perms } = payload;
      if (!roleId || !perms || typeof perms !== "object") return { ok: false, error: "权限数据无效" };
      const role = DB.roles.find((x) => x.id === roleId);
      if (!role) return { ok: false, error: "职称不存在" };
      const target = clonePerms(perms);
      // R1：只能授予自己有权 + 自己可下放的权限
      const err1 = assertGrantable(user, target);
      if (err1) return { ok: false, error: err1 };
      // R2：改后该职称下所有成员的权限不得超过自己
      if (!isSuperUser(user)) {
        for (const u of USERS.filter((x) => x.roleId === roleId)) {
          const after = effectivePerms(u); // 先算旧的没意义，直接用新 role.perms 算
          const tmp = clonePerms(target);
          const add = u.permAdd || {}, rem = u.permRemove || {};
          PERM_GROUPS.forEach((g) => {
            Object.keys(add[g] || {}).forEach((k) => { if (add[g][k]) tmp[g][k] = true; });
            Object.keys(rem[g] || {}).forEach((k) => { if (rem[g][k]) tmp[g][k] = false; });
          });
          for (const k of grantedKeys(tmp)) {
            if (!grantedKeys(effectivePerms(user)).has(k))
              return { ok: false, error: "改后成员「" + u.name + "」权限将超过你，禁止" };
          }
          void after;
        }
      }
      role.perms = target;
      audit(user.name, "修改职称权限", `职称「${role.name}」权限已更新`);
      saveDB();
      return { ok: true };
    }
    case "reset_perms": {
      if (!can(user, "admin.grant")) return { ok: false, error: "无权重置权限" };
      DB.roles = defaultRoles();
      USERS.forEach((u) => {
        const role = DB.roles.find((r) => r.name === u.roleName) || DB.roles[0];
        u.roleId = role.id;
        u.permAdd = blankUserPerms();
        u.permRemove = blankUserPerms();
        u.permScope = effectivePerms(u);
      });
      audit(user.name, "重置权限", "职称与个人权限已恢复默认");
      saveUsers();
      saveDB();
      return { ok: true };
    }
    case "grant_perms": {
      if (!can(user, "admin.grant")) return { ok: false, error: "无权下放权限" };
      const { userId, permAdd, permRemove, permScope } = payload;
      const target = USERS.find((x) => x.id === userId);
      if (!target) return { ok: false, error: "用户不存在" };
      const err0 = assertManageable(user, target, { allowSelf: true });
      if (err0 && user.id !== target.id) return { ok: false, error: err0 };
      const newAdd = permAdd || blankUserPerms();
      const newRem = permRemove || blankUserPerms();
      const newScope = permScope || (target.permScope || blankUserPerms());
      // 计算目标改后权限
      const tmp = clonePerms((resolveRole(target) || { perms: emptyPerms() }).perms);
      PERM_GROUPS.forEach((g) => {
        Object.keys(newAdd[g] || {}).forEach((k) => { if (newAdd[g][k]) tmp[g][k] = true; });
        Object.keys(newRem[g] || {}).forEach((k) => { if (newRem[g][k]) tmp[g][k] = false; });
      });
      // R1：目标最终权限必须可由操作者授予
      const err1 = assertGrantable(user, tmp);
      if (err1) return { ok: false, error: err1 };
      // 可下放范围也不得超过操作者可下放范围
      const err2 = assertGrantable(user, newScope);
      if (err2) return { ok: false, error: "可下放范围越权：" + err2 };
      // R3：不能给自己提权
      if (user.id === target.id && !isSuperUser(user)) {
        const before = grantedKeys(effectivePerms(user));
        for (const k of grantedKeys(tmp)) {
          if (!before.has(k)) return { ok: false, error: "不能给自己增加权限" };
        }
        target.grantedBy = target.grantedBy;
      } else {
        target.grantedBy = user.id;
      }
      target.permAdd = newAdd;
      target.permRemove = newRem;
      target.permScope = newScope;
      audit(user.name, "调整个人权限", `对象「${target.name}」权限已更新`);
      saveUsers();
      return { ok: true };
    }

    /* ---------- 问题反馈：提交（所有登录用户） ---------- */
    case "submit_feedback": {
      const text = String(payload.text || "").trim().slice(0, 2000);
      const images = Array.isArray(payload.images) ? payload.images.filter((u) => typeof u === "string" && /^\/uploads\//.test(u)).slice(0, 9) : [];
      if (!text && !images.length) return { ok: false, error: "请填写问题描述或上传截图" };
      if (!Array.isArray(DB.feedbacks)) DB.feedbacks = [];
      const fb = {
        id: uid(),
        by: user.id,
        byName: user.name,
        byUsername: user.username,
        byRole: user.roleName || user.role || "",
        dept: user.dept || "",
        at: new Date().toISOString(),
        text, images,
        status: "open",
        reply: "",
        replyBy: "",
        replyAt: null,
      };
      DB.feedbacks.push(fb);
      audit(user.name, "提交问题反馈", (text || "（仅图片）").slice(0, 60));
      saveDB();
      return { ok: true };
    }

    /* ---------- 问题反馈：标记处理 / 回复（管理员） ---------- */
    case "update_feedback": {
      if (!canSeeAllFeedback(user)) return { ok: false, error: "无权处理反馈" };
      const fb = (DB.feedbacks || []).find((f) => f.id === payload.id);
      if (!fb) return { ok: false, error: "反馈不存在" };
      if (payload.status === "open" || payload.status === "done") fb.status = payload.status;
      if (typeof payload.reply === "string") fb.reply = payload.reply.trim().slice(0, 1000);
      fb.replyBy = user.name;
      fb.replyAt = new Date().toISOString();
      audit(user.name, "处理问题反馈", `${fb.id} → ${fb.status}`);
      saveDB();
      return { ok: true };
    }

    /* ---------- 问题反馈：删除（管理员，进回收站） ---------- */
    case "delete_feedback": {
      if (!canSeeAllFeedback(user)) return { ok: false, error: "无权删除反馈" };
      const idx = (DB.feedbacks || []).findIndex((f) => f.id === payload.id);
      if (idx < 0) return { ok: false, error: "反馈不存在" };
      const fb = DB.feedbacks[idx];
      const files = (fb.images || []).map((u) => ({ url: u }));
      addToTrash({
        kind: "feedback",
        label: `问题反馈（${fb.byName || "成员"}）`,
        deletedBy: user.name,
        payload: { feedback: fb },
        files,
      });
      DB.feedbacks.splice(idx, 1);
      audit(user.name, "删除问题反馈", `${fb.id}（${fb.byName || ""}）`);
      saveDB();
      return { ok: true };
    }

    default:
      return { ok: false, error: "未知操作：" + action };
  }
}

/* ================= 自动备份（成套快照，禁止部分恢复造成数据混合） ================= */
function backupDirNow() {
  const d = (DB && DB.settings && DB.settings.backupDir) || "";
  if (!d) return BACKUP_DIR;
  // 绝对路径直接用；相对路径按项目根目录解析——换机器/搬文件夹后仍跟随项目，不会写死老路径
  return path.isAbsolute(d) ? d : path.resolve(ROOT, d);
}
function backupKeep() {
  const n = DB && DB.settings && Number(DB.settings.backupKeep);
  return n && n > 0 ? n : 30;
}
const BACKUP_KINDS = ["db", "users", "work"];
function backupLiveFile(kind) {
  return kind === "db" ? DB_FILE : kind === "users" ? USERS_FILE : WORK_FILE;
}
function backupStem(tag) { return fmtDay() + (tag ? "-" + tag : ""); }
function backupPath(dir, kind, stem) { return path.join(dir, `${kind}-${stem}.json`); }
function manifestPath(dir, stem) { return path.join(dir, `manifest-${stem}.json`); }
function stemOf(dbName) { return dbName.replace(/^db-/, "").replace(/\.json$/, ""); }
function sha1(buf) { return crypto.createHash("sha1").update(buf).digest("hex"); }

/* ===== 附件备份：SHA1 去重仓库 =====
   设计：所有人员上传的表格/图片/视频/压缩包都落在 UPLOAD_DIR。
   备份时逐文件算 SHA1，内容相同的文件在仓库里只存一份（按 sha1 前两位分桶），
   清单写入 manifest.uploads。这样 30 份备份共享同一批图片，不会 ×30 膨胀。 */
function blobDir(dir) { return path.join(dir, "_blobs"); }
function blobPath(dir, hash) { return path.join(blobDir(dir), hash.slice(0, 2), hash); }
function walkUploads() {
  const out = [];
  if (!fs.existsSync(UPLOAD_DIR)) return out;
  const stack = [UPLOAD_DIR];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) { stack.push(fp); continue; }
      if (!e.isFile()) continue;
      // 跳过系统/临时文件
      if (/(^|\/)(Thumbs\.db|desktop\.ini|\.DS_Store)$/i.test(fp)) continue;
      let size = 0;
      try { size = fs.statSync(fp).size; } catch (e) { continue; }
      out.push({ fp, rel: path.relative(UPLOAD_DIR, fp).replace(/\\/g, "/"), size });
    }
  }
  return out;
}
// 把当前所有上传文件纳入去重仓库，返回写入 manifest 的清单
function snapshotUploads(dir) {
  const files = [];
  let bytes = 0, added = 0;
  const bdir = blobDir(dir);
  if (!fs.existsSync(bdir)) fs.mkdirSync(bdir, { recursive: true });
  for (const it of walkUploads()) {
    let hash, buf;
    try { buf = fs.readFileSync(it.fp); hash = sha1(buf); } catch (e) { continue; }
    const dest = blobPath(dir, hash);
    if (!fs.existsSync(dest)) {
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
        added++;
      } catch (e) { console.warn("[附件备份] 写入仓库失败 " + it.rel + ":", e.message); continue; }
    }
    files.push({ rel: it.rel, sha1: hash, size: it.size });
    bytes += it.size;
  }
  return { count: files.length, bytes, added, files };
}
// 从仓库恢复附件：只补回缺失/损坏的文件，绝不删除当前新增的文件
function restoreUploads(dir, uploadManifest) {
  if (!uploadManifest || !Array.isArray(uploadManifest.files)) return { ok: true, restored: 0, skipped: 0, missingBlobs: 0 };
  let restored = 0, skipped = 0, missingBlobs = 0;
  for (const f of uploadManifest.files) {
    if (typeof f.rel !== "string" || typeof f.sha1 !== "string") continue;
    const rel = path.normalize(f.rel).replace(/^([/\\])+/, "");
    if (rel.split(/[/\\]/).some((s) => s === "..")) continue; // 防目录穿越
    const fp = path.join(UPLOAD_DIR, rel);
    try {
      if (fs.existsSync(fp) && sha1(fs.readFileSync(fp)) === f.sha1) { skipped++; continue; }
    } catch (e) {}
    const blob = blobPath(dir, f.sha1);
    if (!fs.existsSync(blob)) { missingBlobs++; continue; }
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.copyFileSync(blob, fp);
      restored++;
    } catch (e) { missingBlobs++; }
  }
  return { ok: true, restored, skipped, missingBlobs };
}
function validBackupPart(kind, data) {
  if (kind === "db") return !!(data && Array.isArray(data.orders));
  if (kind === "users") return Array.isArray(data);
  if (kind === "work") return !!(data && Array.isArray(data.items));
  return false;
}
/* 读取并校验一份备份：返回 { parts, missing, invalid, checksumMismatch } */
function readBackupSet(dir, stem) {
  const parts = {}, missing = [], invalid = [], checksumMismatch = [];
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath(dir, stem), "utf8")); } catch (e) {}
  for (const kind of BACKUP_KINDS) {
    const fp = backupPath(dir, kind, stem);
    if (!fs.existsSync(fp)) { missing.push(kind); continue; }
    let buf;
    try { buf = fs.readFileSync(fp); } catch (e) { invalid.push(kind); continue; }
    let data;
    try { data = JSON.parse(buf.toString("utf8")); } catch (e) { invalid.push(kind); continue; }
    if (!validBackupPart(kind, data)) { invalid.push(kind); continue; }
    if (manifest && manifest.files && manifest.files[kind]) {
      const m = manifest.files[kind];
      if ((m.size && m.size !== buf.length) || (m.sha1 && m.sha1 !== sha1(buf))) {
        checksumMismatch.push(kind); continue;
      }
    }
    parts[kind] = { data, buf };
  }
  return { parts, missing, invalid, checksumMismatch, manifest };
}
/* 生成一份完整快照（三件套 + 校验清单）。磁盘文件损坏时以内存中的正确数据兜底。 */
function backupDB(tag) {
  try {
    const dir = backupDirNow();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const stem = backupStem(tag);
    // 不带 tag 的当日自动备份：已存在时只补齐缺失的部件，不覆盖
    if (!tag && fs.existsSync(backupPath(dir, "db", stem))) {
      for (const kind of BACKUP_KINDS) {
        if (fs.existsSync(backupPath(dir, kind, stem))) continue;
        const src = backupLiveFile(kind);
        const fallback = kind === "db" ? DB : kind === "users" ? USERS : WORK;
        try {
          const buf = Buffer.from(JSON.stringify(fallback, null, 2), "utf8");
          JSON.parse(buf.toString("utf8"));
          fs.writeFileSync(backupPath(dir, kind, stem), buf);
        } catch (e) { console.error("[backup] 补齐 " + kind + " 失败:", e.message); }
      }
      const cur = readBackupSet(dir, stem);
      // 旧备份可能没有附件清单：重新补一次附件快照（幂等，仓库已存在的文件会跳过）
      let uploads = cur.manifest && Array.isArray((cur.manifest.uploads || {}).files)
        ? cur.manifest.uploads : null;
      if (!uploads) uploads = snapshotUploads(dir);
      fs.writeFileSync(manifestPath(dir, stem), JSON.stringify(buildManifest(cur.parts, uploads), null, 2));
      return;
    }
    const parts = {};
    for (const kind of BACKUP_KINDS) {
      const src = backupLiveFile(kind);
      const fallback = kind === "db" ? DB : kind === "users" ? USERS : WORK;
      let buf = null;
      try {
        const disk = fs.readFileSync(src, "utf8");
        const data = JSON.parse(disk);
        if (validBackupPart(kind, data)) buf = Buffer.from(disk, "utf8");
      } catch (e) {}
      if (!buf) buf = Buffer.from(JSON.stringify(fallback, null, 2), "utf8");
      fs.writeFileSync(backupPath(dir, kind, stem), buf);
      parts[kind] = { buf };
    }
    const uploads = snapshotUploads(dir);
    fs.writeFileSync(manifestPath(dir, stem), JSON.stringify(buildManifest(parts, uploads), null, 2));
    pruneBackupSets(dir);
  } catch (e) {
    console.error("[backup] failed:", e.message);
  }
}
function buildManifest(parts, uploads) {
  const files = {};
  for (const k of BACKUP_KINDS) if (parts[k] && parts[k].buf)
    files[k] = { size: parts[k].buf.length, sha1: sha1(parts[k].buf) };
  const mf = { at: new Date().toISOString(), files, complete: BACKUP_KINDS.every((k) => !!files[k]) };
  // 附件清单：{count,bytes,files:[{rel,sha1,size}]}。旧备份没有此字段，恢复时按「无附件快照」兼容处理。
  mf.uploads = uploads ? { count: uploads.count, bytes: uploads.bytes, files: uploads.files } : { count: 0, bytes: 0, files: [] };
  return mf;
}
function pruneBackupSets(dir) {
  try {
    const sets = fs.readdirSync(dir).filter((f) => /^db-.*\.json$/.test(f)).sort();
    const keep = backupKeep();
    while (sets.length > keep) {
      const old = sets.shift(), stem = stemOf(old);
      for (const f of BACKUP_KINDS.map((k) => `${k}-${stem}.json`).concat(`manifest-${stem}.json`)) {
        try { fs.unlinkSync(path.join(dir, f)); } catch (e) {}
      }
    }
  } catch (e) { console.warn("[backup] 清理旧备份失败:", e.message); }
}
setInterval(backupDB, 6 * 3600 * 1000); // 每 6 小时检查一次（每天只备份一份）
setInterval(purgeExpiredTrash, 6 * 3600 * 1000); // 每 6 小时清理一次过期回收站条目

function listBackups() {
  const dir = backupDirNow();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => /^db-.*\.json$/.test(f))
    .sort().reverse()
    .map((f) => {
      const stem = stemOf(f);
      const st = fs.statSync(path.join(dir, f));
      const set = readBackupSet(dir, stem);
      const missing = set.missing.concat(set.invalid).concat(set.checksumMismatch);
      let size = 0;
      for (const k of BACKUP_KINDS) {
        const p = backupPath(dir, k, stem);
        if (fs.existsSync(p)) size += fs.statSync(p).size;
      }
      const ups = (set.manifest && set.manifest.uploads) || { count: 0, bytes: 0, files: [] };
      return {
        name: f, size, at: st.mtime.toISOString(),
        hasUsers: !set.missing.includes("users") && !set.invalid.includes("users"),
        hasWork: !set.missing.includes("work") && !set.invalid.includes("work"),
        complete: missing.length === 0,
        missing,
        uploadCount: ups.count || 0,
        uploadBytes: ups.bytes || 0,
        hasUploads: Array.isArray(ups.files) && ups.files.length > 0,
      };
    });
}
/* 恢复：默认「整套恢复」（db+users+work 全部来自同一时间点），拒绝静默混合。
   旧版不完整的备份仅在用户明确选择 ordersOnly 时允许，且只写工单文件。 */
function restoreBackup(name, opts) {
  opts = opts || {};
  const dir = backupDirNow();
  const safe = path.basename(String(name || ""));
  if (!/^db-.*\.json$/.test(safe) || !fs.existsSync(path.join(dir, safe)))
    return { ok: false, error: "备份文件不存在" };
  const stem = stemOf(safe);
  const set = readBackupSet(dir, stem);
  if (!set.parts.db) return { ok: false, error: "工单备份文件损坏，无法恢复" };
  const damaged = set.invalid.concat(set.checksumMismatch);
  if (damaged.length) return { ok: false, error: "备份文件校验失败（" + damaged.join("、") + "），已阻止恢复" };
  const missing = set.missing.slice();
  if (missing.length && !opts.ordersOnly) {
    return {
      ok: false, code: "INCOMPLETE", missing,
      error: `这份备份缺少「${missing.map((k) => ({ db: "工单", users: "账号", work: "绩效" })[k]).join("、")}」数据（旧版备份）。` +
        `直接恢复会把旧工单和当前账号、绩效混在一起，已阻止。请改用完整备份，或明确选择「仅恢复工单」。`,
    };
  }
  // 先把「当前」三件套完整存成 pre-restore 快照，失败可回滚
  const snapStem = backupStem("pre-restore-" + Date.now());
  const snapshot = {};
  try {
    for (const k of BACKUP_KINDS) {
      const p = backupPath(dir, k, snapStem);
      const src = backupLiveFile(k);
      const fallback = k === "db" ? DB : k === "users" ? USERS : WORK;
      const buf = Buffer.from(JSON.stringify(fallback, null, 2), "utf8");
      fs.writeFileSync(p, buf);
      snapshot[k] = p;
    }
    // 全部校验通过后，一次性原子写三个文件
    const writeOne = (k, data) => atomicWrite(backupLiveFile(k), data);
    if (opts.ordersOnly) {
      writeOne("db", set.parts.db.data);
      DB = set.parts.db.data;
    } else {
      writeOne("db", set.parts.db.data);
      writeOne("users", set.parts.users.data);
      writeOne("work", set.parts.work.data);
      DB = set.parts.db.data;
      USERS = set.parts.users.data;
      loadWork();                       // 从刚写入的文件重载并做结构自愈
      clearAllSessions();               // 账号集合可能变了，所有旧登录态作废
      REMEMBER.clear(); saveRemember(); // 自动登录令牌一并撤销
    }
    // 附件回填：从去重仓库补回备份时刻缺失/损坏的上传文件（不删当前新增文件）
    let upInfo = null;
    if (opts.restoreAttachments !== false && set.manifest && set.manifest.uploads) {
      upInfo = restoreUploads(dir, set.manifest.uploads);
    }
    const warnParts = [];
    if (opts.ordersOnly) warnParts.push("仅恢复了工单；账号与绩效保持当前版本，请核对工单责任人是否仍然存在。");
    if (upInfo && upInfo.missingBlobs) warnParts.push(`有 ${upInfo.missingBlobs} 个附件在仓库中缺失，未能回填（可能来自不含附件的旧备份）。`);
    return {
      ok: true, ordersOnly: !!opts.ordersOnly, snapshot: snapStem,
      uploadsRestored: upInfo ? upInfo.restored : 0,
      warning: warnParts.join(" "),
    };
  } catch (e) {
    // 回滚：把快照原样写回，保证不会出现「写了一半」的混合状态
    try {
      for (const k of BACKUP_KINDS) {
        if (!snapshot[k]) continue;
        const data = JSON.parse(fs.readFileSync(snapshot[k], "utf8"));
        atomicWrite(backupLiveFile(k), data);
      }
      DB = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
      USERS = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
      loadWork();
      clearAllSessions(); REMEMBER.clear(); saveRemember();
    } catch (e2) { console.error("[restore] 回滚失败:", e2.message); }
    return { ok: false, error: "恢复失败，已回滚到恢复前的数据：" + e.message };
  }
}
function deleteBackup(name) {
  const dir = backupDirNow();
  const safe = path.basename(String(name || ""));
  if (!/^db-.*\.json$/.test(safe)) return { ok: false, error: "文件名不合法" };
  if (!fs.existsSync(path.join(dir, safe))) return { ok: false, error: "备份不存在" };
  const stem = stemOf(safe);
  for (const f of BACKUP_KINDS.map((k) => `${k}-${stem}.json`).concat(`manifest-${stem}.json`)) {
    try { fs.unlinkSync(path.join(dir, f)); } catch (e) {}
  }
  return { ok: true };
}

/* ================= 数据管理：存储扫描 / 归档式清理 / 一键还原 ================= */
function walkFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const stack = [root];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) stack.push(fp);
      else if (e.isFile()) {
        try { const st = fs.statSync(fp); out.push({ fp, size: st.size, mt: st.mtimeMs }); } catch (e2) {}
      }
    }
  }
  return out;
}
function relOf(root, fp) { return path.relative(root, fp).replace(/\\/g, "/"); }
function uploadUrlOf(fp) { return "/uploads/" + relOf(UPLOAD_DIR, fp); }
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + " MB";
  return (n / 1073741824).toFixed(2) + " GB";
}
function isProtectedFile(fp) {
  const p = path.normalize(fp);
  return [DB_FILE, USERS_FILE, WORK_FILE, WORK_PREV_FILE, REMEMBER_FILE,
    path.join(ROOT, "server.js"), path.join(PUBLIC_DIR, "index.html")].some((x) => p === path.normalize(x));
}
function isSyncResidue(rel) {
  return /sync-conflict/i.test(rel) || /\.corrupt-\d+\./i.test(rel) ||
    /\.tmp$/i.test(rel) || (/\.log$/i.test(rel) && /server_err|svc_err/.test(rel));
}
function isDevBackup(rel) {
  return /\.bak[_\.]?/i.test(rel) || /\.bak$/i.test(rel) || /^data\/db\.before-/i.test(rel) ||
    /^data\/work\.before-/i.test(rel);
}
function storageScan() {
  const refs = uploadRefSet();
  const groups = { orphan: [], pdf: [], residue: [], devbak: [], legacy: [] };
  const add = (key, root, f) => {
    const rel = relOf(ROOT, f.fp);
    groups[key].push({ fp: f.fp, rel, size: f.size, mt: f.mt, url: key === "orphan" || key === "legacy" ? uploadUrlOf(f.fp) : "" });
  };
  for (const f of walkFiles(UPLOAD_DIR)) {
    const rel = relOf(UPLOAD_DIR, f.fp);
    if (/^(_orphans|_mz|_cleanup_archive|_archive)/i.test(rel)) { add("legacy", ROOT, f); continue; }
    if (!refs.has(uploadUrlOf(f.fp))) add("orphan", ROOT, f);
  }
  for (const f of walkFiles(PDF_CACHE_DIR)) add("pdf", ROOT, f);
  for (const f of walkFiles(DATA_DIR)) {
    const rel = relOf(ROOT, f.fp);
    if (rel.startsWith("data/backups/")) continue;           // 正式备份不参与清理
    if (rel.startsWith("data/office_pdf/")) continue;        // 已单独归类
    if (isSyncResidue(rel)) add("residue", ROOT, f);
    else if (isDevBackup(rel)) add("devbak", ROOT, f);
    else if (/\.log$/i.test(rel) && f.size === 0) add("residue", ROOT, f);
  }
  for (const f of walkFiles(PUBLIC_DIR)) {
    const rel = relOf(ROOT, f.fp);
    if (rel === "public/index.html" || rel.startsWith("public/icons/") || rel.startsWith("public/vendor/")) continue;
    if (isSyncResidue(rel)) add("residue", ROOT, f);
    else if (isDevBackup(rel)) add("devbak", ROOT, f);
  }
  for (const f of walkFiles(ROOT)) {
    const rel = relOf(ROOT, f.fp);
    if (rel.includes("/") || rel.startsWith("_archive") || rel.startsWith("_cleanup_archive")) continue;
    if (isSyncResidue(rel)) add("residue", ROOT, f);
    else if (/^server\.js\.bak|^server\.sync-conflict/i.test(rel)) add("residue", ROOT, f);
  }
  const labels = {
    orphan: ["未引用附件", "工单和绩效里都没有引用的历史上传文件；清理前可预览清单"],
    pdf: ["预览缓存", "Office 转 PDF 的临时缓存，删掉后下次预览会自动重新生成"],
    residue: ["同步与损坏残留", "百度同步盘留下的冲突副本、损坏隔离文件、临时文件"],
    devbak: ["历史 .bak 备份", "开发过程留下的旧版代码/数据副本，正式备份在 data/backups 里不受影响"],
    legacy: ["已归档附件", "之前人工归档的 _orphans / _mz 目录，确认后可一并移入清理归档"],
  };
  const result = Object.keys(groups).map((key) => ({
    key, label: labels[key][0], desc: labels[key][1],
    count: groups[key].length,
    bytes: groups[key].reduce((s, x) => s + x.size, 0),
    items: groups[key].sort((a, b) => b.size - a.size),
  }));
  let disk = { total: 0, free: 0, used: 0, percent: 0 };
  try {
    const st = fs.statfsSync(ROOT);
    disk = { total: st.blocks * st.bsize, free: st.bavail * st.bsize,
      used: (st.blocks - st.bavail) * st.bsize,
      percent: Math.round((1 - st.bavail / Math.max(1, st.blocks)) * 100) };
  } catch (e) {}
  const allUploads = walkFiles(UPLOAD_DIR);
  return {
    groups: result, disk,
    summary: {
      uploadFiles: allUploads.length,
      uploadBytes: allUploads.reduce((s, x) => s + x.size, 0),
      referenced: refs.size,
      orphanFiles: groups.orphan.length,
      orphanBytes: groups.orphan.reduce((s, x) => s + x.size, 0),
      pdfFiles: groups.pdf.length,
      pdfBytes: groups.pdf.reduce((s, x) => s + x.size, 0),
      backupBytes: walkFiles(BACKUP_DIR).reduce((s, x) => s + x.size, 0),
      reclaimable: result.reduce((s, g) => s + g.bytes, 0),
    },
  };
}
function storageArchives() {
  if (!fs.existsSync(CLEANUP_ARCHIVE_DIR)) return [];
  return fs.readdirSync(CLEANUP_ARCHIVE_DIR).filter((d) => {
    const m = path.join(CLEANUP_ARCHIVE_DIR, d, "manifest.json");
    return fs.existsSync(m);
  }).sort().reverse().map((d) => {
    let mf = {};
    try { mf = JSON.parse(fs.readFileSync(path.join(CLEANUP_ARCHIVE_DIR, d, "manifest.json"), "utf8")); } catch (e) {}
    return {
      name: d, at: mf.at || "", by: mf.by || "", count: (mf.entries || []).length,
      bytes: (mf.entries || []).reduce((s, x) => s + (x.size || 0), 0),
      undone: !!mf.undoneAt,
    };
  });
}
function moveToArchive(fp, batchDir, category) {
  const rel = relOf(ROOT, fp);
  const destRoot = path.join(batchDir, category);
  const dest = path.join(destRoot, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { fs.renameSync(fp, dest); }
  catch (e) {
    if (e.code !== "EXDEV") throw e;
    fs.copyFileSync(fp, dest); fs.unlinkSync(fp);
  }
  return dest;
}
function storageCleanup(opts) {
  opts = opts || {};
  const keys = (Array.isArray(opts.keys) ? opts.keys : []).filter((k) =>
    ["orphan", "pdf", "residue", "devbak", "legacy"].includes(k));
  if (!keys.length) return { ok: false, error: "没有选择要清理的类别" };
  const days = Math.max(0, Math.min(3650, Number(opts.olderThanDays) || 0));
  const cutoff = days > 0 ? Date.now() - days * 86400000 : 0;
  const scan = storageScan();
  const refs = uploadRefSet();
  const picked = [];
  for (const g of scan.groups) {
    if (!keys.includes(g.key)) continue;
    for (const it of g.items) {
      const fp = path.normalize(it.fp);
      if (!fp.startsWith(ROOT) || isProtectedFile(fp) || !fs.existsSync(fp)) continue;
      if ((g.key === "orphan" || g.key === "legacy") && cutoff && it.mt > cutoff) continue;
      if (g.key === "orphan" && refs.has(uploadUrlOf(fp))) continue; // 二次确认，绝不删在用的附件
      picked.push({ category: g.key, from: fp, size: it.size });
    }
  }
  if (!picked.length) return { ok: true, moved: 0, bytes: 0, archive: "", message: "没有符合清理条件的文件" };
  if (opts.dryRun) return { ok: true, dryRun: true, moved: picked.length, bytes: picked.reduce((s, x) => s + x.size, 0) };
  const batch = "cleanup-" + fmtDay() + "-" + String(Date.now()).slice(-6);
  const batchDir = path.join(CLEANUP_ARCHIVE_DIR, batch);
  fs.mkdirSync(batchDir, { recursive: true });
  const entries = [];
  let bytes = 0;
  for (const p of picked) {
    try {
      const to = moveToArchive(p.from, batchDir, p.category);
      entries.push({ from: relOf(ROOT, p.from), to: relOf(ROOT, to), size: p.size, category: p.category, at: new Date().toISOString() });
      bytes += p.size;
    } catch (e) { console.warn("[storage] 移动失败 " + p.from + ": " + e.message); }
  }
  const mf = { at: new Date().toISOString(), by: opts.by || "", keys, olderThanDays: days, entries, bytes, undoneAt: null };
  fs.writeFileSync(path.join(batchDir, "manifest.json"), JSON.stringify(mf, null, 2), "utf8");
  return { ok: true, moved: entries.length, bytes, archive: batch, failed: picked.length - entries.length };
}
function storageUndo(batch) {
  const safe = path.basename(String(batch || ""));
  const dir = path.join(CLEANUP_ARCHIVE_DIR, safe);
  const mfPath = path.join(dir, "manifest.json");
  if (!safe.startsWith("cleanup-") || !fs.existsSync(mfPath)) return { ok: false, error: "归档批次不存在" };
  let mf;
  try { mf = JSON.parse(fs.readFileSync(mfPath, "utf8")); } catch (e) { return { ok: false, error: "归档清单损坏，无法还原" }; }
  if (mf.undoneAt) return { ok: false, error: "该批次已还原" };
  let ok = 0, skipped = 0;
  for (const e of mf.entries || []) {
    const src = path.join(ROOT, e.to), dst = path.join(ROOT, e.from);
    if (!fs.existsSync(src)) { skipped++; continue; }
    if (fs.existsSync(dst)) { skipped++; continue; }   // 不覆盖期间新建的文件
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      ok++;
    } catch (err) { skipped++; }
  }
  mf.undoneAt = new Date().toISOString();
  fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2), "utf8");
  return { ok: true, restored: ok, skipped };
}

/* ================= 回收站（人员删除的内容 30 天内可还原） =================
   条目存 TRASH_INDEX；被删文件移到 TRASH_FILES/<id>/，附相对路径。
   keepDays 可在设置里改；到期由 purgeTrash 彻底删除（文件+条目）。 */
function trashRetentionDays() {
  const n = Number(DB && DB.settings && DB.settings.trashRetentionDays);
  return n > 0 && n <= 3650 ? n : DEFAULT_TRASH_RETENTION;
}
function readTrash() {
  try { const j = JSON.parse(fs.readFileSync(TRASH_INDEX, "utf8")); return Array.isArray(j.items) ? j : { items: [] }; }
  catch (e) { return { items: [] }; }
}
function writeTrash(j) { atomicWrite(TRASH_INDEX, j); }
function trashItemDir(id) { return path.join(TRASH_FILES, path.basename(String(id))); }
// 把一个或多个文件移入回收站条目的文件区，返回 [{rel, stored}]；rel 是相对 UPLOAD_DIR 的路径
function stashFiles(id, relUrls) {
  const moved = [];
  const dstRoot = path.join(trashItemDir(id), "files");
  for (const u of relUrls || []) {
    if (typeof u !== "string" || !u.startsWith("/uploads/")) continue;
    const rel = decodeURIComponent(u.replace(/^\/uploads/, "")).replace(/^([/\\])+/, "");
    if (rel.split(/[/\\]/).some((s) => s === "..")) continue;
    const fp = path.normalize(path.join(UPLOAD_DIR, rel));
    if (!fp.startsWith(UPLOAD_DIR) || !fs.existsSync(fp)) continue;
    const dest = path.join(dstRoot, rel);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try { fs.renameSync(fp, dest); }
      catch (e) { if (e.code === "EXDEV") { fs.copyFileSync(fp, dest); fs.unlinkSync(fp); } else throw e; }
      moved.push({ rel, size: fs.statSync(dest).size });
    } catch (e) { console.warn("[trash] 移动文件失败 " + rel + ":", e.message); }
  }
  return moved;
}
// 判断一个图片 URL 是否还被其它地方引用（工单交付图 / 工作记录）。
// 若仍被引用，删除时只存数据快照、不移动物理文件，避免别处破图；还原时把数据引用写回即可。
function urlStillReferenced(url, exclude) {
  if (!url || !url.startsWith("/uploads/")) return false;
  exclude = exclude || {};
  for (const o of (DB.orders || [])) {
    if (exclude.orderId && o.id === exclude.orderId && exclude.field) {
      // 排除正在编辑的工单的指定字段（该字段即将被新列表覆盖）
      for (const f of ["designDelivery", "renderDelivery", "photoDelivery"]) {
        if (f === exclude.field) continue;
        const d = o[f]; if (d && Array.isArray(d.images) && d.images.includes(url)) return true;
      }
      continue;
    }
    for (const f of ["designDelivery", "renderDelivery", "photoDelivery"]) {
      const d = o[f]; if (d && Array.isArray(d.images) && d.images.includes(url)) return true;
    }
  }
  for (const it of (WORK.items || [])) {
    if (exclude.itemId && it.id === exclude.itemId) continue;
    if (it.imageUrl === url) return true;
  }
  return false;
}
// 把一条删除记录放入回收站。payload 保存完整数据快照，kind 标注类型。
function addToTrash({ kind, label, deletedBy, payload, files }) {
  const id = "t_" + uid();
  const entry = {
    id, kind: String(kind || "item"), label: String(label || "未命名"),
    deletedAt: new Date().toISOString(), deletedBy: deletedBy || "",
    keepDays: trashRetentionDays(),
    payload: payload || null,
    files: [],
  };
  if (Array.isArray(files) && files.length) {
    const destRoot = path.join(TRASH_FILES, id);
    fs.mkdirSync(destRoot, { recursive: true });
    for (const f of files) {
      // f: { url:'/uploads/...'} 或 { fp: 绝对路径 }
      let fp = "", rel = "";
      if (f.url) { rel = String(f.url).replace(/^\/uploads/, "").replace(/^([/\\])+/, ""); fp = path.join(UPLOAD_DIR, rel); }
      else if (f.fp) { fp = f.fp; rel = path.relative(UPLOAD_DIR, fp).replace(/\\/g, "/"); }
      if (!fp || !fs.existsSync(fp)) continue;
      rel = path.normalize(rel).replace(/^([/\\])+/, "");
      if (rel.split(/[/\\]/).some((s) => s === "..")) continue;
      if (!fp.startsWith(UPLOAD_DIR)) continue;
      const to = path.join(destRoot, rel);
      try {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        try { fs.renameSync(fp, to); }
        catch (e) { if (e.code === "EXDEV") { fs.copyFileSync(fp, to); fs.unlinkSync(fp); } else throw e; }
        entry.files.push({ rel, size: fs.statSync(to).size, url: f.url || "" });
      } catch (e) { console.warn("[trash] 移动文件失败:", e.message); }
    }
  }
  const j = readTrash();
  j.items.unshift(entry);
  atomicWrite(TRASH_INDEX, j);
  return entry;
}
const TRASH_KIND_LABELS = {
  work_item: "工作记录",
  order: "工单",
  delivery_image: "图片",
  work_image: "图片",
  feedback: "问题反馈",
};
const TRASH_IMAGE_EXT = /\.(jpe?g|png|gif|webp|bmp|svg|heic|avif)$/i;
function trashBaseName(url) {
  try { return decodeURIComponent(String(url || "").split("?")[0].split(/[\\/]/).pop()) || "未命名文件"; }
  catch { return String(url || "").split("?")[0].split(/[\\/]/).pop() || "未命名文件"; }
}
function trashIsImage(name) { return TRASH_IMAGE_EXT.test(String(name || "").split("?")[0]); }
function trashImageUrlOf(it) {
  const p = it.payload || {};
  if (typeof p.imageUrl === "string" && p.imageUrl) return p.imageUrl;
  if (p.item && typeof p.item.imageUrl === "string" && p.item.imageUrl) return p.item.imageUrl;
  return "";
}
function trashFileApiUrl(id, rel) {
  return `/api/trash/file?id=${encodeURIComponent(id)}&rel=${encodeURIComponent(rel)}`;
}
function trashDisplay(it) {
  const p = it.payload || {};
  const kind = String(it.kind || "");
  const imageUrl = trashImageUrlOf(it);
  const imageName = imageUrl ? trashBaseName(imageUrl) : "";
  const imageRel = imageUrl && imageUrl.startsWith("/uploads/")
    ? imageUrl.replace(/^\/uploads/, "").replace(/^([/\\])+/, "").replace(/\\/g, "/") : "";
  const imageFile = imageUrl ? (it.files || []).find((f) =>
    f.url === imageUrl || (!f.url && imageRel && String(f.rel || "").replace(/\\/g, "/") === imageRel)) : null;
  const previewUrl = imageFile
    ? trashFileApiUrl(it.id, imageFile.rel)
    : (imageUrl && imageUrl.startsWith("/uploads/") ? imageUrl : "");
  let name = it.label || "未命名";
  let detail = "";
  if (kind === "delivery_image") {
    name = imageName || it.label || "图片";
    detail = `${p.orderId ? "工单交付图" : "图片"}${p.shared ? " · 多处共用，原文件仍保留" : ""}`;
  } else if (kind === "work_image") {
    name = imageName || it.label || "图片";
    detail = "工作台图片" + (p.shared ? " · 多处共用，原文件仍保留" : "");
  } else if (kind === "work_item") {
    const snap = p.item || {};
    name = imageName || it.label || "工作记录";
    detail = [snap.date, snap.projectGroup, snap.designType].filter(Boolean).join(" · ") || "工作记录快照";
  } else if (kind === "order") {
    const o = p.order || {};
    name = o.title || o.orderNo || it.label || "工单";
    detail = [o.orderNo, o.status].filter(Boolean).join(" · ") || "工单快照";
  }
  return {
    kindLabel: TRASH_KIND_LABELS[kind] || "内容",
    name,
    detail,
    imageUrl,
    isImage: !!previewUrl && trashIsImage(imageName || name),
    previewUrl,
    files: (it.files || []).map((f) => {
      const fileName = trashBaseName(f.url || f.rel);
      return {
        name: fileName,
        rel: f.rel || "",
        size: Number(f.size) || 0,
        isImage: trashIsImage(fileName),
        url: f.url || "",
        previewUrl: trashFileApiUrl(it.id, f.rel),
      };
    }),
  };
}
function listTrash() {
  const j = readTrash();
  const now = Date.now();
  return (j.items || []).map((it) => {
    const expiresAt = new Date(new Date(it.deletedAt).getTime() + (Number(it.keepDays) || DEFAULT_TRASH_RETENTION) * 86400000).toISOString();
    return {
      id: it.id, kind: it.kind, label: it.label,
      deletedAt: it.deletedAt, deletedBy: it.deletedBy,
      keepDays: Number(it.keepDays) || DEFAULT_TRASH_RETENTION,
      expiresAt: expiresAt,
      daysLeft: Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / 86400000)),
      fileCount: (it.files || []).length,
      bytes: (it.files || []).reduce((s, f) => s + (f.size || 0), 0),
      preview: it.payload && (it.payload.title || it.payload.note || it.payload.name) || "",
      ...trashDisplay(it),
    };
  });
}
function trashSummary() {
  const items = listTrash();
  return { count: items.length, bytes: items.reduce((s, x) => s + x.bytes, 0), retentionDays: trashRetentionDays() };
}
// 彻底删除单条：删条目 + 删其文件目录
function purgeTrashItem(id) {
  const j = readTrash();
  const idx = j.items.findIndex((x) => x.id === id);
  if (idx < 0) return { ok: false, error: "回收站条目不存在" };
  const it = j.items[idx];
  try { fs.rmSync(trashItemDir(it.id), { recursive: true, force: true }); } catch (e) {}
  j.items.splice(idx, 1);
  writeTrash(j);
  return { ok: true };
}
// 到期清理：删除所有超过保留期的条目
function purgeExpiredTrash() {
  const j = readTrash();
  const now = Date.now();
  const keep = [];
  let purged = 0, files = 0;
  for (const it of j.items || []) {
    const expires = new Date(it.deletedAt).getTime() + (Number(it.keepDays) || DEFAULT_TRASH_RETENTION) * 86400000;
    if (now >= expires) {
      try { fs.rmSync(trashItemDir(it.id), { recursive: true, force: true }); } catch (e) {}
      purged++; files += (it.files || []).length;
    } else keep.push(it);
  }
  if (purged) { j.items = keep; writeTrash(j); console.log(`[回收站] 到期清理 ${purged} 条（${files} 个文件）`); }
  return { purged, files };
}
// 还原：把数据快照写回，文件从回收站目录移回原位
function restoreTrash(id) {
  const j = readTrash();
  const idx = j.items.findIndex((x) => x.id === id);
  if (idx < 0) return { ok: false, error: "回收站条目不存在" };
  const it = j.items[idx];
  const p = it.payload || {};
  try {
    if (it.kind === "work_item") {
      if (Array.isArray(WORK.items) && p.item && !WORK.items.some((x) => x.id === p.item.id)) {
        WORK.items.push(p.item);
        saveWork();
      }
    } else if (it.kind === "order") {
      if (Array.isArray(DB.orders) && p.order && !DB.orders.some((x) => x.id === p.order.id)) {
        DB.orders.push(p.order);
        saveDB();
      }
    } else if (it.kind === "delivery_image") {
      const ord = Array.isArray(DB.orders) ? DB.orders.find((x) => x.id === p.orderId) : null;
      if (ord && p.field && p.imageUrl) {
        if (!ord[p.field]) ord[p.field] = { images: [], sharePath: "" };
        if (!Array.isArray(ord[p.field].images)) ord[p.field].images = [];
        if (!ord[p.field].images.includes(p.imageUrl)) ord[p.field].images.push(p.imageUrl);
        saveDB();
      }
    } else if (it.kind === "work_image") {
      const wi = Array.isArray(WORK.items) ? WORK.items.find((x) => x.id === p.itemId) : null;
      if (wi && p.imageUrl) { wi.imageUrl = p.imageUrl; saveWork(); }
    } else if (it.kind === "feedback") {
      if (Array.isArray(DB.feedbacks) && p.feedback && !DB.feedbacks.some((x) => x.id === p.feedback.id)) {
        DB.feedbacks.push(p.feedback);
        saveDB();
      }
    }
    // 文件移回
    let back = 0, skipped = 0;
    for (const f of it.files || []) {
      const src = path.join(trashItemDir(it.id), f.rel);
      const dst = path.join(UPLOAD_DIR, f.rel);
      if (!fs.existsSync(src)) { skipped++; continue; }
      if (fs.existsSync(dst)) { skipped++; continue; } // 不覆盖期间新建的文件
      try {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        try { fs.renameSync(src, dst); }
        catch (e) { if (e.code === "EXDEV") { fs.copyFileSync(src, dst); fs.unlinkSync(src); } else throw e; }
        back++;
      } catch (e) { skipped++; }
    }
    j.items.splice(idx, 1);
    writeTrash(j);
    return { ok: true, kind: it.kind, filesRestored: back, filesSkipped: skipped };
  } catch (e) {
    return { ok: false, error: "还原失败：" + e.message };
  }
}

/* ================= HTTP 工具 ================= */
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}
// 发送二进制下载（兼容中文文件名）
function sendDownload(res, buf, filename, mime) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
  res.writeHead(200, {
    "Content-Type": mime,
    "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    "Cache-Control": "no-store",
    "Content-Length": buf.length,
  });
  res.end(buf);
}
// 对外暴露的用户信息（不含密码散列/权限明细）
function publicUser(u) {
  return {
    id: u.id, username: u.username, name: u.name,
    role: u.roleName || u.role || "", roleId: u.roleId || "",
    dept: u.dept, isSuper: isSuperUser(u), enabled: u.enabled !== false,
    team: u.team || "", isLead: !!u.isLead,
    extraRoleIds: Array.isArray(u.extraRoleIds)?u.extraRoleIds:[],
  };
}
function publicUserFull(u) {
  return Object.assign(publicUser(u), {
    avatar: u.avatar || (u.name || "?")[0],
    team: u.team || "",
    isLead: !!u.isLead,
    permAdd: u.permAdd || blankUserPerms(),
    permRemove: u.permRemove || blankUserPerms(),
    permScope: u.permScope || blankUserPerms(),
    grantedBy: u.grantedBy || null,
    approval: u.approval || "approved",
    createdAt: u.createdAt || null,
    lastLoginAt: u.lastLoginAt || null,
    roleName: u.roleName || "",
  });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 5 * 1024 * 1024) {
        reject(new Error("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", reject);
  });
}
function readRawBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("文件过大")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
function safeName(s) { return String(s).replace(/[^a-zA-Z0-9_-]/g, "_"); }
// 解析单文件 multipart，返回 {filename, ext, data}
function parseMultipartFile(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || "");
  if (!m) return null;
  const bnd = Buffer.from("--" + (m[1] || m[2]));
  let start = 0;
  while (true) {
    const i = buf.indexOf(bnd, start);
    if (i < 0) break;
    const partStart = i + bnd.length;
    const j = buf.indexOf(bnd, partStart);
    const partEnd = j < 0 ? buf.length : j;
    const part = buf.slice(partStart, partEnd);
    const headEnd = part.indexOf("\r\n\r\n");
    if (headEnd >= 0) {
      const head = part.slice(0, headEnd).toString("latin1");
      const fm = /filename="?([^";]+)"?/.exec(head);
      if (fm && fm[1]) {
        let data = part.slice(headEnd + 4);
        if (data.length >= 2 && data[data.length - 2] === 13 && data[data.length - 1] === 10)
          data = data.slice(0, data.length - 2);
        return { filename: fm[1], ext: path.extname(fm[1]).toLowerCase(), data };
      }
    }
    if (j < 0) break;
    start = j;
  }
  return null;
}
async function handleUpload(req, user) {
  try {
    const ct = req.headers["content-type"] || "";
    if (!ct.includes("multipart/form-data")) return { ok: false, error: "请求格式错误" };
    const raw = await readRawBuffer(req, MAX_UPLOAD);
    const file = parseMultipartFile(raw, ct);
    if (!file) return { ok: false, error: "未找到上传文件" };
    if (!ALLOW_EXT[file.ext]) return { ok: false, error: "不支持该格式，允许图片/psd/office/pdf/压缩包等" };
    const t = new Date();
    const month = t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0");
    const dir = path.join(UPLOAD_DIR, safeName(user.username), month);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const name = uid() + file.ext;
    fs.writeFileSync(path.join(dir, name), file.data);
    // 上传即预转换缓存：之后预览秒开（失败静默，预览时再兜底重试）
    if (/\.(xlsx|xls|csv)$/i.test(file.ext)) getOfficePdf(path.join(dir, name), () => {});
    return { ok: true, url: "/uploads/" + safeName(user.username) + "/" + month + "/" + name };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ===== Office 高保真只读预览：LibreOffice 无头转 PDF（每工作表一整页）＋磁盘缓存 =====
const PDF_CACHE_DIR = path.join(ROOT, "data", "office_pdf");
if (!fs.existsSync(PDF_CACHE_DIR)) fs.mkdirSync(PDF_CACHE_DIR, { recursive: true });
// 缓存淘汰：长期运行不清理会无限增长。超过 30 天或总量超过 50 份时按生成时间清理。
const PDF_CACHE_MAX_FILES = 50;
const PDF_CACHE_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
function prunePdfCache() {
  try {
    const now = Date.now();
    const items = fs.readdirSync(PDF_CACHE_DIR)
      .filter((n) => /^[0-9a-f]{40}\.pdf$/.test(n))
      .map((n) => {
        const fp = path.join(PDF_CACHE_DIR, n);
        return { fp, mt: fs.statSync(fp).mtimeMs };
      });
    const expired = items.filter((x) => now - x.mt > PDF_CACHE_MAX_AGE_MS);
    const fresh = items.filter((x) => now - x.mt <= PDF_CACHE_MAX_AGE_MS).sort((a, b) => a.mt - b.mt);
    const remove = expired.concat(fresh.slice(0, Math.max(0, fresh.length - PDF_CACHE_MAX_FILES)));
    remove.forEach((x) => { try { fs.unlinkSync(x.fp); } catch (e) {} });
    if (remove.length) console.log(`[PDF缓存] 清理 ${remove.length} 份过期/超限缓存`);
  } catch (e) { console.warn("[PDF缓存] 清理失败:", e.message); }
}
const SOFFICE_CANDIDATES = [
  "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
  "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
];
function sofficePath() {
  for (const p of SOFFICE_CANDIDATES) if (fs.existsSync(p)) return p;
  return null;
}
function officePdfKey(fp) {
  const st = fs.statSync(fp);
  return crypto.createHash("sha1").update(fp + "|" + st.size + "|" + st.mtimeMs).digest("hex");
}
// 复用本地 vendor 的 JSZip（不新增依赖）：清除工作表视图里的 topLeftCell。
// LO 的 SinglePageSheets 会把该单元格当作页面起点，其左侧列会被整段吞掉
const JSZIP_VENDOR = path.join(__dirname, "public", "vendor", "jszip.min.js");
function sanitizeOfficeCopy(srcPath, cb) {
  const ext = path.extname(srcPath).toLowerCase();
  if (ext !== ".xlsx" && ext !== ".xlsm") return cb(null, srcPath, null);
  let JSZip;
  try { JSZip = require(JSZIP_VENDOR); } catch (e) { return cb(e); }
  fs.promises.readFile(srcPath).then(async (buf) => {
    const zip = await JSZip.loadAsync(buf);
    let changed = false;
    // 规范 [Content_Types].xml：部分外部工具生成的 xlsx 把工作簿类型写成裸
    // spreadsheetml.sheet（缺 .main+xml 后缀），LibreOffice 会整包拒绝加载。
    const ctName = "[Content_Types].xml";
    if (zip.file(ctName)) {
      let ct = await zip.file(ctName).async("string");
      const fixedCt = ct.replace(
        /(PartName="\/xl\/workbook\.xml"[^>]*ContentType=")application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet(")/g,
        '$1application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml$2'
      );
      if (fixedCt !== ct) { zip.file(ctName, fixedCt); changed = true; }
    }
    const names = Object.keys(zip.files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    for (const n of names) {
      const sx = await zip.file(n).async("string");
      const next = sx.replace(/\s+topLeftCell="[^"]*"/g, "");
      if (next !== sx) { zip.file(n, next); changed = true; }
    }
    if (!changed) return cb(null, srcPath, null);
    const tmp = path.join(os.tmpdir(), "office_san_" + crypto.randomBytes(8).toString("hex") + ext);
    await fs.promises.writeFile(tmp, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
    cb(null, tmp, tmp);
  }).catch(cb);
}
function convertOfficePdf(srcPath, outPath, cb) {
  const soffice = sofficePath();
  if (!soffice) return cb(new Error("服务器未安装 LibreOffice，无法高保真预览"));
  const outDir = path.dirname(outPath);
  // SinglePageSheets：每个工作表渲染为一整页，不按打印分页切断宽表
  const filter = 'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}';
  sanitizeOfficeCopy(srcPath, (e0, convSrc, tmpFile) => {
    if (e0) return cb(e0);
    const args = ["--headless", "--norestore", "--convert-to", filter, "--outdir", outDir, convSrc];
    execFile(soffice, args, { timeout: 120000, windowsHide: true }, (err) => {
      if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch (e) {} }
      if (err) return cb(err);
      const produced = path.join(outDir, path.basename(convSrc, path.extname(convSrc)) + ".pdf");
      if (!fs.existsSync(produced)) return cb(new Error("转换未产出 PDF"));
      if (produced !== outPath) {
        try { fs.renameSync(produced, outPath); } catch (e) { return cb(e); }
      }
      cb(null, outPath);
    });
  });
}
// LO 无头实例共用用户配置会互斥，串行队列保证稳定
const PDF_QUEUE = []; let PDF_RUNNING = false;
function enqueueConvert(src, out, cb) { PDF_QUEUE.push({ src, out, cb }); pumpPdf(); }
function pumpPdf() {
  if (PDF_RUNNING || !PDF_QUEUE.length) return;
  PDF_RUNNING = true;
  const j = PDF_QUEUE.shift();
  convertOfficePdf(j.src, j.out, (e, p) => { PDF_RUNNING = false; j.cb(e, p); pumpPdf(); });
}
function getOfficePdf(fp, cb) {
  let key;
  try { key = officePdfKey(fp); } catch (e) { return cb(e); }
  const out = path.join(PDF_CACHE_DIR, key + ".pdf");
  if (fs.existsSync(out)) return cb(null, out);
  prunePdfCache();
  enqueueConvert(fp, out, cb);
}
function sendPdfFile(res, p) {
  const st = fs.statSync(p);
  res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": st.size, "Cache-Control": "no-store" });
  fs.createReadStream(p).pipe(res);
}
// 唤起本机资源管理器打开共享盘/文件夹（execFile 不经过 shell，参数天然隔离注入）
function openFolder(target, cb) {
  if (process.platform === "win32") {
    // explorer.exe 即使成功打开也常返回非零退出码，故不依赖其 err，只要能拉起即视为成功
    execFile("explorer.exe", [target], () => cb(null));
  } else if (process.platform === "darwin") {
    execFile("open", [target], cb);
  } else {
    execFile("xdg-open", [target], cb);
  }
}
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".psd": "image/vnd.adobe.photoshop",
  ".ai": "application/postscript",
  ".blend": "application/octet-stream",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".zip": "application/zip",
  ".rar": "application/vnd.rar",
  ".7z": "application/x-7z-compressed",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};
function serveStatic(req, res, urlPath) {
  let p = decodeURIComponent(urlPath);
  if (p === "/") p = "/index.html";
  const filePath = path.normalize(path.join(PUBLIC_DIR, p));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404 Not Found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  });
}

/* ---- 附件访问控制：必须登录；未被引用的历史文件仅本人/管理员可见 ---- */
let _uploadRefCache = { at: 0, refs: null, rev: -1, items: -1 };
function uploadRefSet() {
  const now = Date.now();
  const rev = (DB && DB.rev) || 0;
  const items = (WORK && WORK.items) ? WORK.items.length : 0;
  if (_uploadRefCache.refs && now - _uploadRefCache.at < 10000 &&
      _uploadRefCache.rev === rev && _uploadRefCache.items === items) return _uploadRefCache.refs;
  const refs = new Set();
  const walk = (x, depth) => {
    if (depth > 8) return;
    if (typeof x === "string") { if (x.startsWith("/uploads/")) refs.add(x.split("?")[0]); return; }
    if (Array.isArray(x)) { for (const v of x) walk(v, depth + 1); return; }
    if (x && typeof x === "object") for (const k of Object.keys(x)) walk(x[k], depth + 1);
  };
  for (const o of (DB && DB.orders) || []) walk(o, 0);
  for (const it of (WORK && WORK.items) || []) walk(it, 0);
  _uploadRefCache = { at: now, refs, rev, items };
  return refs;
}
function canAccessUpload(user, rel) {
  if (!user) return false;
  if (isSuperUser(user) || can(user, "admin.data") || user.isLead) return true;
  // 自己上传的文件（含还没挂到工单上的草稿附件）始终可访问
  if (rel.startsWith("/uploads/" + safeName(user.username) + "/")) return true;
  // 已被工单/绩效引用的附件：团队内登录用户均可预览
  return uploadRefSet().has(rel);
}
function serveUpload(req, res, urlPath, user) {
  const p = decodeURIComponent(urlPath.replace(/^\/uploads/, ""));
  const fp = path.normalize(path.join(UPLOAD_DIR, p));
  if (!fp.startsWith(UPLOAD_DIR)) { res.writeHead(403); return res.end("Forbidden"); }
  const rel = "/uploads/" + path.relative(UPLOAD_DIR, fp).replace(/\\/g, "/");
  if (!canAccessUpload(user, rel)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("无访问权限：请先登录，或该文件不属于你可见的工单");
  }
  // 流式 + Range：视频可拖进度条，大文件不整份进内存
  fs.stat(fp, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end("Not Found"); }
    const mime = MIME[path.extname(fp).toLowerCase()] || "application/octet-stream";
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
    if (m && (m[1] || m[2])) {
      let start, end;
      if (m[1]) { start = parseInt(m[1], 10); end = m[2] ? parseInt(m[2], 10) : st.size - 1; }
      else { start = Math.max(0, st.size - parseInt(m[2], 10)); end = st.size - 1; }
      if (isNaN(start) || isNaN(end) || start > end || end >= st.size) {
        res.writeHead(416, { "Content-Range": "bytes */" + st.size }); return res.end();
      }
      res.writeHead(206, {
        "Content-Type": mime,
        "Content-Range": "bytes " + start + "-" + end + "/" + st.size,
        "Content-Length": end - start + 1,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-cache",
      });
      fs.createReadStream(fp, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Length": st.size,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-cache",
      });
      fs.createReadStream(fp).pipe(res);
    }
  });
}

/* ================= HTTP 服务 ================= */
const server = http.createServer(async (req, res) => {
  const url = (req.url || "/").split("?")[0];
  try {
    /* ---- API ---- */
    if (url.startsWith("/api/")) {
      // 登录/登出/我 允许匿名访问
      if (url === "/api/login" && req.method === "POST") {
        const body = await readBody(req);
        const username = String(body.username || "").trim().toLowerCase();
        const password = String(body.password || "");
        const user = USERS.find((u) => u.username.toLowerCase() === username);
        if (!user || user.passHash !== hashPassword(password, user.salt)) {
          return sendJSON(res, 401, { ok: false, error: "用户名或密码错误" });
        }
        if (user.enabled === false) return sendJSON(res, 403, { ok: false, error: "该账号已被停用，请联系管理员" });
        if (user.approval === "pending") return sendJSON(res, 403, { ok: false, error: "账号已注册，待管理员审核通过后方可登录" });
        const token = createSession(user.id);
        user.lastLoginAt = new Date().toISOString();
        saveUsers();
        const cookies = [cookieHeader("sid", token, SESSION_TTL / 1000)];
        let autoLogin = false;
        if (body.remember) {
          const rem = createRemember(user.id);
          cookies.push(cookieHeader("rem", rem, REMEMBER_TTL / 1000));
          autoLogin = true;
        }
        res.setHeader("Set-Cookie", cookies);
        return sendJSON(res, 200, { ok: true, user: publicUser(user), autoLogin });
      }
      // 自助注册：仅限三个基础岗位职称，注册后进入待审批状态；管理员在「我的待办」审批通过后才可登录
      if (url === "/api/register" && req.method === "POST") {
        const body = await readBody(req);
        const username = String(body.username || "").trim().toLowerCase();
        const name = String(body.name || "").trim();
        const password = String(body.password || "");
        const roleId = String(body.roleId || "");
        const REG_ROLES = { role_yunying: "市场运营部", role_sheji: "平面设计组", role_jianmo: "三维制作组" };
        if (!REG_ROLES[roleId]) return sendJSON(res, 400, { ok: false, error: "请选择有效岗位" });
        if (!/^[a-z][a-z0-9_]{1,29}$/.test(username)) return sendJSON(res, 400, { ok: false, error: "用户名须以字母开头，2-30位字母/数字/下划线" });
        if (!name || name.length > 20) return sendJSON(res, 400, { ok: false, error: "请填写姓名（20字以内）" });
        if (password.length < 6 || password.length > 64) return sendJSON(res, 400, { ok: false, error: "密码须为6-64位" });
        if (USERS.some((x) => x.username.toLowerCase() === username)) return sendJSON(res, 400, { ok: false, error: "用户名已存在，请换一个" });
        if (USERS.some((x) => x.name === name)) return sendJSON(res, 400, { ok: false, error: "姓名已存在，重名请加区分（如：张三A）" });
        const role = DB.roles.find((r) => r.id === roleId);
        if (!role) return sendJSON(res, 400, { ok: false, error: "该岗位职称不存在，请联系管理员" });
        const salt = crypto.randomBytes(16).toString("hex");
        const nu = {
          id: uid(), username, name, dept: REG_ROLES[roleId],
          salt, passHash: hashPassword(password, salt), avatar: name[0] || role.name[0],
          roleId: role.id, roleName: role.name,
          extraRoleIds: [],
          team: "", isLead: false,
          isSuper: false, enabled: true, approval: "pending",
          permAdd: blankUserPerms(), permRemove: blankUserPerms(),
          permScope: clonePerms(role.perms), grantedBy: null,
          createdAt: new Date().toISOString(), lastLoginAt: null,
        };
        USERS.push(nu);
        syncMemberFromUser(nu);
        audit(name, "自助注册", `${name}（${role.name}）· 待管理员审核`);
        saveUsers();
        saveDB();
        return sendJSON(res, 200, { ok: true, id: nu.id, username: nu.username, pending: true });
      }
      if (url === "/api/autologin" && req.method === "POST") {
        const hit = getRememberUser(req);
        if (!hit || !hit.user || hit.user.enabled === false || hit.user.approval === "pending") {
          return sendJSON(res, 401, { ok: false, error: "自动登录已失效" });
        }
        const user = hit.user;
        const token = createSession(user.id);
        user.lastLoginAt = new Date().toISOString();
        saveUsers();
        // 续期记住令牌（保留 authVersion，否则改过密的账号下次自动登录会被判定为失效）
        REMEMBER.set(hit.token, { userId: user.id, expiresAt: Date.now() + REMEMBER_TTL, authVersion: authVersionOf(user) });
        saveRemember();
        res.setHeader("Set-Cookie", cookieHeader("sid", token, SESSION_TTL / 1000));
        return sendJSON(res, 200, { ok: true, user: publicUser(user), autoLogin: true });
      }
      if (url === "/api/logout" && req.method === "POST") {
        const cookie = req.headers.cookie || "";
        const m = cookie.match(/(?:^|;\s*)sid=([a-f0-9]+)/);
        if (m) SESSIONS.delete(m[1]);
        const body = await readBody(req);
        const rm = cookie.match(/(?:^|;\s*)rem=([a-f0-9]+)/);
        // 全部退出 = 同时清掉自动登录令牌
        if (body.all || body.clearRemember !== false) dropRemember(rm ? rm[1] : null);
        res.setHeader("Set-Cookie", [
          cookieHeader("sid", "", 0),
          cookieHeader("rem", "", 0),
        ]);
        return sendJSON(res, 200, { ok: true });
      }
      if (url === "/api/me") {
        const user = getSessionUser(req);
        if (!user) return sendJSON(res, 401, { ok: false, error: "未登录" });
        return sendJSON(res, 200, { ok: true, user: publicUser(user) });
      }

      // 其余接口需要登录
      const user = getSessionUser(req);
      if (!user) return sendJSON(res, 401, { ok: false, error: "未登录" });

      if (url === "/api/state" && req.method === "GET") {
        // [TEST] 扮演中也下发账号列表，便于切换回来
        const impActive = TEST_MODE && /(?:^|;\s*)imp=/.test(req.headers.cookie || "");
        const showUsers = can(user, "admin.users") || impActive;
        // 团队图片/优秀图片/公开作品页需要人员名单才能渲染人员页签；只下发不含权限与登录信息的精简名单
        const showTeamUsers = can(user, "pages.teamimg") || can(user, "pages.publicwork")
          || can(user, "pages.hall") || can(user, "pages.mgmtstats");
        return sendJSON(res, 200, {
          ok: true,
          user: publicUser(user),
          myPerms: effectivePerms(user),
          myPermScope: user.permScope || blankUserPerms(),
          myIsSuper: isSuperUser(user),
          prefs: prefsFor(user),
          testMode: TEST_MODE,
          impersonating: impActive,
          health: { work: WORK_HEALTH, dataDir: DATA_DIR },
          menuConfig: menuConfigFor(),
          menuEdit: canEditMenuConfig(user),
          menuIds: MENU_IDS.slice(),
          db: {
            orders: ordersFor(user),
            members: DB.members,
            settings: DB.settings,
            roles: DB.roles,
            announcements: DB.announcements || [],
            feedbacks: feedbacksFor(user),
            auditLogs: (DB.auditLogs || []).slice(-200),
            autoNo: DB.autoNo,
            requesterHistory: requesterHistoryFor(user),
            newOrderForm: newOrderFormFor(user),
            rev: DB.rev,
          },
          work: workPayload(user),
          users: showUsers ? USERS.map(publicUserFull) : undefined,
          teamUsers: showTeamUsers ? USERS.map(publicUser) : undefined,
        });
      }
      if (url === "/api/act" && req.method === "POST") {
        const body = await readBody(req);
        const result = applyAction(user, body);
        if (result.ok) {
          return sendJSON(res, 200, {
            ok: true,
            orderId: result.orderId,
            trashId: result.trashId,
            myPerms: effectivePerms(user),
            users: can(user, "admin.users") ? USERS.map(publicUserFull) : undefined,
            db: {
              orders: ordersFor(user),
              members: DB.members,
              settings: DB.settings,
              roles: DB.roles,
              announcements: DB.announcements || [],
              feedbacks: feedbacksFor(user),
              auditLogs: (DB.auditLogs || []).slice(-200),
              autoNo: DB.autoNo,
              requesterHistory: requesterHistoryFor(user),
              newOrderForm: newOrderFormFor(user),
              rev: DB.rev,
            },
            work: workPayload(user),
          });
        }
        return sendJSON(res, 400, { ok: false, error: result.error });
      }
      if (url === "/api/upload" && req.method === "POST") {
        const r = await handleUpload(req, user);
        return sendJSON(res, r.ok ? 200 : 400, r);
      }
      // 高保真只读预览：已上传表格取缓存 PDF
      if (url === "/api/office_pdf" && req.method === "GET") {
        const sp = new URL(req.url, "http://localhost").searchParams;
        const u = sp.get("u") || "";
        if (!/^\/uploads\//.test(u)) return sendJSON(res, 400, { ok: false, error: "地址不合法" });
        if (!canAccessUpload(user, u.split("?")[0])) return sendJSON(res, 403, { ok: false, error: "无权预览该文件" });
        const fp = path.normalize(path.join(UPLOAD_DIR, decodeURIComponent(u).replace(/^\/uploads/, "")));
        if (!fp.startsWith(UPLOAD_DIR) || !fs.existsSync(fp)) return sendJSON(res, 404, { ok: false, error: "文件不存在" });
        if (!/\.(xlsx|xls|csv)$/i.test(fp)) return sendJSON(res, 400, { ok: false, error: "仅支持表格转换" });
        return getOfficePdf(fp, (e, p) => {
          if (e) return sendJSON(res, 500, { ok: false, error: e.message });
          sendPdfFile(res, p);
        });
      }
      // 高保真只读预览：新建页未提交的本地表格，按内容哈希缓存
      if (url === "/api/office_pdf" && req.method === "POST") {
        const ct = req.headers["content-type"] || "";
        const raw = await readRawBuffer(req, MAX_UPLOAD);
        const f = parseMultipartFile(raw, ct);
        if (!f) return sendJSON(res, 400, { ok: false, error: "未找到文件" });
        if (!/\.(xlsx|xls|csv)$/i.test(f.ext)) return sendJSON(res, 400, { ok: false, error: "仅支持表格转换" });
        const key = crypto.createHash("sha1").update(f.data).digest("hex");
        const out = path.join(PDF_CACHE_DIR, key + ".pdf");
        if (fs.existsSync(out)) return sendPdfFile(res, out);
        const tmp = path.join(PDF_CACHE_DIR, "src_" + key + f.ext);
        fs.writeFileSync(tmp, f.data);
        return enqueueConvert(tmp, out, (e, p) => {
          try { fs.unlinkSync(tmp); } catch (e2) {}
          if (e) return sendJSON(res, 500, { ok: false, error: e.message });
          sendPdfFile(res, p);
        });
      }
      if (url === "/api/open_folder" && req.method === "POST") {
        const body = await readBody(req);
        let target = "";
        try { target = (body && body.path) || ""; } catch (e) { target = ""; }
        target = String(target).trim();
        if (!target) return sendJSON(res, 400, { ok: false, error: "未提供共享地址" });
        if (/[<>|*?]/.test(target) || target.length > 500)
          return sendJSON(res, 400, { ok: false, error: "地址格式不合法" });
        openFolder(target, (err) => {
          if (err) return sendJSON(res, 500, { ok: false, error: "打开失败：" + err.message });
          return sendJSON(res, 200, { ok: true });
        });
        return;
      }
      if (url === "/api/export") {
        if (!can(user, "admin.data")) return sendJSON(res, 403, { ok: false, error: "无权导出数据" });
        backupDB();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="orders-backup-${fmtDay()}.json"`,
        });
        return res.end(JSON.stringify({
          orders: DB.orders, members: DB.members, settings: DB.settings,
          roles: DB.roles, announcements: DB.announcements || [], autoNo: DB.autoNo,
          work: WORK, // 绩效/考勤数据随导出一起走，避免迁移后丢失
          exportedAt: new Date().toISOString(),
        }, null, 2));
      }
      // 管理统计 Excel 导出
      if (url === "/api/export/mgmt" && req.method === "GET") {
        const sp = new URL(req.url, "http://localhost").searchParams;
        const month = sp.get("month");
        if (!can(user, "pages.mgmtstats"))
          return sendJSON(res, 403, { ok:false, error:"无管理统计权限" });
        if (!MONTH_RE.test(month))
          return sendJSON(res, 400, { ok:false, error:"月份无效" });
        return sendDownload(res, buildMgmtWorkbook(month), month+"产能汇总表.xlsx",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      }
      // 个人绩效 Excel / 图片分类 ZIP 导出
      if ((url === "/api/export/perf" || url === "/api/export/imgs") && req.method === "GET") {
        const sp = new URL(req.url, "http://localhost").searchParams;
        const month = sp.get("month"), userId = sp.get("userId");
        if (!MONTH_RE.test(month))
          return sendJSON(res, 400, { ok:false, error:"月份无效" });
        const tu = USERS.find(u=>u.id===userId);
        if (!tu) return sendJSON(res, 400, { ok:false, error:"人员不存在" });
        const allowed = userId===user.id || isSuperUser(user)
          || can(user,"admin.grant") || can(user,"admin.daily");
        if (!allowed) return sendJSON(res, 403, { ok:false, error:"无权导出他人数据" });
        if (url === "/api/export/perf"){
          return sendDownload(res, buildPerfWorkbook(month,tu),
            month+"-工作量计算考核表-"+tu.name+".xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        }
        return sendDownload(res, buildImgZip(month,tu),
          tu.name+"-图片分类.zip", "application/zip");
      }
      if (url === "/api/import" && req.method === "POST") {
        if (!can(user, "admin.data")) return sendJSON(res, 403, { ok: false, error: "无权导入数据" });
        const body = await readBody(req);
        if (!body.orders || !Array.isArray(body.orders)) return sendJSON(res, 400, { ok: false, error: "文件格式不正确" });
        backupDB("pre-import");
        DB.orders = body.orders;
        if (body.members) DB.members = body.members;
        if (body.settings) DB.settings = Object.assign({}, DB.settings, body.settings);
        if (body.roles) DB.roles = body.roles;
        if (body.announcements) DB.announcements = body.announcements;
        if (body.autoNo) DB.autoNo = body.autoNo;
        if (body.work && typeof body.work === "object") {
          atomicWrite(WORK_FILE, body.work);
          loadWork();
        }
        audit(user.name, "导入数据", `导入 ${DB.orders.length} 条工单`);
        saveDB();
        return sendJSON(res, 200, { ok: true, count: DB.orders.length });
      }
      if (url === "/api/reset" && req.method === "POST") {
        if (!can(user, "admin.data")) return sendJSON(res, 403, { ok: false, error: "无权重置数据" });
        backupDB("pre-reset");
        // 菜单配置与个人偏好属于界面设置，不随业务数据重置一起丢失
        const keepMenuConfig = DB.menuConfig, keepUserPrefs = DB.userPrefs;
        DB = seedDB();
        if (keepMenuConfig) DB.menuConfig = keepMenuConfig;
        if (keepUserPrefs) DB.userPrefs = keepUserPrefs;
        audit(user.name, "重置数据", "工单与配置已重置为示例（菜单配置与个人偏好已保留）");
        saveDB();
        return sendJSON(res, 200, { ok: true });
      }
      if (url === "/api/users") {
        // [保留接口] 前端经 /api/state 全量下发用户列表，不单独调用此 GET；保留供外部集成/独立查询
        if (req.method === "GET") {
          if (!can(user, "admin.users")) return sendJSON(res, 403, { ok: false, error: "无权查看账号" });
          return sendJSON(res, 200, { ok: true, users: USERS.map(publicUserFull) });
        }
        if (req.method === "POST") {
          const body = await readBody(req);
          const { id, username, password, name, roleId, dept, enabled, isSuper, team, isLead, extraRoleIds } = body;

          /* --- 新增账号 --- */
          if (!id) {
            if (!can(user, "admin.user_add")) return sendJSON(res, 403, { ok: false, error: "无权添加账号" });
            if (!username || !password || !name || !roleId) return sendJSON(res, 400, { ok: false, error: "缺少必填项" });
            if (USERS.some((x) => x.username.toLowerCase() === username.toLowerCase()))
              return sendJSON(res, 400, { ok: false, error: "用户名已存在" });
            const role = DB.roles.find((r) => r.id === roleId);
            if (!role) return sendJSON(res, 400, { ok: false, error: "职称不存在" });
            if (isSuper && !isSuperUser(user)) return sendJSON(res, 403, { ok: false, error: "无权授予超级管理员" });
            // R1：新账号权限不得超过操作者
            const err1 = assertGrantable(user, role.perms);
            if (err1) return sendJSON(res, 403, { ok: false, error: "该职称权限超出你可下放范围：" + err1 });
            const exr = normalizeExtraRoles(extraRoleIds, role.id, user);
            if (exr.error) return sendJSON(res, 403, { ok: false, error: exr.error });
            const salt = crypto.randomBytes(16).toString("hex");
            const nu = {
              id: uid(), username, name, dept: dept || "",
              salt, passHash: hashPassword(password, salt), avatar: name[0] || role.name[0],
              roleId: role.id, roleName: role.name,
              extraRoleIds: exr.ids,
              team: String(team || ""), isLead: !!isLead,
              isSuper: !!isSuper, enabled: true,
              permAdd: blankUserPerms(), permRemove: blankUserPerms(),
              permScope: clonePerms(role.perms), grantedBy: user.id,
              createdAt: new Date().toISOString(), lastLoginAt: null,
            };
            USERS.push(nu);
            if (nu.isLead && nu.team) {
              USERS.forEach((x) => { if (x.id !== nu.id && x.team === nu.team && x.isLead) x.isLead = false; });
            }
            syncMemberFromUser(nu);
            audit(user.name, "添加账号", `${name}（${role.name}）`);
            saveUsers();
            saveDB();
            return sendJSON(res, 200, { ok: true, id: nu.id });
          }

          /* --- 编辑账号 --- */
          const u = USERS.find((x) => x.id === id);
          if (!u) return sendJSON(res, 404, { ok: false, error: "用户不存在" });
          const self = u.id === user.id;
          if (!self && !can(user, "admin.user_edit")) return sendJSON(res, 403, { ok: false, error: "无权编辑账号" });
          if (self && !can(user, "admin.user_edit") && (roleId !== undefined || enabled !== undefined || isSuper !== undefined))
            return sendJSON(res, 403, { ok: false, error: "无权修改自己的职称/状态" });
          const errM = assertManageable(user, u, { allowSelf: true });
          if (errM && !self) return sendJSON(res, 403, { ok: false, error: errM });
          if (isSuperUser(u) && !isSuperUser(user)) return sendJSON(res, 403, { ok: false, error: "无权修改超级管理员账号" });
          // 记录安全属性快照：任何安全变更都要让该账号的旧会话 / 自动登录令牌立即失效
          const secBefore = {
            enabled: u.enabled !== false, passHash: u.passHash,
            roleId: u.roleId, extra: JSON.stringify(u.extraRoleIds || []), isSuper: !!u.isSuper,
          };

          if (roleId !== undefined && roleId !== u.roleId) {
            const role = DB.roles.find((r) => r.id === roleId);
            if (!role) return sendJSON(res, 400, { ok: false, error: "职称不存在" });
            const err2 = assertGrantable(user, role.perms);
            if (err2) return sendJSON(res, 403, { ok: false, error: "该职称权限超出你可下放范围：" + err2 });
            u.roleId = role.id;
            u.roleName = role.name;
          }
          if (extraRoleIds !== undefined) {
            const exr = normalizeExtraRoles(extraRoleIds, u.roleId, user);
            if (exr.error) return sendJSON(res, 403, { ok: false, error: exr.error });
            u.extraRoleIds = exr.ids;
          }
          if (name && name !== u.name) {
            const oldName = u.name;
            u.name = name;
            renamePersonRefs(oldName, name);
          }
          if (dept !== undefined) u.dept = dept;
          if (team !== undefined || isLead !== undefined) {
            const newTeam = team !== undefined ? String(team || "") : (u.team || "");
            const newLead = isLead !== undefined ? !!isLead : !!u.isLead;
            // 每组只保留一个负责人
            if (newLead && newTeam) {
              USERS.forEach((x) => {
                if (x.id !== u.id && x.team === newTeam && x.isLead) x.isLead = false;
              });
            }
            u.team = newTeam;
            u.isLead = newTeam ? newLead : false;
          }
          if (enabled !== undefined) {
            if (isSuperUser(u)) return sendJSON(res, 403, { ok: false, error: "不能停用超级管理员账号" });
            u.enabled = !!enabled;
          }
          if (isSuper !== undefined) {
            if (!isSuperUser(user)) return sendJSON(res, 403, { ok: false, error: "无权调整超级管理员标记" });
            if (isSuperUser(u)) return sendJSON(res, 403, { ok: false, error: "超级管理员必须保持超管标记" });
            u.isSuper = !!isSuper;
          }
          if (password) {
            u.salt = crypto.randomBytes(16).toString("hex");
            u.passHash = hashPassword(password, u.salt);
          }
          const secChanged =
            (u.enabled !== false) !== secBefore.enabled ||
            u.passHash !== secBefore.passHash ||
            u.roleId !== secBefore.roleId ||
            JSON.stringify(u.extraRoleIds || []) !== secBefore.extra ||
            (!!u.isSuper) !== secBefore.isSuper;
          if (secChanged) {
            bumpAuthVersion(u);                 // 停用/改密/改权限 → 旧会话与记住令牌全部作废
            if (self) {                         // 本人操作保留当前这一个会话，避免刚改完就被踢出
              const cur = (req.headers.cookie || "").match(/(?:^|;\s*)sid=([a-f0-9]+)/);
              if (cur && !SESSIONS.has(cur[1]))
                SESSIONS.set(cur[1], { userId: u.id, createdAt: Date.now(), authVersion: authVersionOf(u) });
            }
          }
          audit(user.name, "编辑账号", `${u.name}${password ? "（已改密）" : ""}${secChanged ? "（已撤销旧会话）" : ""}`);
          syncMemberFromUser(u);
          saveUsers();
          saveDB();
          return sendJSON(res, 200, { ok: true });
        }
        if (req.method === "DELETE") {
          if (!can(user, "admin.user_del")) return sendJSON(res, 403, { ok: false, error: "无权删除账号" });
          const body = await readBody(req);
          const idx = USERS.findIndex((x) => x.id === body.id);
          if (idx < 0) return sendJSON(res, 404, { ok: false, error: "用户不存在" });
          const t = USERS[idx];
          if (isSuperUser(t)) return sendJSON(res, 400, { ok: false, error: "不能删除超级管理员账号" });
          const errD = assertManageable(user, t);
          if (errD) return sendJSON(res, 403, { ok: false, error: errD });
          // 安全校验：名下还有在制工单/未锁定记录时禁止删除，先转派
          const refs = countActiveRefs(t.name);
          if (refs.orders > 0 || refs.items > 0) {
            return sendJSON(res, 400, { ok: false,
              error: `该账号名下还有 ${refs.orders} 个在制工单、${refs.items} 条未锁定记录，请先转派/处理后再删除` });
          }
          audit(user.name, "删除账号", `${t.name}（${t.username}）`);
          USERS.splice(idx, 1);
          revokeUserSessions(t.id);            // 删除账号后旧会话立即失效
          dropRememberByUser(t.id);
          removeMemberByUser(t);
          saveUsers();
          saveDB();
          return sendJSON(res, 200, { ok: true });
        }
      }
      /* 注册审批：管理员对 pending 账号「通过」或「拒绝」 */
      if (url === "/api/approve-register" && req.method === "POST") {
        if (!can(user, "admin.user_edit")) return sendJSON(res, 403, { ok: false, error: "无权审批注册申请" });
        const body = await readBody(req);
        const u = USERS.find((x) => x.id === body.id);
        if (!u) return sendJSON(res, 404, { ok: false, error: "申请不存在" });
        if (u.approval !== "pending") return sendJSON(res, 400, { ok: false, error: "该申请已处理" });
        const action = body.action === "reject" ? "reject" : "approve";
        if (action === "approve") {
          // 审批通过：分配组别（可选）+ 启用账号
          if (body.team !== undefined) u.team = String(body.team || "");
          u.approval = "approved";
          u.enabled = true;
          syncMemberFromUser(u);
          audit(user.name, "通过注册申请", `${u.name}（${u.username}）`);
        } else {
          audit(user.name, "拒绝注册申请", `${u.name}（${u.username}）`);
          revokeUserSessions(u.id);
          dropRememberByUser(u.id);
          removeMemberByUser(u);
          const idx = USERS.indexOf(u);
          if (idx >= 0) USERS.splice(idx, 1);
        }
        saveUsers();
        saveDB();
        return sendJSON(res, 200, { ok: true, users: can(user, "admin.users") ? USERS.map(publicUserFull) : undefined });
      }
      /* [TEST] 测试模式：超级管理员切换成任意账号查看界面（上线前把 TEST_MODE 改为 false） */
      if (url === "/api/impersonate" && req.method === "POST") {
        if (!TEST_MODE) return sendJSON(res, 404, { ok: false, error: "测试模式未开启" });
        // 扮演中允许直接改扮他人：权限按 imp 里保存的原始管理员判断，当前 sid 已是目标账号
        const cookie = req.headers.cookie || "";
        const imp = cookie.match(/(?:^|;\s*)imp=([a-f0-9]+)/);
        const realSession = imp ? SESSIONS.get(imp[1]) : null;
        const realUser = realSession ? USERS.find((u) => u.id === realSession.userId) : user;
        if (!realUser || (!isSuperUser(realUser) && !can(realUser, "admin.grant")))
          return sendJSON(res, 403, { ok: false, error: "仅管理员可切换测试视角" });
        const body = await readBody(req);
        const target = USERS.find((u) => u.id === body.userId);
        if (!target) return sendJSON(res, 404, { ok: false, error: "用户不存在" });
        const cur = cookie.match(/(?:^|;\s*)sid=([a-f0-9]+)/);
        const newSid = createSession(target.id);
        const cookies = [cookieHeader("sid", newSid, SESSION_TTL / 1000)];
        // 保留最初的 imp 管理员 sid（不要覆盖成被扮演者），否则无法「回到管理员」
        const impSid = imp ? imp[1] : (cur ? cur[1] : null);
        if (impSid) cookies.push(cookieHeader("imp", impSid, SESSION_TTL / 1000));
        res.setHeader("Set-Cookie", cookies);
        audit(realUser.name, "切换测试视角", `临时以「${target.name}」身份查看`);
        saveDB();
        return sendJSON(res, 200, { ok: true, user: publicUser(target), real: publicUser(realUser) });
      }
      if (url === "/api/unimpersonate" && req.method === "POST") {
        if (!TEST_MODE) return sendJSON(res, 404, { ok: false, error: "测试模式未开启" });
        const cookie = req.headers.cookie || "";
        const imp = cookie.match(/(?:^|;\s*)imp=([a-f0-9]+)/);
        const cookies = [cookieHeader("imp", "", 0)];
        if (imp && SESSIONS.has(imp[1])) {
          cookies.unshift(cookieHeader("sid", imp[1], SESSION_TTL / 1000));
        }
        res.setHeader("Set-Cookie", cookies);
        return sendJSON(res, 200, { ok: true });
      }

      /* ---- 职称管理 ---- */
      if (url === "/api/roles") {
        // [保留接口] 前端经 /api/state 全量下发职称，不单独调用此 GET；保留供外部集成/独立查询
        if (req.method === "GET") {
          // 所有登录用户都可看职称名（用于下拉），但仅 admin.grant 可看完整权限配置
          const detail = can(user, "admin.grant");
          return sendJSON(res, 200, {
            ok: true,
            roles: DB.roles.map((r) => detail
              ? r
              : { id: r.id, name: r.name, builtin: r.builtin, isSuper: r.isSuper, desc: r.desc }),
          });
        }
        if (req.method === "POST") {
          if (!can(user, "admin.roles")) return sendJSON(res, 403, { ok: false, error: "无权管理职称" });
          const body = await readBody(req);
          const { id, name, desc, perms } = body;
          if (!name || !String(name).trim()) return sendJSON(res, 400, { ok: false, error: "请填写职称名称" });
          const nameStr = String(name).trim();
          if (id) {
            const r = DB.roles.find((x) => x.id === id);
            if (!r) return sendJSON(res, 404, { ok: false, error: "职称不存在" });
            if (DB.roles.some((x) => x.id !== id && x.name === nameStr))
              return sendJSON(res, 400, { ok: false, error: "职称名称已存在" });
            if (r.isSuper && !isSuperUser(user)) return sendJSON(res, 403, { ok: false, error: "无权修改超级管理员职称" });
            if (perms) {
              const target = clonePerms(perms);
              const err1 = assertGrantable(user, target);
              if (err1) return sendJSON(res, 403, { ok: false, error: err1 });
              if (!isSuperUser(user)) {
                for (const u of USERS.filter((x) => x.roleId === id)) {
                  const tmp = clonePerms(target);
                  const add = u.permAdd || {}, rem = u.permRemove || {};
                  PERM_GROUPS.forEach((g) => {
                    Object.keys(add[g] || {}).forEach((k) => { if (add[g][k]) tmp[g][k] = true; });
                    Object.keys(rem[g] || {}).forEach((k) => { if (rem[g][k]) tmp[g][k] = false; });
                  });
                  for (const k of grantedKeys(tmp)) {
                    if (!grantedKeys(effectivePerms(user)).has(k))
                      return { ok: false, error: "改后成员「" + u.name + "」权限将超过你，禁止" };
                  }
                }
              }
              r.perms = target;
            }
            r.name = nameStr;
            if (desc !== undefined) r.desc = String(desc || "");
            USERS.forEach((u) => { if (u.roleId === id) u.roleName = nameStr; });
            audit(user.name, "修改职称", `「${nameStr}」`);
            saveUsers();
            saveDB();
            return sendJSON(res, 200, { ok: true });
          }
          if (!can(user, "admin.grant")) return sendJSON(res, 403, { ok: false, error: "无权配置新职称的权限" });
          if (DB.roles.some((x) => x.name === nameStr)) return sendJSON(res, 400, { ok: false, error: "职称名称已存在" });
          const target = perms ? clonePerms(perms) : emptyPerms();
          const err1 = assertGrantable(user, target);
          if (err1) return sendJSON(res, 403, { ok: false, error: err1 });
          const nr = {
            id: "role_" + uid(), name: nameStr, builtin: false, isSuper: false,
            desc: String(desc || ""), perms: target,
          };
          DB.roles.push(nr);
          audit(user.name, "新建职称", `「${nameStr}」`);
          saveDB();
          return sendJSON(res, 200, { ok: true, id: nr.id });
        }
        if (req.method === "DELETE") {
          if (!can(user, "admin.roles")) return sendJSON(res, 403, { ok: false, error: "无权删除职称" });
          const body = await readBody(req);
          const idx = DB.roles.findIndex((x) => x.id === body.id);
          if (idx < 0) return sendJSON(res, 404, { ok: false, error: "职称不存在" });
          const r = DB.roles[idx];
          if (r.isSuper) return sendJSON(res, 400, { ok: false, error: "不能删除超级管理员职称" });
          const members = USERS.filter((u) => u.roleId === r.id);
          if (members.length) {
            // 有人占用时，必须指定转入的职称，避免出现无职称人员
            const moveTo = DB.roles.find((x) => x.id === body.moveTo);
            if (!moveTo) return sendJSON(res, 400, { ok: false, error: `该职称下还有 ${members.length} 人，请指定转入的职称` });
            if (moveTo.id === r.id) return sendJSON(res, 400, { ok: false, error: "转入的职称不能是自己" });
            if (moveTo.isSuper && !isSuperUser(user)) return sendJSON(res, 403, { ok: false, error: "无权把成员转入超级管理员职称" });
            const errG = assertGrantable(user, moveTo.perms);
            if (errG) return sendJSON(res, 403, { ok: false, error: "该职称权限超出你可下放范围：" + errG });
            members.forEach((u) => {
              u.roleId = moveTo.id;
              u.roleName = moveTo.name;
              syncMemberFromUser(u);
            });
            audit(user.name, "转移职称成员", `${members.length} 人从「${r.name}」转入「${moveTo.name}」`);
          }
          audit(user.name, "删除职称", `「${r.name}」`);
          // 清理兼任引用：把该职称从所有人的 extraRoleIds 移除
          USERS.forEach((u)=>{
            if(Array.isArray(u.extraRoleIds)&&u.extraRoleIds.includes(r.id)){
              u.extraRoleIds=u.extraRoleIds.filter(x=>x!==r.id);
            }
          });
          DB.roles.splice(idx, 1);
          saveUsers();
          saveDB();
          return sendJSON(res, 200, { ok: true, moved: members.length });
        }
      }

      /* ---- 公告 ---- */
      if (url === "/api/notices") {
        // [保留接口] 前端经 /api/state 全量下发公告，不单独调用此 GET；保留供外部集成/独立查询
        if (req.method === "GET") {
          return sendJSON(res, 200, { ok: true, announcements: DB.announcements || [] });
        }
        if (req.method === "POST") {
          if (!can(user, "admin.notice")) return sendJSON(res, 403, { ok: false, error: "无权管理公告" });
          const body = await readBody(req);
          const { id, title, content, pinned, startAt, endAt } = body;
          if (!title || !String(title).trim()) return sendJSON(res, 400, { ok: false, error: "请填写公告标题" });
          if (!DB.announcements) DB.announcements = [];
          if (id) {
            const a = DB.announcements.find((x) => x.id === id);
            if (!a) return sendJSON(res, 404, { ok: false, error: "公告不存在" });
            a.title = String(title).trim();
            a.content = String(content || "");
            a.pinned = !!pinned;
            a.startAt = startAt || null;
            a.endAt = endAt || null;
            a.updatedAt = new Date().toISOString();
            audit(user.name, "编辑公告", a.title);
            saveDB();
            return sendJSON(res, 200, { ok: true });
          }
          const na = {
            id: uid(), title: String(title).trim(), content: String(content || ""),
            by: user.name, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
            pinned: !!pinned, startAt: startAt || null, endAt: endAt || null, readBy: [],
          };
          DB.announcements.push(na);
          audit(user.name, "发布公告", na.title);
          saveDB();
          return sendJSON(res, 200, { ok: true, id: na.id });
        }
        if (req.method === "DELETE") {
          if (!can(user, "admin.notice")) return sendJSON(res, 403, { ok: false, error: "无权删除公告" });
          const body = await readBody(req);
          const idx = (DB.announcements || []).findIndex((x) => x.id === body.id);
          if (idx < 0) return sendJSON(res, 404, { ok: false, error: "公告不存在" });
          const t = DB.announcements[idx];
          audit(user.name, "删除公告", t.title);
          DB.announcements.splice(idx, 1);
          saveDB();
          return sendJSON(res, 200, { ok: true });
        }
      }
      if (url === "/api/notices/read" && req.method === "POST") {
        const body = await readBody(req);
        const a = (DB.announcements || []).find((x) => x.id === body.id);
        if (!a) return sendJSON(res, 404, { ok: false, error: "公告不存在" });
        if (!a.readBy) a.readBy = [];
        if (!a.readBy.includes(user.id)) a.readBy.push(user.id);
        saveDB();
        return sendJSON(res, 200, { ok: true });
      }

      /* ---- 备份管理 ---- */
      if (url === "/api/backups") {
        if (!can(user, "admin.backup")) return sendJSON(res, 403, { ok: false, error: "无权管理备份" });
        if (req.method === "GET") {
          const bdir = backupDirNow();
          const ups = walkUploads();
          const blobBytes = walkFiles(blobDir(bdir)).reduce((s, x) => s + x.size, 0);
          return sendJSON(res, 200, {
            ok: true,
            backups: listBackups(),
            dir: bdir,
            keep: backupKeep(),
            dataDir: DATA_DIR,
            uploadDir: UPLOAD_DIR,
            blobDir: blobDir(bdir),
            upload: {
              files: ups.length,
              bytes: ups.reduce((s, x) => s + x.size, 0),
              blobBytes,
            },
            trash: trashSummary(),
          });
        }
        if (req.method === "POST") {
          const body = await readBody(req);
          if (body.action === "create") {
            backupDB("manual-" + String(Date.now()).slice(-6));
            audit(user.name, "手动备份", "已创建一份手动备份");
            saveDB();
            return sendJSON(res, 200, { ok: true, backups: listBackups() });
          }
          if (body.action === "restore") {
            const r = restoreBackup(body.name, {
              ordersOnly: body.ordersOnly === true,
              restoreAttachments: body.restoreAttachments !== false,
            });
            if (!r.ok) return sendJSON(res, 400, r);
            audit(user.name, "恢复备份",
              `从 ${body.name} ${r.ordersOnly ? "仅恢复工单（账号/绩效保持当前）" : "整套恢复"}，快照 ${r.snapshot}，回填附件 ${r.uploadsRestored || 0} 个`);
            saveDB();
            // 整套恢复会清掉所有会话，给操作者补发一个新的登录态，避免被自己踢下线
            if (!r.ordersOnly) {
              const actor = USERS.find((u) => u.id === user.id);
              if (actor) res.setHeader("Set-Cookie", cookieHeader("sid", createSession(actor.id), SESSION_TTL / 1000));
            }
            return sendJSON(res, 200, { ok: true, warning: r.warning || "", uploadsRestored: r.uploadsRestored || 0 });
          }
          if (body.action === "settings") {
            if (!isSuperUser(user) && !can(user, "admin.data"))
              return sendJSON(res, 403, { ok: false, error: "无权修改备份配置" });
            if (body.keep !== undefined) {
              const n = Number(body.keep);
              if (!(n > 0 && n <= 365)) return sendJSON(res, 400, { ok: false, error: "保留份数需在 1-365 之间" });
              DB.settings.backupKeep = n;
            }
            if (body.dir !== undefined) {
              const d = String(body.dir || "").trim();
              // 允许绝对路径或相对项目根目录的路径（相对路径换机器仍跟随项目，不会写死老盘）
              if (/[<>|*?"\x00-\x1f]/.test(d)) return sendJSON(res, 400, { ok: false, error: "备份目录含非法字符" });
              DB.settings.backupDir = d;
            }
            if (body.trashRetentionDays !== undefined) {
              const n = Number(body.trashRetentionDays);
              if (!(n > 0 && n <= 3650)) return sendJSON(res, 400, { ok: false, error: "回收站保留天数需在 1-3650 之间" });
              DB.settings.trashRetentionDays = n;
            }
            // 改目录后立即备份一份到新位置，并校验可写
            backupDB("manual-" + String(Date.now()).slice(-6));
            audit(user.name, "修改备份配置", `保留 ${DB.settings.backupKeep} 份，目录 ${DB.settings.backupDir || "默认"}，回收站 ${DB.settings.trashRetentionDays || DEFAULT_TRASH_RETENTION} 天`);
            saveDB();
            return sendJSON(res, 200, { ok: true, dir: backupDirNow() });
          }
          return sendJSON(res, 400, { ok: false, error: "未知操作" });
        }
        if (req.method === "DELETE") {
          const body = await readBody(req);
          const r = deleteBackup(body.name);
          if (!r.ok) return sendJSON(res, 400, r);
          audit(user.name, "删除备份", body.name);
          saveDB();
          return sendJSON(res, 200, { ok: true });
        }
      }

      /* ---- 回收站文件预览（仅数据管理权限） ---- */
      if (url === "/api/trash/file") {
        if (!can(user, "admin.data") && !can(user, "admin.backup"))
          return sendJSON(res, 403, { ok: false, error: "无权查看回收站文件" });
        const sp = new URL(req.url, "http://localhost").searchParams;
        const id = sp.get("id") || "";
        const rel = sp.get("rel") || "";
        const j = readTrash();
        const it = (j.items || []).find((x) => x.id === id);
        if (!it) return sendJSON(res, 404, { ok: false, error: "回收站条目不存在" });
        if (!(it.files || []).some((f) => f.rel === rel))
          return sendJSON(res, 403, { ok: false, error: "文件不属于该回收站条目" });
        const root = trashItemDir(id);
        const fp = path.normalize(path.join(root, rel));
        const inside = path.relative(root, fp);
        if (inside.startsWith("..") || path.isAbsolute(inside))
          return sendJSON(res, 403, { ok: false, error: "非法文件路径" });
        fs.stat(fp, (err, st) => {
          if (err || !st.isFile()) return sendJSON(res, 404, { ok: false, error: "文件已不存在" });
          const mime = MIME[path.extname(fp).toLowerCase()] || "application/octet-stream";
          const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
          if (m && (m[1] || m[2])) {
            let start, end;
            if (m[1]) { start = parseInt(m[1], 10); end = m[2] ? parseInt(m[2], 10) : st.size - 1; }
            else { start = Math.max(0, st.size - parseInt(m[2], 10)); end = st.size - 1; }
            if (isNaN(start) || isNaN(end) || start > end || end >= st.size) {
              res.writeHead(416, { "Content-Range": "bytes */" + st.size }); return res.end();
            }
            res.writeHead(206, {
              "Content-Type": mime,
              "Content-Range": `bytes ${start}-${end}/${st.size}`,
              "Content-Length": end - start + 1,
              "Accept-Ranges": "bytes",
              "Cache-Control": "no-store",
            });
            fs.createReadStream(fp, { start, end }).pipe(res);
          } else {
            res.writeHead(200, {
              "Content-Type": mime,
              "Content-Length": st.size,
              "Accept-Ranges": "bytes",
              "Cache-Control": "no-store",
            });
            fs.createReadStream(fp).pipe(res);
          }
        });
        return;
      }

      /* ---- 回收站 ---- */
      if (url === "/api/trash") {
        if (!can(user, "admin.data") && !can(user, "admin.backup"))
          return sendJSON(res, 403, { ok: false, error: "无权访问回收站" });
        if (req.method === "GET") {
          return sendJSON(res, 200, {
            ok: true,
            items: listTrash(),
            summary: trashSummary(),
          });
        }
        if (req.method === "POST") {
          const body = await readBody(req);
          if (body.action === "restore") {
            const r = restoreTrash(body.id);
            if (!r.ok) return sendJSON(res, 400, r);
            audit(user.name, "回收站还原", `${r.kind} ${body.id}，还原文件 ${r.filesRestored || 0}`);
            saveDB(); saveWork();
            return sendJSON(res, 200, { ok: true, ...r });
          }
          if (body.action === "purge") {
            const r = purgeTrashItem(body.id);
            if (!r.ok) return sendJSON(res, 400, r);
            audit(user.name, "回收站彻底删除", body.id);
            return sendJSON(res, 200, { ok: true });
          }
          if (body.action === "purgeExpired") {
            const r = purgeExpiredTrash();
            audit(user.name, "回收站清理过期", `${r.purged} 条`);
            return sendJSON(res, 200, { ok: true, ...r });
          }
          if (body.action === "settings") {
            if (!isSuperUser(user) && !can(user, "admin.data"))
              return sendJSON(res, 403, { ok: false, error: "无权修改回收站配置" });
            if (body.retentionDays !== undefined) {
              const n = Number(body.retentionDays);
              if (!(n > 0 && n <= 3650)) return sendJSON(res, 400, { ok: false, error: "保留天数需在 1-3650 之间" });
              DB.settings.trashRetentionDays = n;
            }
            audit(user.name, "修改回收站配置", `保留 ${DB.settings.trashRetentionDays} 天`);
            saveDB();
            return sendJSON(res, 200, { ok: true });
          }
          return sendJSON(res, 400, { ok: false, error: "未知操作" });
        }
      }

      /* ---- 数据清理 ---- */
      if (url === "/api/data/cleanup" && req.method === "POST") {
        if (!can(user, "admin.data")) return sendJSON(res, 403, { ok: false, error: "无权清理数据" });
        const body = await readBody(req);
        const { scope, status } = body;
        backupDB("pre-cleanup");
        const before = DB.orders.length;
        let shouldRemove;
        if (scope === "closed" || scope === "delivered") {
          shouldRemove = (o) => o.status !== "已完成";
        } else if (scope === "status" && status) {
          shouldRemove = (o) => o.status !== status;
        } else if (scope === "placeholder") {
          // 占位单：已派平面姓名（assignee）但处于待设计且未点「确认开始」(无 startedAt)，且等待超过 3 天
          const days = Math.max(1, Math.min(365, Number(body.days) || 3));
          const cutoff = Date.now() - days * 86400000;
          shouldRemove = (o) => !(o.status === "待设计" && o.assignee && !o.startedAt && o.createdAt && new Date(o.createdAt).getTime() < cutoff);
        } else {
          return sendJSON(res, 400, { ok: false, error: "清理范围无效" });
        }
        const removedOrders = DB.orders.filter((o) => !shouldRemove(o));
        // 被清理的工单进回收站（数据快照；附件文件保留原处，由附件备份兜底，避免误删共享文件）
        if (removedOrders.length) {
          for (const o of removedOrders) {
            addToTrash({
              kind: "order",
              label: (o.title || o.orderNo || "工单") + "（" + (o.status || "") + "）",
              deletedBy: user.name,
              payload: { order: JSON.parse(JSON.stringify(o)) },
              files: [],
            });
          }
        }
        DB.orders = DB.orders.filter(shouldRemove);
        const removed = before - DB.orders.length;
        audit(user.name, "清理数据", `清除 ${removed} 条工单（${scope}${status ? ":" + status : ""}），已移入回收站`);
        saveDB();
        return sendJSON(res, 200, { ok: true, removed, trashed: removedOrders.length });
      }

      /* ---- 字段标签 & 排单工期设置 ---- */
      if (url === "/api/options") {
        // [保留接口] 前端经 /api/state 全量下发字段/工期，不单独调用此 GET；保留供外部集成/独立查询
        if (req.method === "GET") {
          return sendJSON(res, 200, {
            ok: true,
            tags: (DB.settings && DB.settings.tags) || defaultTags(),
            designTypes: (DB.settings && DB.settings.designTypes) || defaultDesignTypes(),
            warnRatio: (DB.settings && DB.settings.warnRatio) || 0.5,
            holidays: (DB.settings && DB.settings.holidays) || { offs: [], works: [] },
            projectLeads: (DB.settings && DB.settings.projectLeads) || defaultProjectLeads(),
            memberAssign: (DB.settings && DB.settings.memberAssign) || defaultMemberAssign(),
          });
        }
        if (req.method === "POST") {
          if (!can(user, "admin.settings")) return sendJSON(res, 403, { ok: false, error: "无权修改字段设置" });
          const body = await readBody(req);
          if (!DB.settings) DB.settings = defaultSettings();
          if (body.tags) {
            const t = {};
            ["department", "projectGroup", "goodsLevel", "priority", "remark"].forEach((k) => {
              const arr = body.tags[k];
              if (Array.isArray(arr)) {
                t[k] = arr.map((s) => String(s).trim()).filter(Boolean);
              } else {
                t[k] = (DB.settings.tags && DB.settings.tags[k]) || [];
              }
            });
            DB.settings.tags = t;
          }
          if (body.designTypes) {
            if (!Array.isArray(body.designTypes) || !body.designTypes.length)
              return sendJSON(res, 400, { ok: false, error: "至少保留一个设计类型" });
            const list = [];
            for (const d of body.designTypes) {
              const name = String(d.name || "").trim();
              if (!name) return sendJSON(res, 400, { ok: false, error: "设计类型名称不能为空" });
              const days = Number(d.days);
              const modelDays = Number(d.modelDays);
              if (!(days > 0 && days <= 365)) return sendJSON(res, 400, { ok: false, error: `「${name}」纯排版天数需在 1-365 之间` });
              if (!(modelDays >= 0 && modelDays <= 365)) return sendJSON(res, 400, { ok: false, error: `「${name}」建模附加天数需在 0-365 之间` });
              const num = (v, fb) => (Number(v) > 0 && Number(v) <= 365) ? Number(v) : fb;
              list.push({
                name, days, modelDays,
                daysMin: num(d.daysMin, days), daysMax: num(d.daysMax, days),
                modelMin: num(d.modelMin, modelDays), modelMax: num(d.modelMax, modelDays),
              });
            }
            if (new Set(list.map((x) => x.name)).size !== list.length)
              return sendJSON(res, 400, { ok: false, error: "设计类型名称不能重复" });
            DB.settings.designTypes = list;
          }
          if (body.warnRatio !== undefined) {
            const r = Number(body.warnRatio);
            if (!(r > 0 && r < 1)) return sendJSON(res, 400, { ok: false, error: "预警比例需在 0-1 之间" });
            DB.settings.warnRatio = r;
          }
if (body.holidays !== undefined) {
              const h = body.holidays || {};
              const clean = (arr) => Array.isArray(arr)
                ? Array.from(new Set(arr.map((s) => String(s).trim()).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s)))).slice(0, 800)
                : [];
              DB.settings.holidays = { offs: clean(h.offs), works: clean(h.works) };
}
          if (body.projectLeads !== undefined) {
            if (!Array.isArray(body.projectLeads)) return sendJSON(res, 400, { ok: false, error: "项目分工格式不正确" });
            DB.settings.projectLeads = body.projectLeads
              .filter((x) => x && String(x.project || "").trim())
              .map((x) => ({
                project: String(x.project).trim().slice(0, 40),
                aliases: Array.isArray(x.aliases) ? x.aliases.map((a) => String(a).trim()).filter(Boolean).slice(0, 12) : [],
                designLead: String(x.designLead || "").trim().slice(0, 30),
                modelLead: String(x.modelLead || "").trim().slice(0, 30),
              }));
          }
          if (body.memberAssign !== undefined) {
            if (!Array.isArray(body.memberAssign)) return sendJSON(res, 400, { ok: false, error: "个人分工格式不正确" });
            const names = new Set((DB.members || []).map((m) => m.name));
            DB.settings.memberAssign = body.memberAssign
              .filter((x) => x && names.has(String(x.name || "")))
              .map((x) => ({
                name: String(x.name).trim(),
                team: String(x.team || "").trim(),
                main: Array.isArray(x.main) ? x.main.map((a) => String(a).trim()).filter(Boolean) : [],
                support: Array.isArray(x.support) ? x.support.map((a) => String(a).trim()).filter(Boolean) : [],
              }));
          }
          audit(user.name, "修改字段设置", `设计类型 ${DB.settings.designTypes.length} 项，项目分工 ${(DB.settings.projectLeads || []).length} 项，放假日历 休${(((DB.settings.holidays || {}).offs) || []).length} 天 / 补班 ${(((DB.settings.holidays || {}).works) || []).length} 天`);
          saveDB();
          return sendJSON(res, 200, {
            ok: true,
            tags: DB.settings.tags,
            designTypes: DB.settings.designTypes,
            warnRatio: DB.settings.warnRatio,
            holidays: DB.settings.holidays || { offs: [], works: [] },
            projectLeads: DB.settings.projectLeads,
            memberAssign: DB.settings.memberAssign,
          });
        }
      }

      /* ---- 菜单展示配置：所有人可读，仅管理员可写（与功能权限无关） ---- */
      if (url === "/api/menu-config") {
        if (req.method === "GET") {
          return sendJSON(res, 200, {
            ok: true,
            config: menuConfigFor(),
            defaults: defaultMenuConfig(),
            canEdit: canEditMenuConfig(user),
            menuIds: MENU_IDS.slice(),
          });
        }
        if (req.method === "POST") {
          if (!canEditMenuConfig(user)) return sendJSON(res, 403, { ok: false, error: "无权修改菜单配置" });
          const body = await readBody(req);
          if (body.action === "reset") {
            delete DB.menuConfig;
            saveDB();
            audit(user.name, "恢复默认菜单", "已清除全局菜单配置");
            return sendJSON(res, 200, { ok: true, config: menuConfigFor() });
          }
          if (body.action === "save") {
            const norm = normalizeMenuConfig(body.config);
            DB.menuConfig = Object.assign({}, norm.config, {
              updatedAt: new Date().toISOString(), updatedBy: user.name,
            });
            saveDB();
            audit(user.name, "保存菜单配置", `${DB.menuConfig.groups.length} 个分类，隐藏 ${DB.menuConfig.hidden.length} 项${norm.repaired ? "（已自动修复异常配置）" : ""}`);
            return sendJSON(res, 200, { ok: true, config: menuConfigFor(), repaired: norm.repaired });
          }
          return sendJSON(res, 400, { ok: false, error: "未知操作" });
        }
      }

      /* ---- 数据管理：存储扫描 / 归档式清理 / 还原 ---- */
      if (url === "/api/storage") {
        const mayScan = isSuperUser(user) || can(user, "admin.backup") || can(user, "admin.data");
        if (!mayScan) return sendJSON(res, 403, { ok: false, error: "无权查看存储信息" });
        if (req.method === "GET") {
          const s = storageScan();
          return sendJSON(res, 200, {
            ok: true,
            disk: s.disk,
            summary: s.summary,
            groups: s.groups.map((g) => ({
              key: g.key, label: g.label, desc: g.desc, count: g.count, bytes: g.bytes,
              items: g.items.slice(0, 30).map((x) => ({ rel: x.rel, size: x.size, at: new Date(x.mt).toISOString() })),
            })),
            archives: storageArchives(),
            health: { work: WORK_HEALTH },
            dataDir: DATA_DIR,
            archiveDir: CLEANUP_ARCHIVE_DIR,
            graceDays: ORPHAN_GRACE_DAYS,
          });
        }
        if (req.method === "POST") {
          if (!(isSuperUser(user) || can(user, "admin.data")))
            return sendJSON(res, 403, { ok: false, error: "无权执行清理或还原" });
          const body = await readBody(req);
          if (body.action === "undo") {
            const r = storageUndo(body.archive);
            if (!r.ok) return sendJSON(res, 400, r);
            audit(user.name, "还原清理归档", `${body.archive}，还原 ${r.restored} 个文件`);
            saveDB();
            return sendJSON(res, 200, r);
          }
          if (body.action === "cleanup") {
            const r = storageCleanup({ keys: body.keys, olderThanDays: body.olderThanDays, dryRun: !!body.dryRun, by: user.name });
            if (!r.ok) return sendJSON(res, 400, r);
            if (!r.dryRun && r.moved) {
              audit(user.name, "存储清理", `归档 ${r.moved} 个文件（${fmtBytes(r.bytes)}）到 ${r.archive}`);
              saveDB();
            }
            return sendJSON(res, 200, r);
          }
          return sendJSON(res, 400, { ok: false, error: "未知操作" });
        }
      }

      return sendJSON(res, 404, { ok: false, error: "接口不存在" });
    }

    /* ---- 上传附件：必须先登录，且按归属鉴权 ---- */
    if (url.startsWith("/uploads/")) {
      const uploadUser = getSessionUser(req);
      if (!uploadUser) return sendJSON(res, 401, { ok: false, error: "请先登录后访问附件" });
      return serveUpload(req, res, url, uploadUser);
    }

    /* ---- 静态文件 ---- */
    serveStatic(req, res, url);
  } catch (e) {
    console.error("[server]", e);
    try { sendJSON(res, 500, { ok: false, error: "服务器内部错误" }); } catch {}
  }
});

/* ================= 启动 ================= */
function lanIPs() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === "IPv4" && !net.internal) out.push(net.address);
    }
  }
  return out;
}

/* ================= 数据迁移（幂等） ================= */
function migrateDB() {
  let changed = false;
  // 问题反馈集合兜底（幂等）：任何版本升级/恢复后都保证存在
  if (!Array.isArray(DB.feedbacks)) { DB.feedbacks = []; changed = true; }
  if (!DB.roles) {
    const old = DB.permissions || {};
    const idMap = {
      "运营": "role_yunying", "主管": "role_zhuguan", "设计师": "role_sheji",
      "审核": "role_shenhe", "建模": "role_jianmo", "管理员": "role_admin",
    };
    const names = Object.keys(old);
    DB.roles = names.map((name) => {
      const src = old[name] || {};
      const p = emptyPerms();
      Object.keys(src.pages || {}).forEach((k) => { if (PAGE_DEFS.includes(k)) p.pages[k] = !!src.pages[k]; });
      Object.keys(src.actions || {}).forEach((k) => { if (ACTION_DEFS.includes(k)) p.actions[k] = !!src.actions[k]; });
      return {
        id: idMap[name] || "role_" + uid(),
        name, builtin: !!idMap[name],
        isSuper: name === "管理员",
        desc: "",
        perms: name === "管理员" ? allPerms() : p,
      };
    });
    if (!DB.roles.some((r) => r.isSuper)) {
      DB.roles.push(defaultRoles().find((r) => r.isSuper));
    }
    delete DB.permissions;
    changed = true;
    console.log("[migrate] permissions → roles 完成，共 " + DB.roles.length + " 个职称");
  }
  if (!DB.announcements) { DB.announcements = []; changed = true; }
  if (!DB.auditLogs) { DB.auditLogs = []; changed = true; }
  // 旧工单状态收敛；取消双质检后，存量待审单按新流程直接收敛
  if (Array.isArray(DB.orders)) {
    const now = new Date().toISOString();
    for (const ord of DB.orders) {
      if (ord.status === "设计待审") {
        ord.status = "已完成";
        ord.completedAt = ord.completedAt || ord.submittedAt || now;
        ord.actualHours = ord.startedAt
          ? Math.max(0, hoursBetween(ord.startedAt, ord.completedAt) - (ord.suspendedTotal || 0) / 3600000)
          : 0;
        addLog(ord, "系统", "迁移完成", "取消终稿质检，存量待审单直接交付完成");
        generateWorkItems(ord, { name: ord.assignee || "系统", id: "" });
        changed = true;
      } else if (ord.status === "渲染待审") {
        ord.status = "待设计";
        ord.assignee = ord.designer || "";
        addLog(ord, "系统", "迁移交回平面", "取消渲染质检，存量待审单交回平面做终稿");
        changed = true;
      } else if (ord.status && STATUS_MIGRATE[ord.status] && ord.status !== STATUS_MIGRATE[ord.status]) {
        ord.status = STATUS_MIGRATE[ord.status];
        changed = true;
      }
    }
  }
  // 旧流程动作 → 新流程动作（4 状态流程），跑一次后不再触发
  if (DB.roles) {
    for (const r of DB.roles) {
      if (r.perms && needsActionMigrate(r.perms.actions)) {
        r.perms.actions = migrateActionPerms(r.perms.actions);
        changed = true;
      }
      // 原有派单/派建模动作的职称，自动开通派单台页面可见性
      if (r.perms && ((r.perms.actions && (r.perms.actions.dispatch || r.perms.actions.assignmodel)))) {
        if (!r.perms.pages) r.perms.pages = {};
        if (!r.perms.pages.dispatch) { r.perms.pages.dispatch = true; changed = true; }
      }
    }
  }
  // 权限表补齐缺失的 key（新增权限点后旧数据需要归一化）
  if (DB.roles) {
    for (const r of DB.roles) {
      const before = JSON.stringify(r.perms);
      r.perms = normalizePerms(r.perms);
      if (JSON.stringify(r.perms) !== before) changed = true;
    }
  }
  if (!DB.settings) DB.settings = {};
  if (DB.settings.backupKeep === undefined) { DB.settings.backupKeep = 30; changed = true; }
  if (DB.settings.backupDir === undefined) { DB.settings.backupDir = ""; changed = true; }
  if (DB.settings.trashRetentionDays === undefined) { DB.settings.trashRetentionDays = DEFAULT_TRASH_RETENTION; changed = true; }
  if (!DB.settings.tags) { DB.settings.tags = defaultTags(); changed = true; }
  if (!DB.settings.tags.priority) { DB.settings.tags.priority = defaultTags().priority; changed = true; }
  if (!DB.settings.designTypes) { DB.settings.designTypes = defaultDesignTypes(); changed = true; }
  if (DB.settings.warnRatio === undefined) { DB.settings.warnRatio = 0.5; changed = true; }
if (!DB.settings.holidays || !Array.isArray(DB.settings.holidays.offs) || !Array.isArray(DB.settings.holidays.works)) {
    const oldH = DB.settings.holidays || {};
    DB.settings.holidays = { offs: Array.isArray(oldH.offs) ? oldH.offs : [], works: Array.isArray(oldH.works) ? oldH.works : [] };
    changed = true;
}
  if (!DB.schemaVersion) { DB.schemaVersion = 2; changed = true; }
  // v3：4 状态流程的动作权限重算（只重算内置职称，自定义职称保留）
  if (DB.schemaVersion < 3) {
    const BUILTIN_ACTION_DEFAULTS = {
      "运营": ["create", "change"],
      "主管": ["dispatch", "change", "reassign"],
      "设计师": ["model", "submit"],
      "审核": ["review_render", "review_design"],
      "建模": ["assignmodel", "submit"],
      "管理员": ACTION_DEFS.slice(),
    };
    for (const r of DB.roles || []) {
      const def = BUILTIN_ACTION_DEFAULTS[r.name];
      if (def && r.perms) {
        const a = {};
        ACTION_DEFS.forEach((k) => (a[k] = def.includes(k)));
        r.perms.actions = a;
      }
    }
    DB.schemaVersion = 3;
    changed = true;
    console.log("[migrate] v3：内置职称动作权限已按 4 状态流程重算");
  }
  // v4：团队公开绩效页 / 优秀图片墙默认对团队公开；调分留痕默认仅管理员（false）
  if (DB.schemaVersion < 4) {
    for (const r of DB.roles || []) {
      if (r.isSuper || !r.perms) continue;
      r.perms.pages.publicwork = true;
      r.perms.pages.hall = true;
    }
    DB.schemaVersion = 4;
    changed = true;
    console.log("[migrate] v4：团队绩效页 / 优秀图片墙默认公开");
  }
  // v5：团队图片页默认对团队公开（只读查看，操作权限另由后端接口把关）
  if (DB.schemaVersion < 5) {
    for (const r of DB.roles || []) {
      if (r.isSuper || !r.perms) continue;
      r.perms.pages.teamimg = true;
    }
    DB.schemaVersion = 5;
    changed = true;
    console.log("[migrate] v5：团队图片页默认公开");
  }
  // v6：日常管理（工作天数 + 表外加分）默认开放给主管与管理员
  if (DB.schemaVersion < 6) {
    for (const r of DB.roles || []) {
      if (!r.perms) continue;
      if (r.isSuper || r.id === "role_zhuguan") r.perms.admin.daily = true;
    }
    DB.schemaVersion = 6;
    changed = true;
    console.log("[migrate] v6：日常管理权限开放给主管/管理员");
  }
  // v7：管理统计页 + 月度锁定，仅开放给主管与管理员
  if (DB.schemaVersion < 7) {
    for (const r of DB.roles || []) {
      if (!r.perms) continue;
      if (!r.perms.pages) r.perms.pages = {};
      if (!r.perms.admin) r.perms.admin = {};
      r.perms.pages.mgmtstats = false;
      r.perms.admin.monthlock = false;
      if (r.isSuper || r.id === "role_zhuguan") {
        r.perms.pages.mgmtstats = true;
        r.perms.admin.monthlock = true;
      }
    }
    DB.schemaVersion = 7;
    changed = true;
    console.log("[migrate] v7：管理统计/月度锁定开放给主管与管理员");
  }
  if (DB.schemaVersion < 8) {
    DB.requesterHistory = DB.requesterHistory || {};
    for (const o of DB.orders || []) {
      if (!o.requester) o.requester = o.createdBy || "";
      if (o.designer === undefined) o.designer = "";
      if (o.renderer === undefined) o.renderer = "";
      // 旧单只有当前责任人：纯排版单无渲染环节一律记设计，其余按成员归属回填（被覆盖的历史角色无法恢复）
      if (o.assignee && !o.designer && !o.renderer) {
        const m = (DB.members || []).find((x) => x.name === o.assignee);
        if (o.needModeling === false || memberKind(m) === "design") o.designer = o.assignee;
        else o.renderer = o.assignee;
      }
    }
    DB.schemaVersion = 8;
    changed = true;
    console.log("[migrate] v8：工单补需求者与设计/渲染责任人");
  }
  // v9：6 状态流程（渲染前置 + 双审核），重算内置职称动作权限，自定义职称仅补新权限点
  if (DB.schemaVersion < 9) {
    const BUILTIN_ACTION_V9 = {
      "运营": ["create", "change"],
      "主管": ["dispatch", "change", "reassign"],
      "设计师": ["model", "submit"],
      "审核": ["review_render", "review_design"],
      "建模": ["assignmodel", "submit"],
    };
    for (const r of DB.roles || []) {
      if (!r.perms) continue;
      if (r.isSuper) {
        const sa = {}; ACTION_DEFS.forEach((k) => (sa[k] = true)); r.perms.actions = sa; continue;
      }
      const def = BUILTIN_ACTION_V9[r.name];
      if (!def) {
        const a = r.perms.actions || {};
        ACTION_DEFS.forEach((k) => { if (a[k] === undefined) a[k] = false; });
        delete a.finish;
        r.perms.actions = a;
        continue;
      }
      const a = {};
      ACTION_DEFS.forEach((k) => (a[k] = def.includes(k)));
      r.perms.actions = a;
    }
    for (const o of DB.orders || []) {
      if (o.renderReview === undefined) o.renderReview = null;
      if (o.designReview === undefined) o.designReview = null;
    }
    DB.schemaVersion = 9;
    changed = true;
    console.log("[migrate] v9：内置职称按 6 状态流程重算，新增双审核权限");
  }
  // v10：工单交付物（渲染/平面各一组图片 + 共享盘地址）
  if (DB.schemaVersion < 10) {
    for (const o of DB.orders || []) {
      if (!o.renderDelivery || !Array.isArray(o.renderDelivery.images))
        o.renderDelivery = { images: Array.isArray(o.previewImages) ? o.previewImages.slice() : [], sharePath: "" };
      if (!o.designDelivery || !Array.isArray(o.designDelivery.images))
        o.designDelivery = { images: [], sharePath: o.deliveryPath || "" };
    }
    DB.schemaVersion = 10;
    changed = true;
    console.log("[migrate] v10：工单新增渲染/平面交付物字段");
  }
  // v11：手动确认状态机（待设计/待渲染 + start），重算内置职称动作权限
  if (DB.schemaVersion < 11) {
    const BUILTIN_ACTION_V11 = {
      "运营": ["create", "change"],
      "主管": ["dispatch", "change", "reassign"],
      "设计师": ["start", "model", "submit"],
      "审核": ["review_render", "review_design"],
      "建模": ["start", "assignmodel", "submit"],
    };
    for (const r of DB.roles || []) {
      if (!r.perms) continue;
      if (r.isSuper) {
        const sa = {}; ACTION_DEFS.forEach((k) => (sa[k] = true)); r.perms.actions = sa; continue;
      }
      const a = r.perms.actions || {};
      const def = BUILTIN_ACTION_V11[r.name];
      if (def) ACTION_DEFS.forEach((k) => { a[k] = def.includes(k); });
      else ACTION_DEFS.forEach((k) => { if (a[k] === undefined) a[k] = false; });
      r.perms.actions = a;
    }
    DB.schemaVersion = 11;
    changed = true;
    console.log("[migrate] v11：手动确认状态机，新增待设计/待渲染与 start 权限");
  }

  if (DB.schemaVersion < 12) {
    // 幂等修复：按角色 id 校正内置职称动作权限（含 start），不依赖历史迁移是否成功
    const BUILTIN_ACTION_V12 = {
      role_yunying: ["create"],
      role_zhuguan: ["dispatch", "change", "reassign"],
      role_sheji: ["start", "model", "submit"],
      role_shenhe: ["review_render", "review_design"],
      role_jianmo: ["start", "assignmodel", "submit"],
    };
    for (const r of DB.roles || []) {
      if (!r.perms) continue;
      if (r.isSuper) {
        const sa = {}; ACTION_DEFS.forEach((k) => (sa[k] = true)); r.perms.actions = sa; continue;
      }
      const def = BUILTIN_ACTION_V12[r.id];
      if (!def) continue; // 自定义职称保持不动
      const a = r.perms.actions || {};
      ACTION_DEFS.forEach((k) => { a[k] = def.includes(k); });
      r.perms.actions = a;
    }
    DB.schemaVersion = 12;
    changed = true;
    console.log("[migrate] v12：幂等校正内置职称动作权限（含 start）");
  }

  if (DB.schemaVersion < 13) {
    // 清理无对应账号的孤儿成员（已删账号遗留、且无在制数据）
    const before = (DB.members || []).length;
    DB.members = (DB.members || []).filter((m) =>
      USERS.some((u) => u.id === m.userId || u.name === m.name));
    if (DB.members.length !== before)
      console.log(`[migrate] v13：清理孤儿成员 ${before} -> ${DB.members.length}`);
    DB.schemaVersion = 13;
    changed = true;
  }
  // v14：取消双质检环节（待审单收敛已在上方状态循环内完成，此处仅记版本）
  if (DB.schemaVersion < 14) {
    DB.schemaVersion = 14;
    changed = true;
    console.log("[migrate] v14：取消双质检，存量待审单已按新流程收敛");
  }
  // v15：存量已过建模环节的单补建模完成标记（renderReview），供建模列显「已完成」与完成时间
  if (DB.schemaVersion < 15) {
    for (const o of DB.orders || []) {
      if (!o.renderReview && o.renderer && ["待设计","设计中","已完成"].includes(o.status)) {
        o.renderReview = { at: o.completedAt || o.updatedAt || new Date().toISOString() };
      }
    }
    DB.schemaVersion = 15;
    changed = true;
    console.log("[migrate] v15：补存量建模完成标记");
  }
  // v16：新增项目分工（projectLeads）与个人分工（memberAssign），来源《设计部接单及排单操作指南》
  if (DB.schemaVersion < 16) {
    if (!DB.settings) DB.settings = defaultSettings();
    if (!Array.isArray(DB.settings.projectLeads) || !DB.settings.projectLeads.length) {
      DB.settings.projectLeads = defaultProjectLeads();
    }
    if (!Array.isArray(DB.settings.memberAssign) || !DB.settings.memberAssign.length) {
      DB.settings.memberAssign = defaultMemberAssign();
    }
    // 给现有设计类型补区间字段（指南口径），已配置的以自身值为基准
    const rangeDefaults = {
      "主图": { daysMin: 1, daysMax: 1, modelMin: 2, modelMax: 2 },
      "辅图": { daysMin: 1, daysMax: 1, modelMin: 2, modelMax: 2 },
      "SKU": { daysMin: 1, daysMax: 1, modelMin: 2, modelMax: 2 },
      "详情页": { daysMin: 3, daysMax: 3, modelMin: 5, modelMax: 7 },
      "核心项目全案": { daysMin: 3, daysMax: 5, modelMin: 5, modelMax: 7 },
    };
    for (const d of (DB.settings.designTypes || [])) {
      const r = rangeDefaults[d.name] || {};
      if (!(d.daysMin > 0)) d.daysMin = r.daysMin || Number(d.days) || 1;
      if (!(d.daysMax > 0)) d.daysMax = r.daysMax || Number(d.days) || 1;
      if (!(d.modelMin >= 0)) d.modelMin = (r.modelMin !== undefined ? r.modelMin : (Number(d.modelDays) || 0));
      if (!(d.modelMax >= 0)) d.modelMax = (r.modelMax !== undefined ? r.modelMax : (Number(d.modelDays) || 0));
    }
    DB.schemaVersion = 16;
    changed = true;
    console.log("[migrate] v16：新增项目分工/个人分工与工期区间字段");
  }
  // v17：移除「工单类型」字段（字段设置入口/详情/看板/筛选已不再使用），清理历史配置残留
  if (DB.schemaVersion < 17) {
    if (DB.settings && DB.settings.tags) delete DB.settings.tags.orderType;
    DB.schemaVersion = 17;
    changed = true;
    console.log("[migrate] v17：移除工单类型字段，清理历史标签配置");
  }
  // v18：运营下单后不再有任何操作，回收其「需求变更」权限（幂等：仅关闭 change，不动别的）
  if (DB.schemaVersion < 18) {
    const yr = (DB.roles || []).find((r) => r.id === "role_yunying");
    if (yr && yr.perms && yr.perms.actions && yr.perms.actions.change) {
      yr.perms.actions.change = false;
      changed = true;
    }
    DB.schemaVersion = 18;
    changed = true;
    console.log("[migrate] v18：回收运营「需求变更」权限，运营下单后无操作入口");
  }
  // v19：系统已取消审核/质检环节，移除内置「审核」职称（仅当没有任何账号使用它，避免账号成为无职称孤儿）
  if (DB.schemaVersion < 19) {
    // 新增「问题反馈」数据集合
    if (!Array.isArray(DB.feedbacks)) { DB.feedbacks = []; changed = true; }
    const used = (USERS || []).some((u) => u.roleId === "role_shenhe");
    if (!used) {
      const before = (DB.roles || []).length;
      DB.roles = (DB.roles || []).filter((r) => r.id !== "role_shenhe");
      if ((DB.roles || []).length !== before) changed = true;
    } else {
      // 仍有账号挂在该职称上时，将其改为设计师，防止出现无权限孤儿账号
      for (const u of USERS || []) {
        if (u.roleId === "role_shenhe") { u.roleId = "role_sheji"; }
      }
      DB.roles = (DB.roles || []).filter((r) => r.id !== "role_shenhe");
      changed = true;
    }
    DB.schemaVersion = 19;
    changed = true;
    console.log("[migrate] v19：取消审核/质检环节，移除内置「审核」职称（存量账号已改派设计师）");
  }
  // v20：历史导入数据校正——已有建模完成标记（renderReview/renderDoneAt）但状态仍停在渲染阶段的单，
  // 按现行流程直接置「设计中」并交回原平面责任人，避免平面列显示「等建模」、建模列显示「已完成」的自相矛盾
  if (DB.schemaVersion < 20) {
    let fixed = 0;
    for (const o of DB.orders || []) {
      if (!(o.renderReview || o.renderDoneAt)) continue;
      if (!["待渲染", "渲染中"].includes(o.status)) continue;
      const doneAt = (o.renderDoneAt && new Date(o.renderDoneAt).getTime())
        ? o.renderDoneAt
        : ((o.renderReview && o.renderReview.at) || o.updatedAt || new Date().toISOString());
      o.status = "设计中";
      o.assignee = o.designer || o.modelRequestedBy || o.assignee;
      o.startedAt = o.startedAt || doneAt;
      o.renderDoneAt = o.renderDoneAt || doneAt;
      if (!o.renderReview) o.renderReview = { at: doneAt };
      addLog(o, "系统迁移", "建模完成交回平面（历史数据校正）",
        "渲染完成标记已存在但状态仍停在渲染阶段；按现行流程校正为设计中并交回原平面责任人");
      fixed++;
    }
    DB.schemaVersion = 20;
    changed = true;
    console.log(`[migrate] v20：校正建模已完成但状态未回平面的历史工单 ${fixed} 单`);
  }
  return changed;
}

function migrateUsers() {
  let changed = false;
  for (const u of USERS) {
    ["permAdd", "permRemove", "permScope"].forEach((f) => {
      if (u[f] && needsActionMigrate(u[f].actions)) {
        u[f].actions = migrateActionPerms(u[f].actions);
        changed = true;
      }
    });
  }
  for (const u of USERS) {
    if (!u.roleId) {
      const role = DB.roles.find((r) => r.name === (u.roleName || u.role));
      u.roleId = role ? role.id : (DB.roles.find((r) => r.isSuper) || DB.roles[0]).id;
      u.roleName = role ? role.name : (u.role || "");
      changed = true;
    } else if (!u.roleName) {
      const role = DB.roles.find((r) => r.id === u.roleId);
      u.roleName = role ? role.name : "";
      changed = true;
    }
    if (u.isSuper === undefined) { u.isSuper = false; changed = true; }
    if (u.enabled === undefined) { u.enabled = true; changed = true; }
    if (!u.permAdd) { u.permAdd = blankUserPerms(); changed = true; }
    if (!u.permRemove) { u.permRemove = blankUserPerms(); changed = true; }
    if (!u.permScope) { u.permScope = effectivePerms(u); changed = true; }
    if (u.grantedBy === undefined) { u.grantedBy = null; changed = true; }
    if (u.lastLoginAt === undefined) { u.lastLoginAt = null; changed = true; }
    if (u.createdAt === undefined) { u.createdAt = new Date().toISOString(); changed = true; }
  }
  return changed;
}

// 读取 JSON；若文件损坏则保留现场并尝试从最新备份自动恢复
function readJSONOrRecover(file, prefix) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    console.error(`[init] ${path.basename(file)} 解析失败（${e.message}），尝试从备份恢复…`);
    try { fs.renameSync(file, file + ".corrupt-" + Date.now()); } catch {}
    if (fs.existsSync(BACKUP_DIR)) {
      const cands = fs.readdirSync(BACKUP_DIR)
        .filter((f) => f.startsWith(prefix) && f.endsWith(".json"))
        .sort().reverse();
      for (const f of cands) {
        try {
          const data = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, f), "utf8"));
          fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
          console.warn(`[init] 已从备份 ${f} 恢复 ${path.basename(file)}`);
          return data;
        } catch {}
      }
    }
    throw new Error("无可用备份，无法恢复 " + path.basename(file));
  }
}

// 载入或初始化数据
try {
  USERS = readJSONOrRecover(USERS_FILE, "users-");
  if (!USERS) {
    USERS = seedUsers();
    saveUsers();
    console.log("[init] 已创建默认用户账号（见下方说明）");
  }
  DB = readJSONOrRecover(DB_FILE, "db-");
  if (!DB) {
    DB = seedDB();
    saveDB();
    console.log("[init] 已创建示例数据（12 条工单）");
  }
  const changed = migrateDB() | migrateUsers();
  // 账号与派单成员表对齐（新建账号即可被派单）
  const before = JSON.stringify(DB.members || []);
  USERS.forEach(syncMemberFromUser);
  const membersChanged = JSON.stringify(DB.members || []) !== before;
  if (changed || membersChanged) {
    backupDB("pre-migrate");
    saveDB();
    saveUsers();
    console.log("[migrate] 数据已升级到 schema v2");
  }
} catch (e) {
  console.error("[init] 数据载入失败:", e.message);
  process.exit(1);
}

// 顺序很重要：必须先加载/自愈绩效数据，再生成当日备份。
// 否则 work.json 损坏时，backupDB 会把内存里的空占位写成 work-<今天>.json，
// 随后 loadWork 反而把这份空备份当成「最新好副本」，造成绩效数据静默丢失。
loadWork();
loadRemember();
backupDB();
purgeExpiredTrash(); // 启动时清理一次过期回收站

server.listen(PORT, "0.0.0.0", () => {
  console.log("================================================");
  console.log("  电商视觉接单流程系统 · 局域网服务端版");
  console.log("================================================");
  console.log("");
  console.log("  本机访问:   http://localhost:" + PORT);
  const ips = lanIPs();
  if (ips.length) {
    console.log("  局域网访问（发给同事）:");
    ips.forEach((ip) => console.log("    http://" + ip + ":" + PORT));
  } else {
    console.log("  (未检测到局域网 IP)");
  }
  console.log("");
  console.log("  默认账号（请及时修改密码）:");
  console.log("    admin   / admin123   管理员");
  console.log("    yunying / 123456     运营");
  console.log("    zhuguan / 123456     主管");
  console.log("    sheji   / 123456     设计师");
  console.log("    jianmo  / 123456     建模");
  console.log("");
  console.log("  数据文件: " + DB_FILE);
  console.log("  自动备份: " + BACKUP_DIR + "（每 6 小时检查，每天一份）");
  console.log("  停止服务: Ctrl+C");
  console.log("");
});


