// dsh-skip-func-length: 浏览器半边的固定形状：DSH 的 ModuleLoader 要求整份插件代码在一个 factory/IIFE 里；拆成顶层函数会污染全局词法作用域，与其他插件的同名常量冲突。
/**
 * dsh-keep-awake — 客户端半边（浏览器端）
 *
 * Host 半边负责真正持锁/释放；这里只做两件“可见”的事，让 `manualHold` 这个
 * volatile 配置项有地方可拨：
 *
 *   1. settings.general.item —— 「通用设置 → 保持唤醒」里的一个开关行；
 *   2. plugins.row.config    —— 「插件」页 keep-awake 详情页上的配置卡
 *                              （key 为 `<包名>#<行 id>`）。
 *
 * 为什么需要它：DSH 的「通用设置」只渲染内置偏好行，不会自动列出插件的 Config
 * namespace；`settings.describe()` 生成的 volatile 表单只是**数据**，需要插件
 * 自己的 Browser half 注册插槽后才有人渲染。Host-only 插件因此完全没有配置 UI。
 *
 * 约定（来自 dsh-client-ui-settings / dsh-client-ui-plugin-manager 的公开契约）：
 *   · ctx.configForms.get('keep-awake') 返回 ConfigFormController，
 *     getSnapshot() → {status, value, base, user, revision, writable}，
 *     set(field, value) 走后端 volatile 写入，切换立即生效、插件不重启；
 *   · 插槽注册选项是 { name, id 或 key, order, locale, inject }，
 *     inject 返回的 hooks 以 useXxx 形式成为组件 props；locale 提供 t。
 */
