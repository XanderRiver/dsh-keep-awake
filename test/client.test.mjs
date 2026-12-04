import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const ROOT = new URL('..', import.meta.url)
const read = (name) => readFileSync(new URL(name, ROOT), 'utf8')

/** 最小 React 桩：只记录元素树，足够断言注册与开关语义，不需要 DOM。 */
const reactStub = {
  createElement(type, props) {
    const children = []
    for (let index = 2; index < arguments.length; index += 1) {
      const value = arguments[index]
      if (Array.isArray(value)) children.push(...value.flat(Infinity))
      else if (value != null && value !== false) children.push(value)
    }
    return { type, props: { ...(props ?? {}), children } }
  },
  useCallback: (fn) => fn,
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useSyncExternalStore: (_subscribe, read) => read(),
}

function tree(root) {
  const out = []
  const visit = (node) => {
    if (node == null || typeof node === 'string' || typeof node === 'number') return
    // createElement 只记录元素，不执行函数组件；这里按 React 的方式展开它们。
    if (typeof node.type === 'function') {
      visit(node.type(node.props))
      return
    }
    out.push(node)
    for (const child of node.props?.children ?? []) visit(child)
  }
  visit(root)
  return out
}

/** 用 vm 加载 client.js，收集它向 ModuleLoader 声明的 factory。 */
function loadClientHalf() {
  let definition
  const sandbox = {
    window: { __ModuleLoader__: { load: (value) => { definition = value } } },
    require: (name) => {
      if (name === 'react') return reactStub
      throw new Error(`unexpected client require: ${name}`)
    },
    console,
  }
  vm.runInNewContext(read('client.js'), sandbox)
  assert.ok(definition, 'client.js 必须调用 window.__ModuleLoader__.load')
  assert.equal(definition.id, 'dsh-keep-awake')
  return definition.factory(sandbox.require)
}

function makeContext(record, controller) {
  return {
    effect: (run) => {
      record.effects.push(run)
      return run()
    },
    locale: {
      register: (ns, dictionaries) => {
        record.locales.push({ ns, languages: Object.keys(dictionaries) })
        return () => {}
      },
      bind: () => (key) => key,
    },
    configForms: {
      get: (ns) => {
        record.namespaces.push(ns)
        return controller
      },
    },
    slots: {
      inject: (name, run) => {
        record.injected.push(name)
        return run()
      },
      register: (options, component) => {
        record.slots.push({ options, component })
        return () => {}
      },
    },
  }
}

function spyController(record, value = { manualHold: false }) {
  return {
    getSnapshot: () => ({ status: 'ready', value, base: {}, user: {}, revision: 7, writable: true }),
    subscribe: () => () => {},
    set: (field, next) => {
      record.writes.push([field, next])
      return Promise.resolve(true)
    },
  }
}

test('client half registers both entry points and the keep-awake namespace', () => {
  const half = loadClientHalf()
  const record = { injected: [], slots: [], locales: [], namespaces: [], writes: [], effects: [] }
  const controller = spyController(record)

  assert.deepEqual([...half.inject], ['slots', 'configForms', 'locale'])
  half.apply(makeContext(record, controller))

  assert.deepEqual(record.namespaces, ['keep-awake'])
  assert.deepEqual(record.injected, ['settings.general.item', 'plugins.row.config'])
  assert.deepEqual(record.locales, [{ ns: 'keepAwake', languages: ['zh', 'en'] }])

  const [general, row] = record.slots.map((slot) => slot.options)
  assert.equal(general.name, 'settings.general.item')
  assert.equal(general.id, 'keep-awake')
  assert.equal(general.order, 25)
  assert.equal(general.locale, 'keepAwake')
  assert.equal(row.name, 'plugins.row.config')
  assert.equal(row.key, 'dsh-keep-awake#keep-awake')
  assert.equal(row.locale, 'keepAwake')

  const inject = record.slots[0].options.inject()
  assert.equal(inject.hooks.controller, controller)
  inject.setManualHold(true)
  assert.deepEqual(record.writes, [['manualHold', true]])
})

test('the switch renders the live manualHold value and writes on click', async () => {
  const half = loadClientHalf()
  const record = { injected: [], slots: [], locales: [], namespaces: [], writes: [], effects: [] }
  const controller = spyController(record, { manualHold: true })
  half.apply(makeContext(record, controller))

  const t = (key) => key
  const rendered = record.slots[0].component({ t, controller })
  const nodes = tree(rendered)
  const button = nodes.find((node) => node.props?.role === 'switch')
  assert.ok(button, '必须渲染一个 role="switch" 的按钮')
  assert.equal(button.props['aria-checked'], 'true')
  assert.equal(button.props.disabled, false)

  button.props.onClick()
  assert.deepEqual(record.writes, [['manualHold', false]])
})

test('an unavailable namespace disables the switch instead of lying', () => {
  const half = loadClientHalf()
  const record = { injected: [], slots: [], locales: [], namespaces: [], writes: [], effects: [] }
  const controller = {
    getSnapshot: () => ({ status: 'unavailable', value: undefined, revision: undefined, writable: false }),
    subscribe: () => () => {},
    set: () => {
      record.writes.push(['unexpected'])
      return Promise.resolve(false)
    },
  }
  half.apply(makeContext(record, controller))

  const rendered = record.slots[0].component({ t: (key) => key, controller })
  const nodes = tree(rendered)
  const button = nodes.find((node) => node.props?.role === 'switch')
  assert.equal(button.props.disabled, true)
  assert.equal(button.props['aria-checked'], 'false')
  button.props.onClick()
  assert.deepEqual(record.writes, [])
})

test('package.json declares the browser half and ships it', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.version, '0.3.0')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.deepEqual(pkg.dsh.client, {
    inject: [
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-client-ui-plugin-manager',
    ],
    platform: 'web',
    immediately: true,
  })
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.ok(pkg.files.includes('client.js'), 'client.js 必须在 files 白名单里，否则安装后取不到')
  assert.match(pkg.scripts.check, /node --check client\.js/)
})
