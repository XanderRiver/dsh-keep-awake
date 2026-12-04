# Changelog

## Unreleased

- 修复：客户端工厂显式注入 `locale` 服务；此前调用 `ctx.locale.register()` 时因未注入而提前失败，两个 UI 插槽因此均未注册。
- 修复：在 `dsh.client.inject` 中声明 locale、settings 与 plugin-manager 依赖，确保 Web 半边获得对应的客户端模块。

## 0.3.0 — 2026-12-04

- 新增：浏览器半边 `client.js`（`dsh.client.platform = "web"`），注册两个官方插槽：
  「通用设置 → 保持唤醒」（`settings.general.item`）与「插件 → keep-awake → 配置」（`plugins.row.config`，key `dsh-keep-awake#keep-awake`）。
- 修复：0.2.0 的「手动保持唤醒锁」开关在界面上**根本不存在**——Host-only 插件不会被 DSH 自动渲染配置 UI，
  通用设置只渲染内置偏好行，插件页的配置入口也要求插件自己注册插槽。README 原先的描述是错的，已更正。
- 新增：`test/client.test.mjs`（4 个用例：插槽注册、开关渲染与写回、unavailable 时禁用、manifest 契约）。
- 变更：`npm run check` 同时检查 `index.js` 与 `client.js`。

## 0.2.0 — 2026-12-04

- 新增：通用设置页里的「手动保持唤醒锁」开关（`manualHold`，volatile），打开后无视任务状态持续持锁；切换即时生效、不重启插件。
- 修复：自动持锁此前从未生效——`ctx.agents` 在未 `inject` 的服务上会被 cordis 代理抛 `cannot get property "agents" without inject`，被 try/catch 吞掉后误判为「没有 agent 在跑」；改用 `ctx.get('agents')`。

## 0.1.0 — 2026-12-04

首个版本，专门面向作者的 **DeepSeek Harness for Android** 项目（KernelSU / Magisk + DSH Web profile）。

- 新增：按 DSH 真实活动持有 Android 内核唤醒锁（`/sys/power/wake_lock`），任务结束/等待用户输入时释放。
- 新增：跟踪所有 agent（含子 agent）的 `running` 状态，以及所有 owner 的后台 job 生命周期。
- 新增：审批/提问挂起时视为不忙（`ignoreParkedAgents`），避免"等你回答时整晚不睡"。
- 新增：写入后读回内核节点确认 wake source 真的生效，ROM 静默丢弃时只警告一次。
- 新增：加载时清理同名残留锁，卸载时释放。
- 注意：非 Android 主机保持 inert；其他项目/设备不保证生效。