;(function () {
  'use strict'

  /** 与 cordis.patch.yml 的 insert 行 id 一致（settings describe 的 ns 就是它）。 */
  const NAMESPACE = 'keep-awake'
  /** 「插件」页的槽 key：<包名>#<行 id>。 */
  const ROW_KEY = 'dsh-keep-awake#keep-awake'
  /** 通用设置里的位置：语言(0)/外观(10)/字号(11)… 之后、性能占用(30) 之前。 */
  const GENERAL_ORDER = 25
  const LOCALE_NS = 'keepAwake'

  const DICT = {
    zh: {
      generalTitle: '保持唤醒',
      generalDescription: '只在 agent 或后台任务真的在跑时保持唤醒锁；打开下面的开关则一直保持。',
      toggleTitle: '手动保持唤醒锁',
      toggleDescription: '打开后无论有没有任务在跑都保持唤醒；关闭后回到按任务自动判断。',
      on: '已开启',
      off: '已关闭',
      saving: '正在保存…',
      failed: '保存失败，请重试。',
      unavailable: '当前部署没有提供 keep-awake 的配置项（插件未安装或未运行）。',
      pageDescription: '只在 DSH 真的在干活时持有 Android 唤醒锁；打开开关则一直保持。',
    },
    en: {
      generalTitle: 'Keep awake',
      generalDescription: 'Holds the wake lock only while agents or background jobs run; turn the switch below on to hold it always.',
      toggleTitle: 'Hold the wake lock manually',
      toggleDescription: 'On: keep the device awake even when nothing is running. Off: decide by activity.',
      on: 'On',
      off: 'Off',
      saving: 'Saving…',
      failed: 'Save failed. Try again.',
      unavailable: 'This deployment exposes no keep-awake configuration (plugin missing or not running).',
      pageDescription: 'Holds the Android wake lock while DSH is actually working; turn the switch on to hold it always.',
    },
  }

  const STYLES = {
    row: { display: 'flex', alignItems: 'center', gap: '16px', padding: '12px 0' },
    text: { flex: '1 1 auto', minWidth: 0 },
    title: {
      margin: 0,
      fontSize: '14px',
      lineHeight: '20px',
      fontWeight: 600,
      color: 'var(--dsw-alias-label-primary, inherit)',
    },
    desc: {
      margin: '2px 0 0',
      fontSize: '12px',
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-tertiary, inherit)',
    },
    hint: { margin: '6px 0 0', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary, inherit)' },
    hintError: { color: 'var(--dsw-alias-state-error-primary, #e5484d)' },
    button: {
      flex: '0 0 auto',
      position: 'relative',
      width: '40px',
      height: '24px',
      padding: 0,
      border: 'none',
      borderRadius: '999px',
      transition: 'background-color 160ms ease',
    },
    knob: {
      position: 'absolute',
      top: '2px',
      left: '2px',
      width: '20px',
      height: '20px',
      borderRadius: '50%',
      background: '#fff',
      boxShadow: '0 1px 3px rgba(0,0,0,.25)',
      transition: 'transform 160ms ease',
    },
  }

  /**
   * 把 ConfigFormController 接进 React。
   * 组件画什么完全由 snapshot 决定，写回只有 set('manualHold', next) 一条路。
   */
  function useToggle(React, controller) {
    const subscribe = React.useCallback((listener) => controller.subscribe(listener), [controller])
    const read = React.useCallback(() => controller.getSnapshot(), [controller])
    const snapshot = React.useSyncExternalStore(subscribe, read, read)
    const [busy, setBusy] = React.useState(false)
    const [failed, setFailed] = React.useState(false)
    const ready = snapshot.status === 'ready'
    const checked = ready && snapshot.value != null && snapshot.value.manualHold === true
    const disabled = busy || snapshot.status === 'unavailable' || snapshot.writable === false
    const commit = (next) => {
      if (disabled) return
      setBusy(true)
      setFailed(false)
      Promise.resolve(controller.set('manualHold', next))
        .then((ok) => {
          if (ok === false) setFailed(true)
        })
        .catch(() => setFailed(true))
        .finally(() => setBusy(false))
    }
    return { snapshot, ready, checked, disabled, busy, failed, toggle: () => commit(!checked) }
  }

  /** 副标题下方那行状态：不可用 / 保存中 / 保存失败。 */
  function hintFor(h, t, state) {
    if (state.snapshot.status === 'unavailable') {
      return h('p', { style: STYLES.hint, role: 'status' }, t('unavailable'))
    }
    if (state.failed) return h('p', { style: { ...STYLES.hint, ...STYLES.hintError }, role: 'alert' }, t('failed'))
    if (state.busy) return h('p', { style: STYLES.hint, role: 'status' }, t('saving'))
    return null
  }

  function switchButton(h, t, state, title) {
    return h(
      'button',
      {
        type: 'button',
        role: 'switch',
        'aria-checked': state.checked ? 'true' : 'false',
        'aria-label': title + ' — ' + (state.checked ? t('on') : t('off')),
        title: state.checked ? t('on') : t('off'),
        disabled: state.disabled,
        onClick: state.toggle,
        style: {
          ...STYLES.button,
          background: state.checked
            ? 'var(--dsw-alias-state-business-primary, #4d6bfe)'
            : 'var(--dsw-alias-border-l2, #7a8299)',
          opacity: state.disabled ? 0.5 : 1,
          cursor: state.disabled ? 'default' : 'pointer',
        },
      },
      h('span', { style: { ...STYLES.knob, transform: state.checked ? 'translateX(16px)' : 'none' } }),
    )
  }

  function createComponents(React) {
    const h = React.createElement

    function KeepAwakeToggle(props) {
      const t = props.t
      const state = useToggle(React, props.controller)
      const title = props.title === undefined ? t('toggleTitle') : props.title
      const description = props.description === undefined ? t('toggleDescription') : props.description
      return h(
        'div',
        { style: STYLES.row, 'data-keep-awake-toggle': true },
        h(
          'div',
          { style: STYLES.text },
          h('p', { style: STYLES.title }, title),
          h('p', { style: STYLES.desc }, description),
          hintFor(h, t, state),
        ),
        switchButton(h, t, state, title),
      )
    }

    function GeneralRow(props) {
      return h(
        'section',
        { style: { padding: '0 0 4px' }, 'data-keep-awake-general': true },
        h('h3', { style: { ...STYLES.title, fontSize: '13px', margin: '0 0 2px' } }, props.t('generalTitle')),
        h('p', { style: { ...STYLES.desc, margin: '0 0 6px' } }, props.t('generalDescription')),
        h(KeepAwakeToggle, props),
      )
    }

    /** 插件页的配置卡：只画开关本体，标题与面包屑由插件页提供。 */
    function PluginRow(props) {
      return h(
        'div',
        { 'data-keep-awake-config': true },
        h(KeepAwakeToggle, {
          ...props,
          title: props.title === undefined ? props.t('toggleTitle') : props.title,
          description: props.description === undefined ? props.t('pageDescription') : props.description,
        }),
      )
    }

    return { KeepAwakeToggle, GeneralRow, PluginRow }
  }

  function register(ctx, components) {
    const controller = ctx.configForms.get(NAMESPACE)
    const inject = () => ({ hooks: { controller }, setManualHold: (next) => controller.set('manualHold', next) })

    ctx.effect(() => ctx.locale.register(LOCALE_NS, DICT), 'keep-awake: dictionaries')

    ctx.slots.inject('settings.general.item', () =>
      ctx.slots.register(
        { name: 'settings.general.item', id: 'keep-awake', order: GENERAL_ORDER, locale: LOCALE_NS, inject },
        components.GeneralRow,
      ),
    )

    ctx.slots.inject('plugins.row.config', () =>
      ctx.slots.register(
        { name: 'plugins.row.config', key: ROW_KEY, locale: LOCALE_NS, inject },
        components.PluginRow,
      ),
    )
  }

  window.__ModuleLoader__.load({
    id: 'dsh-keep-awake',
    factory: function (require) {
      const React = require('react')
      const components = createComponents(React)
      return {
        inject: ['slots', 'configForms', 'locale'],
        apply(ctx) {
          register(ctx, components)
        },
      }
    },
  })
})()
