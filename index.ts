import type { BotType } from '@ra2remake/engine/apps/bridge.js'
import { canonical, check, identifier, record } from '@ra2remake/engine/packages/contracts/data.js'
import { current, diffRow, emptyPack, unit, validateContent } from '@ra2remake/view/apps/editor.js'
import type {
  Project,
  MapItem,
  Pack,
  Reference,
  Fields,
  Section,
  ModTools,
  Json,
  UnitDifference,
  AnimationTrack,
} from '@ra2remake/view/apps/editor.js'

// Compare the effective rows rather than individual patch operations. This
// also covers nested edits, deleted fields and patches that cancel out.
export const differences: ModTools['differences'] = (ref, id, row) => {
  const result: UnitDifference[] = []
  if (!Object.hasOwn(ref.tables.units ?? {}, id)) return result
  function visit(before: Json | undefined, after: Json | undefined, path: string) {
    if (record(before) && record(after)) {
      for (const k of new Set([...Object.keys(before), ...Object.keys(after)]))
        visit(before[k] as Json | undefined, after[k] as Json | undefined, path ? path + '.' + k : k)
    } else if (
      before !== after &&
      (before === undefined || after === undefined || canonical(before) !== canonical(after))
    ) {
      result.push({
        path,
        ...(before === undefined ? {} : { before }),
        ...(after === undefined ? {} : { after }),
      })
    }
  }
  visit(unit(ref, id), row, '')
  return result
}

// Each direction is a stack of layers. Frame selection cycles each layer
// independently, as the game does for buildings with several animations.
export const tracks: ModTools['tracks'] = (bank, id) => {
  const prefix = 'actor:' + id
  const exists = (key: string) => !!bank.frames[key] || !!bank.sequences[key]?.length
  const out: AnimationTrack[] = []
  const add = (name: string, sets: string[][]) => {
    const directions = sets.map((keys) => keys.filter(exists)).filter((keys) => keys.length)
    if (directions.length)
      out.push({
        name,
        directions,
        frames: Math.max(1, ...directions.flat().map((k) => bank.sequences[k]?.length ?? 1)),
      })
  }
  const dirs = Array.from({ length: 32 }, (_, i) => ':dir' + i)
  if (bank.frames[prefix]?.[5] === 'custom') {
    add('normal', [[prefix]])
    return out
  }
  if (exists(prefix + ':dir0')) {
    for (const state of ['', ':unload', ':empty']) {
      const root = prefix + state
      add(
        state.slice(1) || 'rotate',
        dirs.map((d) => [root + d + ':shadow', root + d, root + ':turret' + d, root + ':barrel' + d]),
      )
    }
    const variants = new Set(Object.values(bank.actors?.[id]?.turret?.variants ?? {}))
    for (const n of variants) {
      const turret = prefix + ':turret' + n
      if (exists(turret + ':dir0'))
        add(
          'turret' + n,
          dirs.map((d) => [prefix + d + ':shadow', prefix + d, turret + d, prefix + ':barrel' + d]),
        )
    }
  } else if (exists(prefix + ':wall0')) {
    for (const kind of ['wall', 'ruin'])
      add(
        kind,
        Array.from({ length: 16 }, (_, i) => [prefix + ':wall-shadow' + i, prefix + ':' + kind + i]),
      )
  } else if (exists(prefix)) {
    const layers = bank.actors?.[id]?.layerOrder ?? []
    const parts = [prefix + ':base', prefix + ':shadow', prefix]
    add('normal', [
      [...parts, ...layers.map((k) => prefix + ':' + k), prefix + ':turret:0', prefix + ':barrel:0'],
    ])
    if (exists(prefix + ':damaged'))
      add('damaged', [
        [
          prefix + ':base',
          prefix + ':damaged:shadow',
          prefix + ':damaged',
          ...layers.map((k) => prefix + ':' + k + ':damaged'),
        ],
      ])
    if (exists(prefix + ':turret:dir0'))
      add(
        'turret',
        dirs.map((d) => [...parts, prefix + ':turret' + d, prefix + ':barrel' + d]),
      )
  }
  const poses = new Set<string>()
  for (const key of Object.keys(bank.sequences)) {
    if (!key.startsWith(prefix + ':') || key.endsWith(':shadow')) continue
    const name = key.slice(prefix.length + 1)
    if (/(^|:)dir\d+$/.test(name)) continue
    if (/:\d+$/.test(name)) {
      const pose = name.replace(/:\d+$/, '')
      if (poses.has(pose)) continue
      poses.add(pose)
      add(
        pose,
        Array.from({ length: 8 }, (_, i) => [
          prefix + ':' + pose + ':' + i + ':shadow',
          prefix + ':' + pose + ':' + i,
        ]),
      )
    } else {
      const base =
        exists(prefix) && name !== 'make'
          ? [prefix + ':base', prefix + (name.endsWith(':damaged') ? ':damaged' : '')]
          : []
      add(name, [[...base, key + ':shadow', key]])
    }
  }
  add('cameo', [['icon:' + id]])
  return out
}

