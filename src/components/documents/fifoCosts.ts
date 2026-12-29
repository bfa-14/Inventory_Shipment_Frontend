import type { EditableLine } from './DocumentLinesGrid'

/*
 * FIRST IN FIRST OUT ON A BIVAC OUT (script 124). A BIVAC item's pieces keep the cost they came in at and leave oldest
 * first, per warehouse. The page shows what a line's oldest pieces cost (the server's proposal) and lets a cost be typed
 * instead: the document then carries the typed cost, the stock still gives up the real pieces, and the difference is
 * shown. Two readers: the lines grid (each row) and the page (its totals).
 */

/**
 * (124) What a line of a BIVAC Out costs per unit. While it is edited: the cost typed, else what its oldest pieces cost
 * now (the proposal; the stored figure until it arrives). Read only: the stored cost, which is what it was posted at.
 */
export function fifoLineCost(line: Pick<EditableLine, 'unitCost' | 'costTyped' | 'fifoUnitCost'>, live: boolean): number {
  if (!live || line.costTyped) return line.unitCost
  return line.fifoUnitCost ?? line.unitCost
}

/** (124) Typed minus first in first out, for the whole line; null when the cost was not typed or the figure is unknown. */
export function fifoLineDifference(line: Pick<EditableLine, 'quantity' | 'unitCost' | 'costTyped' | 'fifoUnitCost'>): number | null {
  if (!line.costTyped || line.fifoUnitCost == null) return null
  return line.quantity * (line.unitCost - line.fifoUnitCost)
}
