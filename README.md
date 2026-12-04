# Pi 会话医生

在一个 Pi 终端里观察另一个本机会话：看它停在哪一步，翻看聊天历史，必要时再请求模型诊断。观察不会切换窗口，也不会在目标会话里发消息。

## 安装

要求本机 macOS 上的 **Pi 1.8.0 或更新的正式版**。观察端与目标需使用同一系统用户及同一 Pi 配置目录；使用 `--agent-dir` 时，两端应指向同一目录。

从 GitHub 仓库 [llc2214926/pi-session-doctor](https://github.com/llc2214926/pi-session-doctor) 安装：

```sh
pi install git:github.com/llc2214926/pi-session-doctor
```

如果已经克隆仓库，也可以在仓库根目录从本地安装：

```sh
pi install "$PWD"
```

在已打开的 Pi 会话中执行 `/reload`。

## 使用

医生界面采用 **v2 浮窗系统**。在终端中执行 `/s-doctor [subcommand]`：

| 命令 | 效果 |
| --- | --- |
| `/s-doctor watch [目标]` | 观察指定会话并打开浮动窗。未指定目标时将列出候选。 |
| `/s-doctor fix [目标]` | 观察并启用交互式诊断与修复工作流。 |
| `/s-doctor diag [N分钟\|off]` | 执行即时诊断或开启/关闭周期性诊断。 |
| `/s-doctor repair` | 预览并批准诊断发现的修复方案。 |
| `/s-doctor history` | 直接切至历史标签页。 |
| `/s-doctor focus [提示\|clear]` | 注入诊断行为引导（sticky），或清除引导。 |
| `/s-doctor status` | 查看诊断观察的机器友好状态。 |
| `/s-doctor stop` | 停止观察并关闭浮窗，不影响目标任务。 |
| `/s-doctor show` / `hide` | 显示或收起浮窗。 |

*快捷方式：`/s-doctor` 可简写为 `s`，`diag` 为 `d`，`repair` 为 `r` 等。*

## 浮动诊断窗

诊断窗采用**右上角非抢占浮动窗**，主输入框始终保持焦点。

- **标签页切换**：点击或使用键盘快捷键 `1` (概览)、`2` (历史)、`3` (诊断) 切换。
- **互动操作**：标签页内会展示可交互项，例如诊断结果中的修复建议链接。
- **键盘操作**：焦点进入浮窗后，使用 `Esc` 或 `Tab` 随时将焦点交还给主输入框。

默认查找 Pi 会话存储和当前会话目录。其他自定义会话目录可在启动监控端前通过 `PI_SESSION_DOCTOR_DIRS` 环境变量指定。