export function slug(value: string) {
  check(
    typeof value === 'string' &&
      /^[a-z][a-z0-9-]{0,61}$/.test(value) &&
      !/^(con|prn|aux|nul|com[0-9]|lpt[0-9]|node_modules|node-modules)$/i.test(value),
    '请填写小写英文开头的包名，仅使用小写英文、数字和短横线',
  )
  return value
}
export function create(name = 'my-mod'): Project {
  const pack = emptyPack('custom:' + slug(name))
  pack.requires = { 'ww:map': '1.0.0' }
  return { name, pack, maps: [] }
}
export function include(doc: Project, entry: MapItem) {
  check(!doc.maps.some((m) => m.hash === entry.hash), '该地图已在包中')
  doc.maps.push({ hash: entry.hash, name: entry.name, title: entry.title })
}
export function exclude(doc: Project, hash: string) {
  doc.maps = doc.maps.filter((m) => m.hash !== hash)
}
function section(table: string): Section {
  if (table === 'units' || table === 'products') return 'units'
  if (table === 'eventtypes' || table === 'events') return 'events'
  if (table === 'controllers' || table === 'behaviors') return 'bots'
  return 'rules'
}
function artSection(pack: Pack, key: string) {
  return pack.definitions?.units?.[key] ? 'units' : 'assets'
}
// An edition is already part of the reference data. Reapplying its patch
// sequence to the inherited definitions would apply increments twice.
export function sections(source: Project, edition = false) {
  const counts = new Map<Section, number>()
  function count(key: Section, n = 1) {
    if (n) counts.set(key, (counts.get(key) ?? 0) + n)
  }
  if (!edition) {
    for (const [key, rows] of Object.entries(source.pack.definitions ?? {}))
      count(section(key), Object.keys(rows).length)
    for (const p of source.pack.patches ?? []) count(section(p.path[0]!))
  }
  for (const key of Object.keys(source.pack.presentation ?? {}))
    if (!edition || artSection(source.pack, key) === 'assets') count(artSection(source.pack, key))
  count('maps', source.maps.length)
  return counts
}
// Copy declarations, never code or file paths. Resolve conflicts per row
// against the initial project so ordered patch chains remain intact.
export function merge(doc: Project, source: Project, parts: Section[], replace = false) {
  check(!doc.map && !source.map && doc.pack.id !== source.pack.id, '请选择其他 MOD')
  check(parts.length, '请选择需要合并的内容')
  const target = structuredClone(doc),
    pack = target.pack,
    other = source.pack
  let copied = 0,
    skipped = 0
  const wanted = new Set(parts)
  const affected = new Set<string>()
  function accept(table: string, id: string) {
    const key = table + '/' + id
    if (affected.has(key)) return true
    const patches = pack.patches ?? []
    const same = (p: (typeof patches)[number]) => p.path[0] === table && p.path[1] === id
    if (!replace && (Object.hasOwn(pack.definitions?.[table] ?? {}, id) || patches.some(same))) {
      skipped++
      return false
    }
    if (replace) pack.patches = patches.filter((p) => !same(p))
    delete pack.viewOnly
    affected.add(key)
    return true
  }
  for (const [table, rows] of Object.entries(other.definitions ?? {})) {
    if (!wanted.has(section(table))) continue
    for (const [key, row] of Object.entries(rows)) {
      if (!accept(table, key)) continue
      ;((pack.definitions ??= {})[table] ??= {})[key] = structuredClone(row)
      copied++
    }
  }
  for (const patch of other.patches ?? []) {
    const [table, id] = patch.path
    if (wanted.has(section(table!)) && accept(table!, id!)) {
      ;(pack.patches ??= []).push(structuredClone(patch))
      copied++
    }
  }
  if (affected.size) {
    check(!pack.requires?.[other.id], '请先移除该 MOD 的依赖，再合并它的定义')
    for (const [id, version] of Object.entries(other.requires ?? {})) {
      if (id === pack.id) continue
      const requires = (pack.requires ??= {})
      check(!requires[id] || requires[id] === version, '依赖版本冲突 ' + id)
      requires[id] = version
    }
  }
  for (const [id, value] of Object.entries(other.presentation ?? {})) {
    if (!wanted.has(artSection(other, id))) continue
    if (!replace && Object.hasOwn(pack.presentation ?? {}, id)) skipped++
    else {
      ;(pack.presentation ??= {})[id] = structuredClone(value)
      copied++
    }
  }
  if (wanted.has('maps')) {
    const index = new Map(target.maps.map((m) => [m.hash, m]))
    for (const m of source.maps) {
      if (!replace && index.has(m.hash)) skipped++
      else {
        index.set(m.hash, { hash: m.hash, name: m.name, title: m.title })
        copied++
      }
    }
    target.maps = [...index.values()]
  }
  validate(target)
  doc.pack = pack
  doc.maps = target.maps
  return { copied, skipped }
}
export function validate(doc: Project) {
  check(!doc.map && Array.isArray(doc.maps), 'INVALID_MOD_PROJECT')
  validateContent(doc.pack)
  check(new Set(doc.maps.map((m) => m.hash)).size === doc.maps.length, 'DUPLICATE_MAP')
  for (const m of doc.maps)
    check(
      /^[a-f0-9]{64}$/.test(m.hash) &&
        m.name.trim() &&
        m.title.trim() &&
        m.title.length <= 160 &&
        m.name.length <= 160,
      'INVALID_MAP_ENTRY',
    )
}
// Installed packages may be linked into node_modules by npm workspaces.
// The resolved source, not the presence of the link, determines ownership.
export function developerMode(packages: Iterable<{ name: string; dir: string; local: boolean }>) {
  let local = false
  for (const pkg of packages) {
    if (
      !pkg.name.startsWith('@ra2remake/') ||
      ['@ra2remake/map-editor', '@ra2remake/mod-maker', '@ra2remake/web'].includes(pkg.name)
    )
      continue
    if (!pkg.local || pkg.dir.replaceAll('\\', '/').toLowerCase().split('/').includes('node_modules'))
      return false
    local = true
  }
  return local
}
// A fork of a required edition cannot redefine all its existing IDs. Export
// only changed fields against the original edition, including deletions.
export function overlay(base: Reference, edited: Reference, source: Pack, name: string): Pack {
  const out = emptyPack('custom:' + slug(name))
  out.requires = { [source.id]: source.version }
  for (const table of new Set([...Object.keys(base.tables), ...Object.keys(edited.tables)])) {
    const a = base.tables[table] ?? {},
      b = edited.tables[table] ?? {}
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const from = a[key],
        to = b[key],
        path = [table, key]
      if (to === undefined) out.patches!.push({ op: 'remove', path, replaces: '*' })
      else if (from === undefined) (out.definitions![table] ??= {})[key] = to
      else if (canonical(from) !== canonical(to)) {
        if (record(from) && record(to))
          out.patches!.push(...diffRow(table, key, from as Fields, to as Fields))
        else out.patches!.push({ op: 'replace', path, value: to, replaces: '*' })
      }
    }
  }
  for (const [key, val] of Object.entries(edited.presentation))
    if (canonical(base.presentation[key] ?? null) !== canonical(val)) out.presentation![key] = val
  return out
}
/** Produce the logical content of a new package without changing the draft.
 * An installed base edition is supplied only when a delta is needed. */
