// The module order of NestJS 11, ported from its scanner (`calculateModulesDistance`) and `TopologyTree`:
// - Modules register depth-first in import order, each once. The start creates providers module by module in that order,
//   sorted by `distance`, and runs hooks sorted by `distance` descending (the stable sort keeps the registration order for equal distances).
// - `distance` is the depth of a module in a tree made of the import graph: the root is 1. A module met again is relinked under the
//   deeper parent when the parent is deeper than its current depth; an import that would close a loop is skipped.
// - A global module has the greatest distance, so its hooks run first.
import type { ModuleNode } from './graph.ts'

interface TreeNode {
  readonly module: ModuleNode
  parent: TreeNode | null
  readonly children: Set<TreeNode>
}

function depthOf(node: TreeNode): number {
  let depth = 0
  for (let at: TreeNode | null = node; at !== null; at = at.parent) depth++
  return depth
}

/** True when `target` is `node` or one of its ancestors. */
function hasAncestor(node: TreeNode, target: ModuleNode): boolean {
  for (let at: TreeNode | null = node; at !== null; at = at.parent) if (at.module === target) return true
  return false
}

export interface ModuleOrder {
  /** For the creation of providers: by distance, the shallowest first. */
  readonly creation: readonly ModuleNode[]
  /** For the hooks: by distance, the deepest first, global modules before all. */
  readonly hooks: readonly ModuleNode[]
}

/** `known` holds the modules that already exist (the graph that a lazy module resolves against): they are not ordered again, and no import is followed into them. */
export function nestModuleOrder(root: ModuleNode, known: ReadonlySet<ModuleNode> = new Set()): ModuleOrder {
  const registered = new Set<ModuleNode>()
  function register(node: ModuleNode): void {
    if (registered.has(node) || known.has(node)) return
    registered.add(node)
    node.imports.forEach((imported) => register(imported))
  }
  register(root)

  const top: TreeNode = { module: root, parent: null, children: new Set() }
  const links = new Map<ModuleNode, TreeNode>([[root, top]])
  function link(node: TreeNode, depth: number): void {
    for (const imported of node.module.imports) {
      if (known.has(imported)) continue
      const linked = links.get(imported)
      if (linked !== undefined) {
        if (hasAncestor(node, imported)) continue
        if (depthOf(linked) < depth) {
          linked.parent?.children.delete(linked)
          linked.parent = node
          node.children.add(linked)
        }
        continue
      }
      const made: TreeNode = { module: imported, parent: node, children: new Set() }
      node.children.add(made)
      links.set(imported, made)
      link(made, depth + 1)
    }
  }
  link(top, 1)

  const distance = new Map<ModuleNode, number>()
  function walk(node: TreeNode, depth: number): void {
    distance.set(node.module, node.module.global ? Number.MAX_VALUE : depth)
    node.children.forEach((child) => walk(child, depth + 1))
  }
  walk(top, 1)

  const at = (node: ModuleNode): number => distance.get(node) ?? 0
  return {
    creation: [...registered].sort((a, b) => at(a) - at(b)),
    hooks: [...registered].sort((a, b) => at(b) - at(a)),
  }
}
