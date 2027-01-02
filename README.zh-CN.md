# Fauxnix Agent

[English](README.md) · [接入与调用示例](docs/examples/README.md) · [命令参考](docs/command-specs.md)

让 AI Agent 在 Windows 上直接写 Bash 风格的命令。遇到 JSON、正则、复杂引号或多行脚本时，把参数和标准输入直接交给程序，不再拼接 PowerShell 命令。

例如，让 Agent 调用 `exec`：

```json
{
  "file": "node",
  "args": ["-"],
  "stdin": "const value = '$HOME /tmp/x';\nconsole.log(value);"
}
```

输出是字面量 `$HOME /tmp/x`。变量不会被展开，路径不会被改写。

## 安装与接入

需要 Windows、Git、Node.js 22.20.0 或更高版本，以及 Windows PowerShell 5.1 或 [PowerShell 7](docs/powershell-7.md)。在 PowerShell 中运行：

```powershell
git clone https://github.com/k423-fishcat/fauxnix-agent.git
cd fauxnix-agent
npm ci
node dist/index.js check
node dist/index.js install --codex
node dist/index.js doctor
```

使用 **Claude Code** 时，把上面的 `--codex` 换成 `--claude`。命令行和桌面端 Code 标签页的本地会话共用这份配置。若还要接入桌面端 Chat，再加上 `--claude-desktop`。运行 `doctor` 检查配置后，重启客户端，按[接入示例](docs/examples/README.md#claude-code-and-desktop-chat)验证。

安装器记录绝对路径，请保留这个目录。若已有同名 MCP 服务，可以[先用独立名称试用](docs/examples/README.md#keep-two-installations)。本分支从 GitHub 源码安装，npm 上的 `fauxnix-cli` 是上游版本。

## 给 Agent 的调用规则

| 场景 | 工具 | 要点 |
| --- | --- | --- |
| 查代码、管道、重定向、npm 等批处理入口 | `bash` | 直接写 Bash，不再套一层 Shell |
| 多个已知步骤 | `bash_batch` | 一次最多 32 步，默认遇错停止 |
| JSON、正则、带引号的参数、多行脚本 | `exec` | `args` 每项一个原始参数，`stdin` 传 UTF-8 文本 |
| 只查看翻译结果 | `fauxnix_translate` | 不执行命令 |
| 查看会话状态 | `fauxnix_session` | 使用 `{"action":"status"}` |

临时跨项目时，传 `"cwd":"D:/work"`。批处理中的 `cd` 影响后续步骤，调用结束后恢复原目录；环境变量和 `$?` 仍然保留。直接调用原生程序时使用 Windows 路径，例如 `D:/my project`。

批量做互不依赖的搜索时，用 `"stop_on_error":false`，避免 `rg` 无匹配时的退出码 1 跳过后续查询。构建、写入等有依赖的步骤保留默认值。管道前用 `2>/dev/null` 忽略当前命令的错误输出，或用 `2>&1` 合并到下一段，例如 `npm run build 2>&1 | tail -30`。

长日志的文本预览自动显示首尾，批量查询会为后面的步骤留出空间。要读取原始结果，用 `structuredContent` 中的 `stdout` 和 `stderr`，检查 `truncated` 判断原始结果是否超出字节上限。

统计大日志行数时直接用 `wc -l app.log`，不必先 `cat` 再接管道。单个文件按块统计换行符，不需要启动 PowerShell，也不需要先判断日志编码。

只看日志开头或末尾的 64 字节，用 `head -c 64 app.log` 或 `tail -c 64 app.log`。预览不超过 64 KiB 且能确定是 ASCII 时，只读对应片段；遇到可能截断中文字符的边界，仍按整份文件判断编码。

程序使用当前账户权限运行，请保留客户端的审批机制。详见[安全边界](SECURITY.md)和[兼容性说明](docs/compatibility.md)。

## 来源

基于 [20000419/fauxnix](https://github.com/20000419/fauxnix/tree/2ab1939) 的独立维护版本，保留上游 [MIT 许可与署名](LICENSE)。本分支重点改进 Windows 下 Agent 的传参、批处理、会话管理和代码预览。详见[更新记录](CHANGELOG.md)。
