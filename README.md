# DSH 插件档案（dsh-plug）

DeepSeek Harness（DSH）桌面端当前在用第三方插件的**索引与源码档案**。

仓库地址：https://github.com/cliff12345667/dsh-plug

[![validate](https://github.com/cliff12345667/dsh-plug/actions/workflows/validate.yml/badge.svg)](https://github.com/cliff12345667/dsh-plug/actions/workflows/validate.yml)

CI 每次 push 会校验两件事：`plugins.json` ↔ `.gitmodules` ↔ git index ↔ README 索引是否一致（`scripts/validate.mjs`），以及 12 个上游仓库是否可达、固定提交是否仍能拉取（`scripts/check-upstreams.sh`）。

- 快照日期：2026-12-09
- 环境：DSH 桌面端 profile `desktop`（`~/.dsh/profiles/desktop`）
- 范围：**20 个第三方插件**。官方内置 bundle（`dsh-base`、`dsh-web-app`、`dsh-experimental-forge-bundle`、`dsh-experimental-plugin-market-bundle`、`dsh-experimental-voice-input-bundle`）随客户端分发、无公开仓库，**不在此仓库内**。
- 结构：**12 个公开上游插件用 git submodule 引用**（不复制代码，保留来源与提交历史）；**8 个本机自研/定制插件直接收入 `local/`**（共约 2.8 MB）。

## 目录结构

```
dsh-plugins/
├── README.md               # 本文件：索引、用法、许可说明
├── plugins.json            # 机器可读清单（名称/版本/许可/来源/安装形态）
├── local/                  # 本机自研或定制插件源码（直接入库）
│   ├── dsh-auto-pilot/
│   ├── dsh-pi-bridge/
│   ├── dsh-pi-tasks/
│   ├── dsh-power-guard/
│   ├── dsh-archive-steward/
│   ├── dsh-token-steward/
│   ├── dsh-lean-preset/
│   └── dsh-haloflux-custom/    # 基于 Michael-ZAG/dsh-haloflux 的本地定制
├── upstream/               # 上游仓库的 git submodule（克隆后需 --recursive 初始化）
├── LICENSES/               # 本仓库内可再分发副本的许可文本
└── THIRD_PARTY_NOTICES.md  # 第三方项目归属与许可说明
```

## 索引

| # | 插件 | 已装版本 | 分类 | 许可 | 形态 | 来源 |
|---|------|---------|------|------|------|------|
| 1 | `dshmarket` | 1.86.1 | 界面 | MIT | submodule | https://github.com/dsh-market/dsh-market |
| 2 | `dsh-haloflux` | 0.8.1 | 界面 | PolyForm-Noncommercial-1.0.0 | local（定制） | https://github.com/Michael-ZAG/dsh-haloflux |
| 3 | `dsh-our-free-model` | 2.9.3 | 模型接入 | MIT | submodule | https://github.com/Ebony-Vinyl/dsh-our-free-model |
| 4 | `dsh-voice-prompt-enhancer` | 3.5.1 | 输入增强 | Apache-2.0 | submodule | https://github.com/Fishsb/dsh-voice-prompt-enhancer |
| 5 | `dsh-pi-tasks` | 1.0.0 | 工作流 | 未声明 | local | 本机自研 |
| 6 | `dsh-power-guard` | 1.0.0 | 系统 | 未声明 | local | 本机自研 |
| 7 | `dsh-archive-steward` | 0.1.0 | 会话管理 | 未声明 | local | 本机自研 |
| 8 | `dsh-plugin-aitoearn` | 0.1.1 | 内容创作 | MIT | submodule（子目录） | https://github.com/yikart/AiToEarn |
| 9 | `dsh-token-steward` | 1.0.0 | 工作流 | 未声明 | local | 本机自研 |
| 10 | `dsh-pi-bridge` | 1.0.0 | 工作流 | 未声明 | local | 本机自研 |
| 11 | `dsh-lean-preset` | 1.0.0 | 工作流 | 未声明 | local | 本机自研 |
| 12 | `dsh-auto-pilot` | 1.0.0 | 工作流 | 未声明 | local | 本机自研 |
| 13 | `@tnnevol/dsh-codex-auth` | 8.3.34 | 模型接入 | Apache-2.0 | submodule（子目录） | https://github.com/FNOSP/fnos-dsh |
| 14 | `dsh-startup-screen` | 1.3.1 | 界面 | MIT | submodule | https://github.com/6shenhonghong9/dsh-startup-screen |
| 15 | `dsh-mole` | 0.1.10 | 系统 | GPL-3.0 | submodule（子目录） | https://github.com/tw93/Mole |
| 16 | `dsh-pet` | 0.4.12 | 界面 | MIT | submodule | https://github.com/PC2005-cloud/dsh-pet |
| 17 | `@vectorize-io/hindsight-coding-agents` | 0.9.1 | 记忆 | 见上游 | submodule | https://github.com/vectorize-io/hindsight |
| 18 | `eac-design-world` | 0.7.0 | 内容创作 | AGPL-3.0-or-later | submodule | https://github.com/Ebony-Vinyl/EAC-design-world |
| 19 | `dsh-bili-whale` | 1.1.0 | 内容创作 | MIT | submodule | https://github.com/Alterssss/dsh-bili-whale |
| 20 | `dsh-compaction-weave` | 0.8.3 | 上下文 | MIT | submodule | https://github.com/NightFrost42/dsh-compaction-weave |

> 「已装版本」是该插件在 2026-12-09 桌面端 profile 中的实际版本；submodule 固定于当日各上游 `main` 的 HEAD 提交（见 `.gitmodules` 与 `git submodule status`），两者可能并不完全对应，不要混用。
> 「子目录」表示插件位于上游仓库的子路径：`AiToEarn/skills/dsh-plugin-aitoearn`、`fnos-dsh/plugins/dsh-codex-auth-plugin`、`Mole/plugins/mole`。

## 使用

```bash
# 只拿索引与自研源码
git clone https://github.com/cliff12345667/dsh-plug.git dsh-plug

# 连上游源码一起
git clone --recursive https://github.com/cliff12345667/dsh-plug.git dsh-plug
# 已克隆后补初始化
git submodule update --init --recursive
```

本地插件还原到 DSH 的方式：把 `local/<name>/` 复制或 link 到 `~/.dsh/profiles/desktop/node_modules/<name>`，并在该 profile 的 `package.json` 的 `dsh.profile.bundles` 中加入 `<name>`，随后重启 DSH。

## 许可与免责

- 本仓库**不复制**任何上游插件的代码；上游代码通过 submodule 从其官方仓库获取，遵守各项目自己的许可证。
- `dsh-haloflux-custom` 是上游 `Michael-ZAG/dsh-haloflux` 的本地定制分支，按 **PolyForm Noncommercial 1.0.0** 使用，仅限非商业用途；许可全文见 `LICENSES/`。
- `eac-design-world`（AGPL-3.0）、`dsh-mole`（GPL-3.0）等 copyleft 项目通过 submodule 引用，本仓库不对其重新授权。
- `local/` 中未声明许可证的自研插件，版权归本机所有者；未附许可前不应默认视为可自由再分发。
- 本仓库不含任何账号凭据、token 或私人数据；还原后请自行配置账号。
