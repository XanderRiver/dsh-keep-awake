# dsh-keep-awake

> **DSH for Android 插件** —— 只在 DSH 真的在干活时持有 Android 内核唤醒锁，等待你回答或空闲时立刻释放，让手机正常休眠。
> A DSH for Android plugin: hold the Android kernel wake source while agents or background jobs run, and release it while DSH waits for you.

![License](https://img.shields.io/badge/license-MIT-ffb545.svg)
![Version](https://img.shields.io/badge/version-0.3.0-0d172a.svg)

- 插件名：`dsh-keep-awake`（bundle 行 id：`keep-awake`）
- 版本：0.3.0
- 界面：**通用设置 → 保持唤醒** 一个开关；**插件 → keep-awake → 配置** 同一开关（两处同步，立即生效）
- **适用范围（重要）**：本插件为作者本人的 **DeepSeek Harness for Android** 项目（DSH 跑在 Android 设备上的容器里，KernelSU / Magisk 环境）而写，并在
  OPD2413 / Android 16 / KernelSU + DSH Web profile 上验证。**其他项目、其他设备或其他 DSH 部署方式不保证生效**：
  - 非 Android 主机没有 `/sys/power/wake_lock`，插件会保持 inert 并打印一次警告（不会报错，但也不会省电）；
  - 非 root / 无写权限的容器写内核节点会失败，插件只警告一次并继续运行；
  - 依赖的 `agent/status`、`jobs.events`、`typertGateway.getPendingRemoteEvents()` 都是 DSH Host 服务；若上游改名/移除，需同步修改本插件。

## 解决什么问题

DSH 在 Android 上跑长任务时，屏幕一黑、系统进入 Doze，agent 的回合可能被挂起：
流式输出停在半路、工具执行超时、后台构建/下载被冻结。

常见的土办法是 `termux-wake-lock` 或一直手动写 `/sys/power/wake_lock`：

- `termux-wake-lock` 依赖 Termux 服务，DSH for Android 2.1.0 起已不再依赖 Termux；
- 手动持锁（或写个常驻脚本持锁）会**一直**持锁，任务结束后手机也不休眠，白耗电；
- 之前的脚本方案还踩过一个坑：认证/日志路径一变就卡在重试里，**锁再也不会释放**。

本插件把"持锁"变成一个由 DSH 真实活动驱动的事件：有 agent 在跑、或还有后台 job 在跑 → 持锁；否则 → 释放。

## 判定规则

满足任一条件即持锁：

0. **通用设置 → 保持唤醒 → 手动保持唤醒锁**（或插件页 keep-awake 的「配置」）打开
   （`manualHold`，最高优先级）；
1. 任一 agent 的 `status === 'running'`，且该 agent 没有挂起的审批/提问（`ignoreParkedAgents` 默认开启）；
2. 任一后台 job 处于 `running` / `stopping`（`ctx.jobs.events` 的事件流覆盖所有 owner）。

全都结束 → 等待 `releaseDelayMs`（默认 1.5s，吸收相邻回合之间的空隙）→ 释放。
另有 `reconcileMs`（默认 15s）作为兜底重算，以及一次针对"审批刚回答、pending 记录稍后才清"的延迟重检。

## 工作原理

1. Host 半边的 `apply()` 不注册任何工具、命令或提示词，只做观察和写内核节点；
   浏览器半边（`client.js`）只注册配置 UI，不碰锁；
2. 通过 `ctx.on('agent/status' | 'agent/created' | 'agent/disposed', …, { global: true })` 跟踪所有 agent（含子 agent）的忙碌状态；
3. 通过 `ctx.jobs.events.subscribe({ owners: 'all' }, …)` 跟踪后台 job 的 `registered` / `stopping` / `settled` / `removed`；
4. 通过 `ctx.typertGateway.getPendingRemoteEvents()` 判断 agent 是否正在等你回答（审批 / 提问），避免"你思考一晚上，手机也醒一晚上"；
5. 忙 → 向 `/sys/power/wake_lock` 写入 `lockName`；闲 → 向 `/sys/power/wake_unlock` 写入同名，释放；
6. 写入后会读回节点确认内核真的注册了这个 wake source（有些 ROM 会限制数量，静默丢弃写入）；
7. 插件加载时先解锁一次，清掉上一次进程崩溃/被 kill 留下的同名残留；卸载时释放。

容器与 Android 共享同一个内核，所以容器里写 `/sys/power/wake_lock` 对整机生效；`/sys` 在容器内可写时无需任何额外权限（已在 KernelSU + DSH 容器上验证）。

## 安装

本插件在 DSH for Android 里以 **bundle** 形式安装（不要手改 profile 的 `package.json`：

```text
plugin_manager action=install_bundle target=/data/dsh-workspace/dsh-keep-awake
```

装好后：

- 「插件」页能看到 bundle `dsh-keep-awake`，行 `keep-awake` 带**配置**入口 ←→「配置」页里的开关；
- 「通用设置」里多出一行 **保持唤醒**，内含同一个开关（本插件自己的 Browser half 注册的
  `settings.general.item` 行；DSH 不会自动把插件配置列进通用设置）。

两处读写的是同一个 volatile 配置项，切换后主机立即生效，插件不重启。

## 配置

### 手动开关在哪

开关由本插件的**浏览器半边**（`client.js`）渲染，注册在两个官方插槽上：

| 位置 | 插槽 | 说明 |
| --- | --- | --- |
| 通用设置 → 保持唤醒 | `settings.general.item` | 主入口，一行标题 + 开关 |
| 插件 → `dsh-keep-awake` → 「配置」 | `plugins.row.config` | 行详情页的配置卡（key `dsh-keep-awake#keep-awake`） |

两处是同一个开关，读写同一个 `manualHold`：

- **打开**：无论有没有任务在跑，都一直持有唤醒锁（适合"我现在不想让手机睡"的场景，例如接电源做长任务预览）；
- **关闭**：回到按任务自动判断（默认）。

它走 DSH 的 volatile 配置通道（`ctx.configForms.get('keep-awake').set('manualHold', …)`）：
切换后**主机立即重新评估、插件不重启**，写入落在 profile 的 patch 文档里，重启后仍保留。

> 只装 Host 半边（没有 `client.js` / 没声明 `dsh.client`）时，DSH **不会**自动为插件生成任何
> 设置界面——通用设置只渲染内置偏好行，插件页的「配置」入口也要求浏览器半边注册
> `plugins.row.config`。这是 0.2.0 及更早版本看不到开关的原因。

### 配置文件键

全部键可选（默认值见 `cordis.patch.yml`）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `manualHold` | `false` | 手动持锁开关（通用设置 / 插件配置页里的那个开关，volatile） |
| `lockName` | `dsh-keep-awake` | 写入内核的 wake source 名，只用字母数字 `. _ - :` |
| `wakeLockPath` | `/sys/power/wake_lock` | 持锁节点 |
| `wakeUnlockPath` | `/sys/power/wake_unlock` | 释放节点 |
| `releaseDelayMs` | `1500` | 最后一次活动结束后延迟多久释放 |
| `reconcileMs` | `15000` | 兜底重算周期 |
| `ignoreParkedAgents` | `true` | 等审批/回答时是否算"不忙"（关掉就变成"只要回合没结束就持锁"） |
| `debug` | `false` | 打印每次持锁/释放 |

## 验证

设备上直接看内核节点：

```sh
cat /sys/power/wake_lock          # 任务进行中应包含 dsh-keep-awake
# 任务结束 ~1.5s 后应消失；等待你回答审批时也应消失
```

排查时把 `debug: true` 打开，日志前缀为 `[dsh-keep-awake]`。

如果插件被强杀、锁没释放（极端情况），手动清一次即可：

```sh
echo dsh-keep-awake > /sys/power/wake_unlock
```

## 卸载

在「插件」页停用/卸载 `keep-awake` 即可；停用时 `ctx.effect` 的清理函数会释放锁。若卸载时进程被直接杀死，按上一节手动清一次。

## 兼容性

- DSH for Android 2.1.0+（已移除 Termux 依赖的版本）；
- 使用到的服务均为当前 DSH Host 公开服务；不 import 任何 `@deepseek-ai/*` 包，因此不需要构建、不受 profile 依赖树影响；
- Node.js ≥ 20（Host 半边仅用 `node:fs`）；浏览器半边只依赖 DSH 自带的 `react` 与
  `slots` / `configForms` / `locale` 服务，不额外打包依赖；
- 浏览器半边在页面加载时随 profile 一起启动（`dsh.client.immediately: true`），并在 `dsh.client.inject`
  声明 locale、settings、plugin-manager 依赖，以取得对应的 UI 插槽服务；第一次装上或升级后需要刷新页面（Host 重启则会自动带上）。

## 开发与测试

```sh
npm test        # host 行为 + 浏览器半边注册/开关语义（15 个用例）
npm run check   # index.js / client.js 语法检查
```

浏览器半边的测试不依赖 DOM：用一个最小 React 桩展开元素树，断言两个插槽的
注册参数、`role="switch"` 的 `aria-checked` 与点击后的写回字段。

## 版本记录

见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

[MIT](LICENSE) © XanderRiver
