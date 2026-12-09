# 归档管家 · Archive steward

给 DeepSeek Harness 的左侧会话栏做两件事：

1. **自动分组**：每个有对话的目录自动登记成一个侧栏分组，让「派工作台」这类每次任务都新建对话的工具收进自己的分组，不再堆在「未分组」里。
2. **结束后询问归档**：对话结束（一轮回合完成且安静几秒）后，在输入框下方出现一条询问：**归档，不再显示** / **保留显示** / **稍后再问** / **本对话不再询问**。

归档用的是 DSH 自带的 `archiveSession`，所以：归档的对话**不会删除**，仍然保留所属分组位置，随时可以在侧栏「视图选项 → 全部对话（显示已归档）」里看到灰色的一行，或在搜索框里按标题搜到，点「取消归档」恢复。归档后右下角还会出现一条可撤销的通知。

```
┌ 这个对话结束了  还要留在侧栏吗？
│ 归档后不再显示在侧栏，但可在「视图选项 → 全部对话（显示已归档）」或搜索标题找回；分组位置会保留。
│ 分组：工作文件                         自动分组：开
│                    [本对话不再询问] [稍后再问] [保留显示] [归档，不再显示]
└
```

## 安装

本插件是一个本地 bundle（`link:` 依赖），已经在当前 Desktop profile 里登记：

```powershell
# 在 profile 里安装（等价于插件页的“添加插件”）
dsh plugin install link:C:/Users/lenovo/Documents/deepseek-harness/default-workspace/archive-steward-plugin
```

或用插件页面的「从本地目录安装」。装好后刷新页面，`Ctrl+R` 一次即可看到询问行。

## 侧栏分类（每类的作用）

自动分组会把对话目录归成下面几类，分组名本身就是「类别 · 作用」，打开对话时输入框下方还会用一句话说明当前分组是什么意思：

| 分组名 | 放什么 | 作用 |
| --- | --- | --- |
| `主工作区` | `Documents\deepseek-harness\default-workspace` 里的对话 | 日常开发、问答、插件维护的主目录 |
| `派工作台 · 工具对话` | `PiWorkbench\工作文件` 里的对话 | 派工作台每次任务自动新建的对话，集中在一组，批量归档不误伤 |
| `代码任务 · <任务名>` | `Codex\…` 各任务目录里的对话 | 代码类工具留下的任务对话，按任务目录区分 |
| `桌面工作区` | `Desktop\dsh-workspace` 里的对话 | 桌面上的临时试验目录 |
| `文档工作区 · <目录>` | `Documents` 下其它目录 | 按目录归类的文档类对话 |
| `其他工作区 · <目录>` | 以上都不匹配的目录 | 兜底分类，仍可手动重命名 |

分组名由插件生成，但它只改「自己起的名字」：你在侧栏右键把某个分组改成别的名字后，插件不会再覆盖它。

## 界面语言

插件加载时会把 GUI 语言切成中文（`locale.setLocale('zh')`），所以左右侧栏、设置页和插件自己的文案都是中文；已经手动选过别的语言时，这一动作只在下次页面加载时纠正一次，不影响你临时切换。想彻底不干预语言：把 [client.js](client.js) 顶部的 `FORCE_CHINESE_LOCALE` 改成 `false` 后重载插件。

## 工作方式

| 部分 | 位置 | 作用 |
| --- | --- | --- |
| Host | `index.js` | 监听 `session/event` 的 `turn/end`、`agent/status`；空闲宽限期后生成一次「询问」；调用 `workspaceRegistry.archiveSession / unarchiveSession`；启动、会话新建、手动触发时扫描会话目录，`create` 缺失的分组并 `attachSession` 把目录里已有的对话登记进去（立即生效，不需要重启） |
| Client | `client.js` | `conversation.composer.dock` 上的询问行与分组提示；`shell.overlay` 上的归档通知（含撤销）；轮询本地接口 |
| 本地接口 | `/api/archive-steward/state`、`/api/archive-steward/action` | 只接受本机回环请求、必须 JSON、归档动作绑定一次性 nonce |

归档**不交给模型**：没有任何 agent 工具可以归档或删除对话，只有你点按钮才会执行。

## 配置

状态和配置在 `~/.dsh/archive-steward/state.json`（`DSH_HOME` 存在时用它），改完重启 DSH 生效：

```jsonc
{
  "version": 1,
  "config": {
    "autoGroup": true,     // 自动分组总开关（也可在询问行里点“自动分组：开/关”）
    "minSessions": 1,      // 一个目录至少有几个对话才自动建组
    "askAfterEnd": true,   // 结束后是否询问归档
    "graceSeconds": 8      // 回合结束后安静多少秒再问
  },
  "muted": ["session-…"],  // 说过“本对话不再询问”的会话
  "archived": [{ "id": "session-…", "title": "…", "at": 0 }], // 最近归档，用于撤销列表
  "lastGroup": { "path": "…", "title": "…", "count": 2, "at": 0 }
}
```

不会自动分组的目录：`DSH_HOME` 内、系统临时目录内、任何 `node_modules` 路径、用户主目录本身、盘符根目录，以及 subagent / 落种子会话。

## 已知边界

- **归档行不能直接打开**（DSH 现行行为）：先「取消归档」再打开；询问行和通知里都写了入口。
- **分组按目录**：一个分组只覆盖一个确切路径的对话；同一父目录下的不同子目录是不同分组（侧栏「工作区树」会把它们嵌到已登记的父级下）。分组名可以随时在侧栏右键重命名。
- **自动分组会写你的工作区登记表**：新分组通过 `create` + `attachSession` 建立，目录里已有对话会立刻登记进去（所以第一次启用就能看到分组和对话，不需要重启）；删掉一个自动建的分组后，下次启动/新建对话可能再次登记；不想要就关掉 `autoGroup`。
- **只有打开着的对话会收到询问**：询问由页面轮询呈现，关闭页面或换到别的对话时不打扰。
- **分组名重复**是允许的（DSH 用 id 而不是标题区分），悬停行可以看完整路径。
- 归档前若该对话仍在运行，Host 会拒绝并提示「还在进行」。

## 验证

```powershell
# Host 接口
curl.exe "http://127.0.0.1:64108/api/archive-steward/state?sessionId=<session-id>"
# 归档动作（会真的归档，测试后请撤销）
curl.exe -X POST -H "content-type: application/json" ^
  --data "{\"action\":\"archive\",\"sessionId\":\"<session-id>\"}" ^
  http://127.0.0.1:64108/api/archive-steward/action
```

页面侧：打开任意对话发一句话，等助手答完 8 秒，输入框下方应出现询问行；点「归档，不再显示」后该对话从侧栏消失、右下角出现可撤销通知；在「视图选项 → 全部对话（显示已归档）」里能找到它并取消归档。
