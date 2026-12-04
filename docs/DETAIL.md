# dsh-keep-awake — 实现细节

本文件写给维护者，说明插件依赖了 DSH 的哪些行为、状态机怎么走、哪些地方容易坏。

## 适用边界

本插件只面向作者的 **DeepSeek Harness for Android** 部署：DSH 跑在 Android 上的容器里，
容器与 Android 主机共享内核，`/sys/power/wake_lock`、`/sys/power/wake_unlock` 在容器内可写。

**其他项目、设备或部署方式不保证生效**：

- 桌面/服务器上的 DSH 没有这两个节点 → 插件 inert（只 warn 一次）；
- 容器没有写权限、或 ROM 限制 wake source 数量 → 写入被拒/被丢，插件 warn 一次后继续；
- DSH 上游若重命名 `agent/status`、`jobs.events`、`typertGateway.getPendingRemoteEvents()`，
  本插件需要同步修改（见"依赖的 DSH 表面"）。

## 状态机

```
                 agent/status=idle（且无 job）
   ┌──────────┐ ─────────────────────────────► ┌───────────────┐
   │  空闲     │                                │ 待释放（计时） │
   │ 锁未持有   │ ◄───────────────────────────── │ 锁仍持有        │
   └──────────┘   releaseDelayMs 到期            └───────────────┘
        ▲                                              │
        │ 释放完成                                       │ agent/status=running
        │                                              │ 或 job registered
        │                                              ▼
        │                                        ┌───────────┐
        └──────────────────────────────────────── │  忙碌：持锁 │
                                                 └───────────┘
```

"忙碌"= `workingAgents > 0 || liveJobs > 0`：

- `workingAgents`：`ctx.agents.list()` 里 `status === 'running'` 且不在 parked 集合中的 agent；
- `liveJobs`：由 `ctx.jobs.events`（`owners: 'all'`）维护的运行中 job id 集合，初值来自 `seedJobs()`；
- parked：`ctx.typertGateway.getPendingRemoteEvents()` 中 `event` 为 `approval/request` 或
  `user-questions/request` 的 agent——即"回合没结束，但正在等人"。

释放前有 `releaseDelayMs` 宽限：相邻两个回合之间的毫秒级空隙不值得一次 sleep/wake 往返。

## 为什么需要三套触发源

| 触发源 | 用途 | 不接会怎样 |
| --- | --- | --- |
| `agent/status` | 回合开始/结束的精确边沿 | 只能等 `reconcileMs`，最坏 15s 才持锁/释放 |
| `jobs.events` | 后台 job 与 agent 回合解耦（agent 空闲而 job 仍在跑） | 后台任务期间可能被判定为空闲而释放 |
| `session/event`（250ms 去抖） | 审批被回答、提问被回答后 pending 记录清除的时机 | 回答后 pending 尚未清，锁被释放且无状态变化事件来重新持锁 |

`reconcileMs` 是兜底：事件漏了（HMR 重载、initiator 变化）也能在 15s 内收敛。
此外 `evaluate()` 发现"有 running agent 但当前判定不忙"时会安排一次 2s 后的重检，
专门处理"审批已回答、pending 记录晚一步清掉"的竞态。

## 设置页与手动开关

插件导出了 `Config`（schemastery），DSH 的 settings 服务会据此生成 volatile 表单数据；但「通用设置」**不会自动列出**插件的 Config namespace，需要一个 Browser half 注册 `settings.general.item` 才有人渲染。本插件因此提供 `client.js`（`dsh.client.platform = "web"`），把同一个开关注册到两处：

- `settings.general.item`（id `keep-awake`，order 25）：通用设置里的「保持唤醒」行；
- `plugins.row.config`（key `dsh-keep-awake#keep-awake`）：插件页 keep-awake 行详情页的配置卡。

两边都通过 `ctx.configForms.get('keep-awake')` 拿到同一个 `ConfigFormController`，
`getSnapshot().value.manualHold` 显示状态，`set('manualHold', next)` 走 volatile 写入。
表单只收录 **volatile** 字段，所以界面里只有 `manualHold`，其余字段仍通过 patch 文档调整。

读取方式：`manualHold` 在 `apply` 里以 volatile 引用（`{ get() }`）的形式到达，插件保存该引用并在每次判定时 `get() === true`；配置被表单改写时 DSH 会派发 `loader/volatile-update`（限本插件 fiber），插件收到后立即重新评估——开锁即刻持锁、关锁走正常宽限释放。普通字段（如 `releaseDelayMs`）改动会重启插件，`apply` 重新建立状态。

## 内核接口

- 写 `wake_lock` 是"激活"指定 name 的 wake source；写 `wake_unlock` 是"取消"；
- 名字只允许 `[A-Za-z0-9._:-]+`（sysfs 以空白分隔）；
- 写入后 `confirm()` 会读回 `wake_lock`，确认名字真的出现在激活列表里——
  Android 的 wake source 有数量上限，超限写入会被静默丢弃；
- wake source 在进程死后**不会**自动消失，所以：
  - 插件 `apply()` 先 `reset()`：解锁同名 source，清掉上次崩溃留下的残留；
  - 插件卸载（`ctx.effect` 清理）时 `release()`；进程被 `kill -9` 则可能残留，README 给了手动清理命令。

## 依赖的 DSH 表面

| 服务 / 事件 | 用途 | 备注 |
| --- | --- | --- |
| `ctx.agents.list()` | 枚举 live agent | 返回 `Agent[]`，含 `id`、`status`（`idle`/`running`） |
| `ctx.on('agent/status' \| 'agent/created' \| 'agent/disposed', …, { global: true })` | 订阅所有 agent 的状态边沿 | 事件是 scope-filtered，必须 `global: true` |
| `ctx.get('jobs')`（可选） | 后台 job | `jobs.events.subscribe({ owners: 'all' }, fn)`；`jobs.list(owner?)` 不传 owner 时只看得到无主 job，故 `seedJobs()` 逐个 agent 再查一遍 |
| `ctx.get('typertGateway')`（可选） | pending 输入 | `getPendingRemoteEvents(): { event, agentId }[]`，与 Web UI 的 pending 徽标同源 |
| `ctx.effect(fn)` | 注册与清理 | 所有订阅/定时器/锁释放都挂在 effect 上 |

插件不 import 任何 `@deepseek-ai/*` 运行时包，因此 profile 的依赖树变化、DSH 小版本升级都不影响加载。

## 测试

`npm test`（`node --test test/*.test.mjs`）用假 ctx + 临时目录里的假 sysfs 节点覆盖：

- 配置校验（未知键、非法 lockName、非法路径、非法间隔）；
- 忙碌持锁 / 空闲延迟释放（含 `unref` 计时器不阻塞测试退出）；
- 审批挂起时不持锁（`ignoreParkedAgents`）；
- job 注册/结算事件驱动锁的获取与释放；
- 内核节点不存在时 inert 且只警告一次；
- `manualHold` 的 volatile 解包，以及手动开（空闲也持锁）/ 关（回到自动判断并释放）；
- 卸载时释放。

测试不依赖 DSH、root 或真实 sysfs。

## 已知取舍

- `ignoreParkedAgents` 依赖 Web/Remote 客户端的 pending 事件转发；如果某个部署没有 Remote 事件源，
  pending 集合恒为空，此时等价于"回合在跑就持锁"，可能在你思考时也不释放——把 `ignoreParkedAgents` 关掉即可得到"绝不误放"的行为。
- 15s 兜底周期意味着最坏情况下多持锁 15s；方向是安全侧（宁可多醒一会儿，不让任务被冻结）。
