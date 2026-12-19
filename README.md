# 接单流程系统（服务端版）

Node.js 单文件服务（`server.js`）+ 浏览器前端，用于团队接单流程管理。
本仓库同时承担「防后悔」职责：所有代码和数据的历史版本都会自动存档到 GitHub。

## 目录说明
- `server.js` — 服务端主程序
- `start.bat` — 双击启动服务
- `public/` — 网页前端
- `data/` — 业务数据（db.json、work.json、users.json 等）
- `uploads/` — 客户上传的图片/文件（用 Git LFS 管理）
- `data/backups/` — 系统自带的按日备份（JSON 部分纳入版本管理）
- `tools/auto-history.ps1` — 自动历史快照脚本（防后悔核心）

## 防后悔历史记录功能
- Windows 计划任务每 30 分钟自动执行 `tools/auto-history.ps1`：
  发现文件有改动就自动 `git commit` 一个快照并推送到 GitHub。
- 手动存档（想立刻留档时）：双击运行 `tools/手动存档.bat`。

## 怎么「吃后悔药」（回滚到以前的版本）
1. 查看历史版本列表：
   ```
   git log --oneline -- data/db.json
   ```
2. 恢复某个文件到指定版本：
   ```
   git checkout <版本号> -- data/db.json
   ```
3. 恢复整个项目到某个时间点：
   ```
   git checkout <版本号> -- .
   ```
   （不确定版本号时，先运行 `git log --oneline` 查看带时间的快照记录。）
4. 改错了想整体撤销、回到最近一次快照：
   ```
   git checkout -- .
   ```

## 启动
双击 `start.bat`（保持黑窗口开启）。
