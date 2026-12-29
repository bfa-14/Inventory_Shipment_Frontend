import { fetchBlob, request } from '../http'

/**
 * What the stock is worth: on hand × the item's unit cost - now or at the end of a day, for an item family, at the average
 * or the last cost, with or without the BIVAC items (script 124).
 *
 * THE AVERAGE IS THE ITEM'S, not the warehouse's — one moving average is kept per item, and a sale
 * out of any warehouse is costed at it. A warehouse view is that warehouse's quantities at the
 * same average. A BIVAC item is the exception: its pieces leave first in first out, so it is worth what the pieces left
 * cost.
 */
const BASE = '/api/inventory/valuation'

/** 'average' (the default) or 'last'. */
export type ValuationCostBasis = 'average' | 'last'

/** Where a row's unit cost comes from. */
export type ValuationCostSource = 'Average' | 'Fifo' | 'LastPurchase' | 'LastInventoryIn' | 'AverageNoLast'

export interface InventoryValuationCriteria {
  /** A warehouse and those under it; undefined = the company. */
  warehouseId?: number
  /** An item family and its sub-families. */
  familyId?: number
  /** BIVAC items are left out unless this is on. */
  includeBivac?: boolean
  /** YYYY-MM-DD: the stock at the end of that day; undefined (or today) = now. */
  asOf?: string
  costBasis?: ValuationCostBasis
}

export interface InventoryValuationRowDto {
  itemId: number
  itemCode: string
  itemName: string
  itemFamilyId: number | null
  familyName: string | null
  isBivac: boolean
  /** Null on the company-wide view. */
  warehouseId: number | null
  warehouseCode: string | null
  warehouseName: string | null
  onHandBase: number
  /** The cost the value is worked out at: the average or the last cost, as asked. */
  unitCost: number | null
  costSource: ValuationCostSource
  /** The date of the receipt a last cost comes from. */
  costDate: string | null
  inventoryValue: number
}

export interface InventoryValuationResult {
  items: InventoryValuationRowDto[]
  /** Items with stock on hand; a zero-stock item is listed but is not a line of inventory. */
  itemsWithStock: number
  totalOnHandBase: number
  totalInventoryValue: number
  warehouseId: number | null
  warehouseName: string | null
  /** The day the stock is valued at the end of; null = now. */
  asOf: string | null
  costBasis: ValuationCostBasis
  familyId: number | null
  familyName: string | null
  includeBivac: boolean
}

function toParams(criteria: InventoryValuationCriteria): string {
  const params = new URLSearchParams()
  if (criteria.warehouseId !== undefined) params.set('warehouseId', String(criteria.warehouseId))
  if (criteria.familyId !== undefined) params.set('familyId', String(criteria.familyId))
  if (criteria.includeBivac) params.set('includeBivac', 'true')
  if (criteria.asOf) params.set('asOf', criteria.asOf)
  if (criteria.costBasis && criteria.costBasis !== 'average') params.set('costBasis', criteria.costBasis)
  return params.toString()
}

export const inventoryValuationApi = {
  get: (criteria: InventoryValuationCriteria = {}, signal?: AbortSignal) =>
    request<InventoryValuationResult>(`${BASE}?${toParams(criteria)}`, { signal }),

  exportToExcel: async (criteria: InventoryValuationCriteria = {}) => {
    const stamp = (criteria.asOf ?? '').replaceAll('-', '')
    save(await fetchBlob(`${BASE}/export?${toParams(criteria)}`), stamp ? `StockValuation_${stamp}.xlsx` : 'StockValuation.xlsx')
  },
}

function save(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
