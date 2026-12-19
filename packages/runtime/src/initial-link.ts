// Kept independent of the graph so binding prototypes can be initialized
// before the signal module in either CommonJS or ES module builds.
export const initialLink = /* @__PURE__ */ Symbol('fict:initial-link')

// A first subscription often remains the only edge on both sides. Keep
// the unused neighbors on the prototype until the chain actually grows.
export const firstNeighbors = {
  prevDep: undefined,
  nextDep: undefined,
  nextSub: undefined,
} as const
