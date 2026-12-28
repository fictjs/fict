/**
 * DOM Reconciliation Tests
 *
 * Tests for reconcileArrays and reconcileNodes functions.
 * Covers all 5 reconciliation strategies:
 * 1. Common prefix optimization
 * 2. Common suffix optimization
 * 3. Append (old array exhausted)
 * 4. Remove (new array exhausted)
 * 5. Preserve an ordered subsequence during complex rearrangements
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

import reconcileArrays, { reconcileNodes } from '../src/reconcile'
import { registerSelectValueSetter } from '../src/select-value'

describe('reconcileArrays', () => {
  let parent: HTMLDivElement

  beforeEach(() => {
    parent = document.createElement('div')
  })

  // Helper to create text nodes
  const createNodes = (texts: string[]): Text[] => texts.map(t => document.createTextNode(t))

  it.each([false, true])('leaves an adopted sibling at its new parent (reorder=%s)', reorder => {
    const destination = document.createElement('div')
    const previous = createNodes(['first', 'adopted', 'left', 'right'])
    const adopted = previous[1]!
    parent.append(...previous)
    const detach = parent.removeChild.bind(parent)
    parent.removeChild = node => {
      const result = detach(node)
      if (node.isSameNode(previous[0]!)) destination.append(adopted)
      return result
    }
    const next = reorder ? previous.slice(2).reverse() : []
    reconcileArrays(parent, previous, next)
    expect(destination.firstChild).toBe(adopted)
    expect(parent.textContent).toBe(reorder ? 'rightleft' : '')
  })

  it('reapplies a controlled select after replacing, removing or inserting an option', () => {
    const select = document.createElement('select')
    const [a, b, c, d] = [new Option('a'), new Option('b'), new Option('c'), new Option('d')]
    select.append(a, b, c)
    const sync = vi.fn(() => {
      select.value = 'd'
    })
    registerSelectValueSetter(select, sync)

    reconcileArrays(select, [a, b, c], [a, d, c])
    expect(select.value).toBe('d')
    expect(b.parentNode).toBeNull()
    reconcileArrays(select, [a, d, c], [a, c])
    expect(select.selectedIndex).toBe(-1)
    reconcileArrays(select, [a, c], [a, d, c])
    expect(select.selectedIndex).toBe(1)
    expect(sync).toHaveBeenCalledTimes(3)
  })

  it('moves only the rotated rows and keeps the other custom elements connected', () => {
    const disconnected: Element[] = []
    Object.defineProperty(parent, 'moveBefore', { value: undefined })
    customElements.define(
      'fict-reconcile-row',
      class extends HTMLElement {
        disconnectedCallback() {
          disconnected.push(this)
        }
      },
    )
    const rows = Array.from({ length: 1000 }, () => document.createElement('fict-reconcile-row'))
    parent.append(...rows)
    document.body.append(parent)
    try {
      for (const count of [1, 3, 17]) {
        const moving = rows.slice(-count)
        const next = [...moving, ...rows.slice(0, -count)]
        reconcileArrays(parent, rows, next)
        expect([...parent.children]).toEqual(next)
        expect(disconnected.splice(0).reverse()).toEqual(moving)
        reconcileArrays(parent, next, rows)
        expect([...parent.children]).toEqual(rows)
        expect(disconnected.splice(0).reverse()).toEqual(moving)
      }
    } finally {
      parent.remove()
    }
  })

  it('keeps a longest ordered subsequence when inserting and removing during a reorder', () => {
    const rows = createNodes(['a', 'b', 'c', 'd', 'e', 'f'])
    const end = document.createComment('end')
    const previous = [...rows, end]
    const added = document.createTextNode('new')
    const next = [...[2, 0, 4, 1, 5].map(index => rows[index]!), added, end]
    parent.append(...previous)
    Object.defineProperty(parent, 'moveBefore', { value: undefined })
    const insert = vi.spyOn(parent, 'insertBefore')

    reconcileArrays(parent, previous, next)

    expect(Array.from(parent.childNodes)).toEqual(next)
    expect(rows[3]!.parentNode).toBeNull()
    // Three of the five retained rows can stay in place. Move two and insert one.
    expect(insert).toHaveBeenCalledTimes(3)
  })

  it('follows subsequence links across a small reorder after a long stable prefix', () => {
    const prefix = Array.from({ length: 2048 }, () => document.createTextNode('.'))
    const rows = createNodes(['a', 'b', 'c', 'd', 'e'])
    const end = document.createComment('end')
    const previous = [...prefix, ...rows, end]
    const next = [...prefix, rows[4]!, ...rows.slice(0, 4), end]
    parent.append(...previous)
    Object.defineProperty(parent, 'moveBefore', { value: undefined })
    const insert = vi.spyOn(parent, 'insertBefore')

    reconcileArrays(parent, previous, next)
    expect(insert).toHaveBeenCalledTimes(1)
    expect(insert).toHaveBeenCalledWith(rows[4], rows[0])
    expect(Array.from(parent.childNodes)).toEqual(next)
  })

  it('preserves a focused sibling when adding it alongside new nodes inside a range', () => {
    const start = document.createComment('start')
    const end = document.createComment('end')
    const field = document.createElement('input')
    Object.defineProperty(parent, 'moveBefore', { value: undefined })
    parent.append(start, end, field)
    document.body.append(parent)
    try {
      field.value = 'draft'
      field.focus()
      field.setSelectionRange(1, 3, 'backward')
      const next = [
        start,
        document.createTextNode('before'),
        field,
        document.createTextNode('after'),
        end,
      ]
      reconcileArrays(parent, [start, end], next)
      expect([...parent.childNodes]).toEqual(next)
      expect(document.activeElement).toBe(field)
      expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([
        1,
        3,
        'backward',
      ])
    } finally {
      parent.remove()
    }
  })

  it('keeps a retained input focused across permutations without a native state-preserving move', () => {
    document.body.append(parent)
    Object.defineProperty(parent, 'moveBefore', { value: undefined })
    const nodes = Array.from({ length: 4 }, () => document.createElement('input'))
    parent.append(...nodes)
    try {
      for (const field of nodes) {
        field.focus()
        field.value = 'draft'
        field.setSelectionRange(1, 3, 'backward')
        let blurs = 0
        const onBlur = () => {
          blurs++
        }
        field.addEventListener('blur', onBlur)
        for (const first of nodes)
          for (const second of nodes.filter(node => node !== first)) {
            const rest = nodes.filter(node => node !== first && node !== second)
            for (const tail of [rest, [...rest].reverse()]) {
              const next = [first, second, ...tail]
              reconcileArrays(parent, Array.from(parent.childNodes), next)
              expect(Array.from(parent.childNodes)).toEqual(next)
              expect(document.activeElement).toBe(field)
              expect([
                field.selectionStart,
                field.selectionEnd,
                field.selectionDirection,
                blurs,
              ]).toEqual([1, 3, 'backward', 0])
            }
          }
        field.removeEventListener('blur', onBlur)
      }
    } finally {
      parent.remove()
    }
  })

  // Helper to get text content of all children
  const getChildTexts = (el: HTMLElement): string[] =>
    Array.from(el.childNodes).map(n => n.textContent ?? '')

  // ============================================================================
  // Edge Cases
  // ============================================================================
  describe('Edge Cases', () => {
    it('handles empty old array (insert all new nodes)', () => {
      const oldNodes: Node[] = []
      const newNodes = createNodes(['a', 'b', 'c'])

      reconcileArrays(parent, oldNodes, newNodes)

      expect(getChildTexts(parent)).toEqual(['a', 'b', 'c'])
    })

    it('handles empty new array (remove all old nodes)', () => {
      const oldNodes = createNodes(['a', 'b', 'c'])
      oldNodes.forEach(n => parent.appendChild(n))
      const newNodes: Node[] = []

      reconcileArrays(parent, oldNodes, newNodes)

      expect(getChildTexts(parent)).toEqual([])
    })

    it('handles both arrays empty', () => {
      reconcileArrays(parent, [], [])
      expect(parent.childNodes.length).toBe(0)
    })

    it('handles single node unchanged', () => {
      const node = createNodes(['a'])[0]!
      parent.appendChild(node)

      reconcileArrays(parent, [node], [node])

      expect(getChildTexts(parent)).toEqual(['a'])
      expect(parent.firstChild).toBe(node)
    })

    it('handles single node replaced', () => {
      const oldNode = createNodes(['a'])[0]!
      parent.appendChild(oldNode)
      const newNode = createNodes(['b'])[0]!

      reconcileArrays(parent, [oldNode], [newNode])

      expect(getChildTexts(parent)).toEqual(['b'])
      expect(parent.firstChild).toBe(newNode)
    })
  })

  // ============================================================================
  // Step 1: Common Prefix Optimization
  // ============================================================================
  describe('Common Prefix Optimization', () => {
    it('skips matching nodes at start', () => {
      const a = createNodes(['a'])[0]!
      const b = createNodes(['b'])[0]!
      parent.appendChild(a)
      parent.appendChild(b)

      const c = createNodes(['c'])[0]!
      reconcileArrays(parent, [a, b], [a, c])

      expect(getChildTexts(parent)).toEqual(['a', 'c'])
      expect(parent.childNodes[0]).toBe(a) // Same reference
    })

    it('handles all nodes matching (no changes)', () => {
      const nodes = createNodes(['a', 'b', 'c'])
      nodes.forEach(n => parent.appendChild(n))

      reconcileArrays(parent, nodes, nodes)

      expect(getChildTexts(parent)).toEqual(['a', 'b', 'c'])
      nodes.forEach((n, i) => expect(parent.childNodes[i]).toBe(n))
    })
  })

  // ============================================================================
  // Step 2: Common Suffix Optimization
  // ============================================================================
  describe('Common Suffix Optimization', () => {
    it('skips matching nodes at end', () => {
      const a = createNodes(['a'])[0]!
      const b = createNodes(['b'])[0]!
      parent.appendChild(a)
      parent.appendChild(b)

      const c = createNodes(['c'])[0]!
      reconcileArrays(parent, [a, b], [c, b])

      expect(getChildTexts(parent)).toEqual(['c', 'b'])
      expect(parent.childNodes[1]).toBe(b) // Same reference
    })

    it('handles prefix and suffix together', () => {
      const nodes = createNodes(['a', 'b', 'c', 'd', 'e'])
      nodes.forEach(n => parent.appendChild(n))
      const [a, , , , e] = nodes

      const x = createNodes(['x'])[0]!
      reconcileArrays(parent, nodes, [a!, x, e!])

      expect(getChildTexts(parent)).toEqual(['a', 'x', 'e'])
      expect(parent.childNodes[0]).toBe(a)
      expect(parent.childNodes[2]).toBe(e)
    })
  })

  // ============================================================================
  // Step 3: Append Path
  // ============================================================================
  describe('Append Path', () => {
    it('appends new nodes at end', () => {
      const nodes = createNodes(['a', 'b'])
      nodes.forEach(n => parent.appendChild(n))

      const [a, b] = nodes
      const c = createNodes(['c'])[0]!
      const d = createNodes(['d'])[0]!

      reconcileArrays(parent, nodes, [a!, b!, c, d])

      expect(getChildTexts(parent)).toEqual(['a', 'b', 'c', 'd'])
    })

    it('appends new nodes in middle', () => {
      const a = createNodes(['a'])[0]!
      const c = createNodes(['c'])[0]!
      parent.appendChild(a)
      parent.appendChild(c)

      const b = createNodes(['b'])[0]!

      reconcileArrays(parent, [a, c], [a, b, c])

      expect(getChildTexts(parent)).toEqual(['a', 'b', 'c'])
    })

    it('handles appending multiple nodes using DocumentFragment', () => {
      const a = createNodes(['a'])[0]!
      parent.appendChild(a)

      const newNodes = createNodes(['b', 'c', 'd', 'e'])

      reconcileArrays(parent, [a], [a, ...newNodes])

      expect(getChildTexts(parent)).toEqual(['a', 'b', 'c', 'd', 'e'])
    })
  })

  // ============================================================================
  // Step 4: Remove Path
  // ============================================================================
  describe('Remove Path', () => {
    it('removes nodes at end', () => {
      const nodes = createNodes(['a', 'b', 'c', 'd'])
      nodes.forEach(n => parent.appendChild(n))
      const [a, b] = nodes

      reconcileArrays(parent, nodes, [a!, b!])

      expect(getChildTexts(parent)).toEqual(['a', 'b'])
    })

    it('removes nodes from middle', () => {
      const nodes = createNodes(['a', 'b', 'c'])
      nodes.forEach(n => parent.appendChild(n))
      const [a, , c] = nodes

      reconcileArrays(parent, nodes, [a!, c!])

      expect(getChildTexts(parent)).toEqual(['a', 'c'])
    })

    it('removes all nodes between prefix and suffix', () => {
      const nodes = createNodes(['a', 'b', 'c', 'd', 'e'])
      nodes.forEach(n => parent.appendChild(n))
      const [a, , , , e] = nodes

      reconcileArrays(parent, nodes, [a!, e!])

      expect(getChildTexts(parent)).toEqual(['a', 'e'])
    })
  })

  // ============================================================================
  // Step 5a: Swap Backward Optimization
  // ============================================================================
  describe('Swap Backward Optimization', () => {
    it('handles simple swap', () => {
      const nodes = createNodes(['a', 'b'])
      nodes.forEach(n => parent.appendChild(n))
      const [a, b] = nodes

      reconcileArrays(parent, nodes, [b!, a!])

      expect(getChildTexts(parent)).toEqual(['b', 'a'])
    })

    it('handles consecutive swaps', () => {
      const nodes = createNodes(['a', 'b', 'c', 'd'])
      nodes.forEach(n => parent.appendChild(n))
      const [a, b, c, d] = nodes

      reconcileArrays(parent, nodes, [d!, c!, b!, a!])

      expect(getChildTexts(parent)).toEqual(['d', 'c', 'b', 'a'])
    })
  })

  // ============================================================================
  // Step 5b: Map Fallback for Complex Rearrangements
  // ============================================================================
  describe('Map Fallback', () => {
    it('handles complex reorder', () => {
      const nodes = createNodes(['a', 'b', 'c', 'd', 'e'])
      nodes.forEach(n => parent.appendChild(n))
      const [a, b, c, d, e] = nodes

      // Shuffle: [a, b, c, d, e] -> [e, a, c, b, d]
      reconcileArrays(parent, nodes, [e!, a!, c!, b!, d!])

      expect(getChildTexts(parent)).toEqual(['e', 'a', 'c', 'b', 'd'])
    })

    it('handles interleaved additions and removals', () => {
      const nodes = createNodes(['a', 'b', 'c'])
      nodes.forEach(n => parent.appendChild(n))
      const [, b] = nodes

      const x = createNodes(['x'])[0]!
      const y = createNodes(['y'])[0]!

      // [a, b, c] -> [x, b, y]
      reconcileArrays(parent, nodes, [x, b!, y])

      expect(getChildTexts(parent)).toEqual(['x', 'b', 'y'])
    })

    it('handles node moving from end to start', () => {
      const nodes = createNodes(['a', 'b', 'c', 'd'])
      nodes.forEach(n => parent.appendChild(n))
      const [a, b, c, d] = nodes

      // Move 'd' to front
      reconcileArrays(parent, nodes, [d!, a!, b!, c!])

      expect(getChildTexts(parent)).toEqual(['d', 'a', 'b', 'c'])
    })
  })

  // ============================================================================
  // Real-world Scenarios
  // ============================================================================
  describe('Real-world Scenarios', () => {
    it('simulates list item deletion in middle', () => {
      const items = createNodes(['item-1', 'item-2', 'item-3', 'item-4', 'item-5'])
      items.forEach(n => parent.appendChild(n))
      const [i1, i2, , i4, i5] = items

      // Delete item-3
      reconcileArrays(parent, items, [i1!, i2!, i4!, i5!])

      expect(getChildTexts(parent)).toEqual(['item-1', 'item-2', 'item-4', 'item-5'])
    })

    it('simulates list item reorder (drag & drop)', () => {
      const items = createNodes(['item-1', 'item-2', 'item-3'])
      items.forEach(n => parent.appendChild(n))
      const [i1, i2, i3] = items

      // Drag item-1 to end
      reconcileArrays(parent, items, [i2!, i3!, i1!])

      expect(getChildTexts(parent)).toEqual(['item-2', 'item-3', 'item-1'])
    })

    it('simulates paginated list refresh', () => {
      const page1 = createNodes(['a', 'b', 'c'])
      page1.forEach(n => parent.appendChild(n))

      const page2 = createNodes(['d', 'e', 'f'])

      // Replace entire page
      reconcileArrays(parent, page1, page2)

      expect(getChildTexts(parent)).toEqual(['d', 'e', 'f'])
    })

    it('simulates filtered list update', () => {
      const allItems = createNodes(['apple', 'banana', 'cherry', 'avocado'])
      allItems.forEach(n => parent.appendChild(n))
      const [apple, , , avocado] = allItems

      // Filter to items starting with 'a'
      reconcileArrays(parent, allItems, [apple!, avocado!])

      expect(getChildTexts(parent)).toEqual(['apple', 'avocado'])
    })
  })
})

describe('reconcileNodes', () => {
  let parent: HTMLDivElement

  beforeEach(() => {
    parent = document.createElement('div')
  })

  it('delegates to reconcileArrays', () => {
    const oldNodes = [document.createTextNode('old')]
    parent.appendChild(oldNodes[0]!)
    const newNodes = [document.createTextNode('new')]

    reconcileNodes(parent, oldNodes, newNodes)

    expect(parent.textContent).toBe('new')
  })
})
