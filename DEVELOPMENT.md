# 开发与本地调试

## 准备

```sh
cd ~/Codes/oc-plugin-precompact
npm install
npm test          # bun test，跑 src 下的纯函数单测
```

`npm test` 需要 Bun（`@opencode/plugin` 2.6.x 的插件运行时）。端到端 smoke 测试需要 `python3` 和 OpenCode v2 二进制：

```sh
python3 scripts/isolated-smoke.py
# 或指定二进制
OPENCODE_BIN=~/.opencode/bin/opencode python3 scripts/isolated-smoke.py
```

smoke 通过会输出 `PASS` 并清理临时目录；失败会保留临时目录并打印日志位置。设置 `KEEP=1` 可在成功时也保留现场。

## 隔离 smoke 测试做了什么

`scripts/isolated-smoke.py` 不碰你正在运行的 OpenCode：

- 在系统临时目录新建独立 `HOME`、`XDG_DATA_HOME`、`XDG_CONFIG_HOME`、`XDG_CACHE_HOME`、`XDG_STATE_HOME`，以及独立的 `OPENCODE_CONFIG_DIR` 和临时工作目录。
- 在另一个随机端口启动一个 mock OpenAI-compatible 模型服务。
- 用 `opencode serve --hostname 127.0.0.1 --port <随机端口>` 启动独立 server。`serve` 默认前台模式不写 service 注册文件，也连不到正在运行的 server；环境变量只指向临时目录。
- 通过 HTTP API 创建会话：先发 `FIRST_PROMPT`（mock 延迟 1.5 秒返回，回报 `prompt_tokens=60000`），再发 `SECOND_PROMPT` 且 `delivery: "queue"`。模型窗口设为 100K、触发阈值 50K，所以第二轮真正开始时用量是 61000，超过 50% 阈值。
- 断言 `/api/experimental/session/<id>/export` 的消息顺序必须是：`user FIRST_PROMPT` → `assistant FINAL[FIRST_PROMPT]` → `compaction completed:manual` → `user SECOND_PROMPT` → `assistant FINAL[SECOND_PROMPT]`，并检查 server 日志里的 `[precompact]` 决策行包含 `"action":"compact"`。
- `finally` 里关闭 mock、终止隔离 server；不会 reload 或写入你的 `~/.config/opencode` 与 `~/.local`。

## 手动起一个隔离 server 调试

需要接真实模型调试时，复制隔离环境思路即可。下面每个变量都必须指向临时目录：

```sh
EXP=$(mktemp -d /tmp/oc-precompact-exp.XXXXXX)
mkdir -p "$EXP/home/.local/share" "$EXP/home/.local/state" "$EXP/home/.cache" "$EXP/config/plugins" "$EXP/work"
ln -s ~/Codes/oc-plugin-precompact "$EXP/config/plugins/precompact"
cat > "$EXP/config/opencode.json" <<'JSON'
{
  "model": "mock/mock-model",
  "providers": {
    "mock": {
      "name": "Mock",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:9/v1", "apiKey": "test" },
      "models": {
        "mock-model": {
          "capabilities": { "tools": true, "temperature": true, "input": ["text"], "output": ["text"] },
          "limit": { "context": 100000, "output": 8000 }
        }
      }
    }
  },
  "compaction": { "auto": true, "background": false, "keep": { "tokens": 4000 }, "buffer": "5%" },
  "plugins": [{ "package": "./plugins/precompact", "options": { "precompact": { "trigger": "50%" } } }]
}
JSON

env -i PATH="$PATH" HOME="$EXP/home" \
  XDG_DATA_HOME="$EXP/home/.local/share" \
  XDG_CONFIG_HOME="$EXP/home/.config" \
  XDG_CACHE_HOME="$EXP/home/.cache" \
  XDG_STATE_HOME="$EXP/home/.local/state" \
  TMPDIR="$EXP" \
  OPENCODE_CONFIG_DIR="$EXP/config" \
  OPENCODE_PASSWORD=debug \
  OPENCODE_DISABLE_MODELS_FETCH=1 \
  OPENCODE_CONFIG_PROJECT_DISABLE=1 \
  OPENCODE_DISABLE_CLAUDE_CODE=1 \
  ~/.opencode/bin/opencode serve --hostname 127.0.0.1 --port 40999
```

另开终端用 HTTP API 操作隔离 server（Basic auth `opencode:debug`）：

```sh
curl -s -u opencode:debug -X POST 'http://127.0.0.1:40999/api/session?location%5Bdirectory%5D='"$EXP/work" \
  -H 'content-type: application/json' -d '{"title":"debug"}'
```

日志在 `$EXP/home/.local/share/opencode/log/opencode.log` 和启动终端输出中。确认隔离生效前可对比 `~/.local/state/opencode/service.json` 前后不变；调试结束 `kill` 掉 40999 端口进程并删除 `$EXP`。

## 关键机制与源码位置（OpenCode 2.6.7）

排查“为什么压缩没有排到 prompt 前面”或升级适配时看这些位置：

- `experimental.step` hook 在 `recordStep()` 中触发，位置在 `inbox.promote()` 之前；`first` 的条件是 `!hooked && (at === Fresh || (at === BetweenTurns && !steered))`（`packages/core/src/session/runner/llm.ts`）。所以空闲后的第一条消息和队列里的 `queue` 消息真正轮到执行时都是 `first: true`，执行中 `steer` 插入的 step 是 `false`。
- 在 `first: true` 的 hook 里调用 `ctx.session.compact({ delivery: "steer" })` 后，`inbox.plan()` 看到队列里有 steered compaction，会先返回 `Control`；`inbox.promote()` 返回 `undefined`，当前 drain 先执行压缩，完成后再回到边界。`hooked` 已经置为 `true`，所以 hook 会再以 `first: false` 触发一次，插件忽略即可。
- `prompt` hook 在 `Session.prompt()` 的准入阶段、入队之前触发，所以它是“提交时”而不是“执行时”；运行中 `queue`/`steer` 提交也会触发，不能在这里做压缩判断。
- 会话有 queued prompt 时，`BetweenTurns` 边界直接 `Promote` 该 prompt，不会触发 `experimental.idle`；只在真正要空闲时才触发 idle。因此 idle 也不适合触发前置压缩。
- 插件通过 `ctx.session.context` 读活跃消息，用 assistant 消息的 `tokens` 做锚点；模型窗口来自 `ctx.model.list()` / `ctx.model.default()` 的 `limit.context` 与 `limit.input` 较小者。

## 常见问题

- **插件没加载**：在 OpenCode 日志里搜 `loading plugin`，确认配置里 `plugins` 的 package 路径指向 symlink 目录且 `npm install` 已执行。
- **没有 `[precompact]` 日志**：确认 `log` 没被设为 `false`；若 hook 报错会输出 `[precompact] step check failed`。
- **用量总是估不出来**：确认会话使用的模型在 `ctx.model.list()` 返回的目录里，且 `limit.context` / `limit.input` 有值；没有窗口信息时插件会跳过判断，不会报错阻断对话。
- **想先观察再启用**：`dryRun: true` 只记录 `would-compact` / `keep`，不真正压缩。
