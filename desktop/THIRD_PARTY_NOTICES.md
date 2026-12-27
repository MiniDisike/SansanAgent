# 第三方组件与许可声明

SansanCodeAgent 桌面版（本项目）以 MIT 许可证发布。发布目录与仓库中随附的第三方组件如下，各自保留原许可：

| 组件 | 版本 / 来源 | 许可证 | 在应用中的位置 |
| --- | --- | --- | --- |
| Electron | 40.10.2（Electron 项目） | MIT | 应用运行时（`Sansan.exe` 及其同目录动态库）；许可原文见发布目录 `LICENSE`（Electron 自带） |
| Node.js | 26.15.0（Node.js 项目） | MIT | `resources/node/node.exe`；许可原文见 `resources/node/LICENSE` |
| OpenClaw Gateway 运行时 | 2026.12.8 快照（OpenClaw Foundation） | MIT | `resources/agent/runtime/`；许可原文见 `resources/agent/runtime/LICENSE`，第三方组件声明见 `resources/agent/runtime/THIRD_PARTY_NOTICES.md` |
| OpenClaw 工作区模板 | 取自 OpenClaw 官方仓库 `docs/reference/templates/` | MIT | `assets/workspace-templates/docs/reference/templates/`（随应用复制到运行目录），用于初始化 Agent 工作区的 `AGENTS.md`、`SOUL.md`、`IDENTITY.md`、`USER.md`、`BOOTSTRAP.md` 等文件 |
| SansanCodeAgent 产品代码 | 本仓库 `product/`、`scripts/`、`runtime/`、`workspace/` | MIT | 随发布目录复制到 `resources/agent/`，未修改 |

关于 Electron Fuses 与打包配置：打包脚本（`scripts/pack.mjs`、`scripts/apply-fuses.mjs`）沿用 Electron 官方建议的加固项，不引入额外闭源组件。

如对许可或归属有疑问，请通过仓库 Issues 联系维护者。