export function forExport(doc: Project, edition?: { pack: Pack; ref: Reference }): Project {
  const name = slug(doc.name)
  const { source, revision: _, ...rest } = doc
  let pack = { ...doc.pack }
  if (edition) {
    check(edition.pack.id === source, 'WRONG_EDITION')
    const fork = overlay(
      current(edition.pack, edition.ref),
      current(pack, edition.ref),
      edition.pack,
      name,
    )
    if (pack.id !== source) fork.id = pack.id
    fork.version = pack.version
    for (const [dep, version] of Object.entries(pack.requires ?? {}))
      if (!edition.pack.requires?.[dep]) fork.requires![dep] = version
    if (pack.loadAfter) fork.loadAfter = pack.loadAfter
    if (pack.conflicts) fork.conflicts = pack.conflicts
    if (pack.priority !== undefined) fork.priority = pack.priority
    pack = fork
  } else if (pack.id === source || pack.id === 'custom:my-mod') {
    pack.id = identifier('custom:' + name)
  }
  return { ...rest, pack }
}
export function nativeBots(rows: BotType[], source: BotType[]) {
  check(
    Array.isArray(rows) &&
      rows.length <= source.length &&
      new Set(rows.map((b) => b.id)).size === rows.length,
    'INVALID_BOT_LIST',
  )
  return rows.map((row) => {
    const bot = source.find((v) => v.id === row.id)
    check(
      bot && typeof row.label === 'string' && row.label.trim() && row.label.length <= 80,
      'INVALID_BOT_ID',
    )
    check(row.hint === undefined || typeof row.hint === 'string', 'INVALID_BOT_HINT')
    return {
      ...bot,
      label: row.label,
      ...(row.hint !== undefined ? { hint: row.hint } : {}),
      preferred: row.preferred === true,
    }
  })
}
export function packageFiles(doc: Project, dependencies: Record<string, string> = {}) {
  validate(doc)
  const name = slug(doc.name),
    id = identifier(doc.pack.id)
  const { presentation, ...sim } = doc.pack
  const metadata = {
    name: '@ra2remake/' + name,
    version: sim.version,
    private: false,
    type: 'module',
    description: 'RTS Lab · ' + id,
    files: [
      'simulation.json',
      'presentation.json',
      'maps/index.json',
      'maps/*.json.gz',
      'scenes/*.json.gz',
    ],
    dependencies,
    ra2remake: {
      ...(doc.native?.length
        ? {
            botSource: doc.native[0]!.folder,
            bots: doc.native.map(({ id, label, hint, preferred }) => ({ id, label, hint, preferred })),
          }
        : {}),
      mod: sim.viewOnly ? doc.pack : sim,
      ...(doc.maps.length ? { maps: true } : {}),
    },
  }
  const data: Record<string, unknown> = { 'package.json': metadata }
  if (!sim.viewOnly) data['simulation.json'] = sim
  if (!sim.viewOnly && presentation && Object.keys(presentation).length)
    data['presentation.json'] = {
      id: id + ':view',
      version: sim.version,
      viewOnly: true,
      requires: { [id]: sim.version },
      presentation,
    }
  return data
}
