<div align="center">

<h1>SansanCodeAgent</h1>

<p>本地运行的 Agent 工作台。运行时、角色管理与任务监督内置在同一目录。</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2f6f4e" alt="License"></a>
  <img src="https://img.shields.io/badge/node-24.16%2B%20%7C%2026.1%2B-3c873a" alt="Node">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-4b5563" alt="Platform">
</p>

</div>

SansanCodeAgent 是一个可在本地直接运行的 Agent 工作台：Agent 运行时、项目与角色管理、常驻表单、写入占位与任务监督随仓库一同提供。克隆仓库并安装依赖后即可启动，无需另行部署 Agent 服务。

运行时来自 OpenClaw Gateway（2026.12.8 快照），以 MIT 许可证分发。界面为简体中文。

## 快速开始

环境要求：Node.js 24.16 及以上（24.x），或 26.1 及以上；npm 随 Node.js 安装包提供。

```bash
git clone https://github.com/MiniDisike/SansanAgent.git
cd SansanAgent
```

| 系统 | 安装依赖 | 启动 |
| --- | --- | --- |
| Windows | `setup.cmd` | `sansan.cmd` |
| Linux / macOS | `./setup.sh` | `./sansan.sh` |

启动后访问 <http://127.0.0.1:18789/sansan>。

也可以在仓库页面选择 **Code → Download ZIP**，解压后执行相同的两步。首次安装依赖约下载 273 MB。

## 功能

| 模块 | 说明 |
| --- | --- |
| 项目与角色<br>`product/roles` | 切换项目、为窗口指派角色，向会话注入常驻表单与回报要求 |
| 占位写入<br>`product/occupancy` | 以单元管理写入占用，未占用的写操作由工具层拦截 |
| 任务监督闸<br>`product/task-warden` | 任务按闸门检查推进，保留台账、补丁与交接记录 |
| 批注闸<br>`product/notes` | 批注读取与投影过滤，供占位写入调用 |

## 界面

| 地址 | 页面 |
| --- | --- |
| <http://127.0.0.1:18789/sansan> | 主界面：项目切换、窗口角色、右侧常驻表单 |
| <http://127.0.0.1:18789/occupancy> | 占位写入图 |
| <http://127.0.0.1:18789/warden> | 任务监督闸 |

## 目录结构

```
SansanAgent/
├── sansan.cmd / sansan.ps1 / sansan.sh   启动脚本
├── setup.cmd / setup.sh                  依赖安装
├── runtime/                              内嵌 Gateway 运行时快照 2026.12.8
├── product/
│   ├── roles/                            项目与角色
│   ├── occupancy/                        占位写入
│   ├── task-warden/                      任务监督闸
│   └── notes/                            批注闸（被占位写入调用）
├── workspace/                            默认项目文件
├── scripts/                              启动与配置
├── ui-draft/                             界面草稿
└── VERSION.txt                           版本与运行时来源
```

## 数据与状态

| 目录 | 说明 | 入库 |
| --- | --- | --- |
| `node_modules/` | 约 273 MB，由 `setup` 安装；`package-lock.json` 已锁定版本 | 否 |
| `state/` | 运行时生成的本机状态：网关 token、`credentials.sqlite`、SQLite 数据库与日志 | 否 |

> [!NOTE]
> `state/` 含本机凭据，请勿提交至版本库，也不要随目录分发。

## 反馈

问题与建议请提交至 [GitHub Issues](https://github.com/MiniDisike/SansanAgent/issues)。

## 许可证

本项目以 [MIT 许可证](LICENSE) 发布。`runtime/` 为 OpenClaw Foundation 的 MIT 许可快照，原文见 `runtime/LICENSE`，第三方组件声明见 `runtime/THIRD_PARTY_NOTICES.md`。

## 致谢

Gateway 运行时来自 [OpenClaw](https://github.com/openclaw)，版本与提交号见 `VERSION.txt`。
