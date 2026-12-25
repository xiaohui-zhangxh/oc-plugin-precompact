# oc-plugin-precompact

An OpenCode v2 plugin that compacts old history **at the start of a new turn** instead of letting automatic compaction interrupt a multi-step turn.

一个 OpenCode v2 插件：在新一轮对话真正开始前主动压缩旧历史，避免多步执行中途才触发压缩、导致当前提示词和已跑步骤被摘要掉。

## 为什么需要它

OpenCode 的自动压缩在每个 step 的模型请求前检查上下文，一旦超过阈值就在**执行中途**压缩。压缩会保留摘要和少量尾部文本，当前轮已经产生的工具结果、推理和中间步骤细节可能丢失，后续结果就不准了。

这个插件不修改 OpenCode 内核，只调整压缩发生的**时机**：

- 在 `experimental.step` hook 报告 `first: true` 时判断。这个信号表示“新输入让会话在空闲后开始工作”，空闲时的普通消息和运行中排队的 `queue` 消息真正轮到执行时都会触发；执行中途的 `steer` 消息和后续 step 都是 `first: false`，不会触发。
- 用量按当前模型窗口的百分比判断，默认 **50%**。窗口从当前会话模型读取，所以 256K、1M、2M 模型自动适配，不需要写死 token 数。
- 达到阈值就调用 `ctx.session.compact({ delivery: "steer" })`。在轮次边界上，`steer` 压缩排在待执行 prompt 之前：压缩先完成，prompt 才被提升执行；压缩完成后 hook 会以 `first: false` 再触发一次，插件忽略。
- 内置自动压缩保留为安全网，但建议把阈值调到 **95%**（把 OpenCode 配置里的 `compaction.buffer` 设为 `"5%"`）。只有极长的单轮才会触发它，用来避免超出模型窗口，而不是日常路径。

插件**不在 idle 时压缩**：一轮结束后可能根本不会再有下一条消息，提前压是浪费；也不在 `prompt` hook 里按入队瞬间判断，因为排队时用量可能还会被当前这一轮拉高，且当前轮自己触发 95% 自动压缩后，入队时排的压缩就多余了。放在轮次起点判断，两个问题都不存在。

## 安装

需要 OpenCode v2（已在 `opencode` 2.6.7 实测）。

```sh
git clone https://github.com/xiaohui-zhangxh/oc-plugin-precompact.git ~/Codes/oc-plugin-precompact
cd ~/Codes/oc-plugin-precompact && npm install
ln -sfn ~/Codes/oc-plugin-precompact ~/.config/opencode/plugins/precompact
```

编辑 `~/.config/opencode/opencode.json`：

```json
{
  "compaction": {
    "auto": true,
    "buffer": "5%"
  },
  "plugins": [
    {
      "package": "./plugins/precompact",
      "options": {
        "precompact": {
          "trigger": "50%"
        }
      }
    }
  ]
}
```

`buffer: "5%"` 让内置自动压缩在窗口用到 95% 时才触发；如果项目里已有其他 `compaction` 配置，只改 `buffer` 即可。插件加载后新会话生效，已有会话在下一次新输入开始新轮时生效。

## 配置项

`options.precompact`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `trigger` | `"50%"` | 活跃上下文 + 待执行 prompt 达到模型窗口的百分比时，在轮次起点先压缩。也接受数字百分比（如 `50`）。非法值回退 50% 并记录警告。 |
| `log` | `true` | 每个轮次起点向 stderr 打一行 `[precompact] {...}`，记录 `used`、`measured`、`estimated`、`pendingPromptTokens`、`threshold`、`window`、`action`。 |
| `dryRun` | `false` | 只判断和记录，不真正压缩；用于先在真实会话里观察阈值是否合适。 |
| `skipChildSessions` | `false` | 为 `true` 时跳过带 `parentID` 的子会话，只处理顶层会话。 |

## 用量估算

插件通过公开插件 API 读取 `ctx.session.context` 与模型目录，和 OpenCode 自己的思路一致：

1. 找到当前模型最近一条带 provider 实测 `tokens` 的 assistant 消息作为锚点；锚点实测值 = `input + cache.read + cache.write + output + reasoning`。
2. 锚点之后的活跃消息按文本/工具调用/工具结果的长度估算（4 字符约 1 token），加上锚点值得到当前活跃上下文的 token 数。
3. 待执行 prompt 还没进入上下文；插件在 `prompt` hook 缓存它的估算大小，订阅 `session.inbox.delivered` / `session.inbox.cancelled` 在投递或取消后移除。轮次起点取最早一条待执行 prompt 的估算值。
4. 比较 `活跃上下文 + 待执行 prompt >= 模型窗口 × trigger`。

## 已知限制

- 依赖 OpenCode 的实验性 `experimental.step` hook 和 `ctx.session.compact` API。实测版本 2.6.7；OpenCode 升级后若 hook 语义或字段变化，插件需要跟着适配。
- 新会话第一轮还没有 assistant 实测锚点时，插件无法估算 system prompt 和工具定义的大小，可能低估早期用量；第一轮之后就有锚点。若模型窗口未知，跳过判断，不会误压。
- 压缩内部仍走 OpenCode 自己的摘要实现，插件只改时机。95% 自动压缩仍是保底路径：极长单轮中途触发时仍会压缩当前轮。
- 轮次起点读取的是本插件可得的活跃上下文；如果之前有插件改写了上下文，估算可能有偏差。

## 开发

见 [DEVELOPMENT.md](DEVELOPMENT.md)，其中有单元测试、隔离 smoke 测试和不影响当前正在运行的 OpenCode server 的本地调试方法。

## License

MIT
