import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Badge, Button, Group, Paper, Select, SimpleGrid, Switch, Text } from '@mantine/core'
import { IconFileExport } from '@tabler/icons-react'
import { ApiError } from '../../api/http'
import {
  inventoryValuationApi,
  type InventoryValuationCriteria,
  type InventoryValuationResult,
  type InventoryValuationRowDto,
  type ValuationCostBasis,
} from '../../api/inventory/valuation'
import { itemFamiliesApi } from '../../api/masterdata/itemFamilies'
import { warehousesApi } from '../../api/masterdata/warehouses'
import type { ItemFamilyLookupDto, WarehouseLookupDto } from '../../api/types'
import { isoDate, money } from '../../components/documents/documentKind'
import { formatDateOnly, formatNumber, todayDateOnly } from '../../components/format'
import { DataTable, type DataTableColumn } from '../../components/ui/DataTable'
import { DateInput } from '../../components/ui/DateInput'
import { FilterBar } from '../../components/ui/FilterBar'
import { useDataGrid, type GridColumnMeta } from '../../components/ui/grid/useDataGrid'
import { notify } from '../../components/ui/notify'
import { PageHeader } from '../../components/ui/PageHeader'
import { useGridQuery } from '../../hooks/useGridQuery'
import { familyOptions, warehouseLabel } from './lookups'

/**
 * The criteria (script 124). No warehouse is the company-wide view; asOf is the day the stock is valued at the end of
 * (today = now); BIVAC items are left out until the switch is turned on.
 */
interface Filters {
  warehouseId: string | null
  asOf: string
  familyId: string | null
  costBasis: ValuationCostBasis
  includeBivac: boolean
}

const COST_OPTIONS: { value: ValuationCostBasis; label: string }[] = [
  { value: 'average', label: 'Average cost' },
  { value: 'last', label: 'Last cost' },
]

/** A row with the key the table needs: a warehouse view may hold one item in several warehouses (a parent's tree). */
type ValuationRow = InventoryValuationRowDto & { key: string }

const NO_ROWS: ValuationRow[] = []

/** How a warehouse cell reads - shared by the column's render and its filter, so the two agree. */
function warehouseText(row: InventoryValuationRowDto): string {
  return row.warehouseName === null ? '—' : `${row.warehouseCode ?? ''} - ${row.warehouseName}`
}

/** Where a row's cost comes from, said under the figure when it is not simply the average. */
function costNote(row: InventoryValuationRowDto): string | null {
  switch (row.costSource) {
    case 'Fifo':
      return 'first in first out'
    case 'LastPurchase':
      return row.costDate ? `purchase ${formatDateOnly(row.costDate)}` : null
    case 'LastInventoryIn':
      return row.costDate ? `Inventory In ${formatDateOnly(row.costDate)}` : 'Inventory In'
    case 'AverageNoLast':
      return 'no last cost: average'
    default:
      return null
  }
}

/**
 * What each column IS, for the grid engine: its kind (so a number compares as a number and a date
 * as a date), and what it shows. How a cell LOOKS stays in the column definitions below.
 */
const GRID_COLUMNS: GridColumnMeta<ValuationRow>[] = [
  { accessor: 'itemCode', summary: 'count' },
  { accessor: 'itemName' },
  { accessor: 'familyName', text: (r) => r.familyName ?? '—' },
  { accessor: 'warehouseName', text: warehouseText },
  { accessor: 'onHandBase', kind: 'number', summary: 'sum', text: (r) => formatNumber(r.onHandBase) },
  { accessor: 'unitCost', kind: 'number', text: (r) => (r.unitCost === null ? '—' : formatNumber(r.unitCost, 2)) },
  { accessor: 'costSource', text: (r) => costNote(r) ?? 'average' },
  { accessor: 'inventoryValue', kind: 'number', summary: 'sum', text: (r) => formatNumber(r.inventoryValue, 2) },
]

/** What the page's filters ask of the API: today is "now" (no date sent), so the averages the system keeps are read. */
function toCriteria(filters: Filters): InventoryValuationCriteria {
  return {
    warehouseId: filters.warehouseId === null ? undefined : Number(filters.warehouseId),
    familyId: filters.familyId === null ? undefined : Number(filters.familyId),
    includeBivac: filters.includeBivac,
    asOf: filters.asOf < todayDateOnly() ? filters.asOf : undefined,
    costBasis: filters.costBasis,
  }
}

/**
 * What the stock is worth: on hand × the item's cost - now or at the end of a day, for an item family, at the average or
 * the last cost, with or without the BIVAC items (script 124).
 *
 * The endpoint answers with one flat list and its own totals, so the page sorts and pages the rows
 * itself and shows the server's figures rather than re-adding them: the reader's page of fifty rows
 * is not what the warehouse is worth.
 */
export function StockValuationPage() {
  const [warehouses, setWarehouses] = useState<WarehouseLookupDto[]>([])
  const [families, setFamilies] = useState<ItemFamilyLookupDto[]>([])
  // The filters start at today: read once, so a page left open past midnight keeps the day it was opened on.
  const [initialFilters] = useState<Filters>(() => ({
    warehouseId: null,
    asOf: todayDateOnly(),
    familyId: null,
    costBasis: 'average',
    includeBivac: false,
  }))

  const grid = useGridQuery<Filters, InventoryValuationRowDto, InventoryValuationResult>({
    initialFilters,
    initialSort: { columnAccessor: 'inventoryValue', direction: 'desc' },
    // One flat list: turning a page or re-sorting must not ask the server for rows it already sent.
    paging: 'client',
    errorMessage: 'The stock valuation could not be loaded.',
    fetcher: useCallback(({ filters: applied, signal }) => inventoryValuationApi.get(toCriteria(applied), signal), []),
  })

  const { filters, setFilter, data, loading, error } = grid
  const rows = useMemo<ValuationRow[]>(
    () => (data?.items ?? NO_ROWS).map((row) => ({ ...row, key: `${row.itemId}:${row.warehouseId ?? 0}` })),
    [data],
  )
  const last = filters.costBasis === 'last'
  const dated = filters.asOf < todayDateOnly()

  /* THE ENGINE HOLDS THE WHOLE TABLE AND ANSWERS FOR EVERY COLUMN: typed filters, multi-column sort,
     paging, footer totals over all the filtered rows, CSV. The bar above the grid still narrows what
     is loaded from the server; the column filters then narrow what was loaded. */
  const engine = useDataGrid({
    rows,
    columns: GRID_COLUMNS,
    storeKey: 'inventory.stockValuation',
    sort: [{ accessor: 'inventoryValue', direction: 'desc' }],
  })

  useEffect(() => {
    // Inactive warehouses are offered too: stock sitting in one still has to be valued. So are the On the way
    // warehouses (90), the only picker that lists them: "OTW-BR-002 - On the way to BR-002 (transfers)" is what a
    // transfer has dispatched to that branch and it has not received yet.
    warehousesApi.lookup(false, undefined, undefined, true).then(setWarehouses).catch(() => {})
    // Inactive families too: an item of one may still hold stock.
    itemFamiliesApi.lookup(false).then(setFamilies).catch(() => {})
  }, [])

  async function exportToExcel() {
    try {
      // The same criteria as the screen: the sheet says them in its first rows.
      await inventoryValuationApi.exportToExcel(toCriteria(filters))
    } catch (err) {
      notify.error(err instanceof ApiError ? err.message : 'The stock valuation could not be exported.')
    }
  }

  const columns: DataTableColumn<ValuationRow>[] = [
    {
      accessor: 'itemCode',
      title: 'Item Code',
      width: 150,
      render: (row) => (
        <Group gap={6} wrap="nowrap">
          <Text fz="sm">{row.itemCode}</Text>
          {row.isBivac && (
            <Badge size="xs" variant="light" color="grape" title="A BIVAC item: its pieces leave first in first out">
              BIVAC
            </Badge>
          )}
        </Group>
      ),
    },
    {
      accessor: 'itemName',
      title: 'Item',
      render: (row) => (
        <Text fz="sm" fw={500}>
          {row.itemName}
        </Text>
      ),
    },
    {
      accessor: 'familyName',
      title: 'Item Family',
      width: 170,
      render: (row) => row.familyName ?? '—',
    },
    // The company-wide view is the same quantities added across warehouses, so the API sends no
    // warehouse on those rows - a column of dashes is worse than no column.
    ...(filters.warehouseId !== null
      ? [
          {
            accessor: 'warehouseName',
            title: 'Warehouse',
            width: 200,
            render: (row: ValuationRow) => warehouseText(row),
          } satisfies DataTableColumn<ValuationRow>,
        ]
      : []),
    {
      accessor: 'onHandBase',
      title: 'On Hand',
      width: 110,
      textAlign: 'right',
      render: (row) => (
        <Text fz="sm" c={row.onHandBase > 0 ? undefined : 'dimmed'}>
          {formatNumber(row.onHandBase)}
        </Text>
      ),
    },
    {
      accessor: 'unitCost',
      // The heading follows the Cost filter: the figure is the average or the last cost, as asked.
      title: last ? 'Last Cost (USD)' : 'Average Cost (USD)',
      width: 170,
      textAlign: 'right',
      render: (row) => {
        const note = costNote(row)
        return (
          <div>
            <Text fz="sm" c={row.unitCost === null ? 'dimmed' : undefined}>
              {row.unitCost === null ? '—' : formatNumber(row.unitCost, 2)}
            </Text>
            {note && row.onHandBase !== 0 && (
              <Text fz="xs" c={row.costSource === 'AverageNoLast' ? 'orange' : 'dimmed'} data-cost-note>
                {note}
              </Text>
            )}
          </div>
        )
      },
    },
    {
      accessor: 'inventoryValue',
      title: 'Inventory Value (USD)',
      width: 170,
      textAlign: 'right',
      render: (row) => (
        <Text fz="sm" fw={500}>
          {formatNumber(row.inventoryValue, 2)}
        </Text>
      ),
    },
  ]

  const stat = (label: string, value: string, hint: string) => (
    <Paper radius="lg" p="md" withBorder>
      <Text size="sm" c="dimmed">
        {label}
      </Text>
      <Text fw={700} fz="lg">
        {value}
      </Text>
      <Text size="xs" c="dimmed">
        {hint}
      </Text>
    </Paper>
  )

  return (
    <div>
      <PageHeader
        title="Stock Valuation"
        subtitle="What the stock on hand is worth, now or at the end of a day: on hand × the item's average or last cost."
        actions={
          <Button variant="default" leftSection={<IconFileExport size={16} />} onClick={() => void exportToExcel()}>
            Export to Excel
          </Button>
        }
      />

      <FilterBar>
        <FilterBar.Col span={3}>
          <Select
            label="Warehouse"
            placeholder="All warehouses"
            data={warehouses.map((w) => ({ value: String(w.id), label: warehouseLabel(w) }))}
            value={filters.warehouseId}
            onChange={(next) => setFilter('warehouseId', next)}
            clearable
            searchable
          />
        </FilterBar.Col>
        <FilterBar.Col span={2}>
          {/* Never empty and never in the future: cleared, it is today again (the stock now). */}
          <DateInput
            label="Up to date"
            valueFormat="DD/MM/YYYY"
            value={filters.asOf}
            maxDate={new Date()}
            onChange={(next) => setFilter('asOf', next ? isoDate(next) : todayDateOnly())}
            data-valuation-asof
          />
        </FilterBar.Col>
        <FilterBar.Col span={3}>
          <Select
            label="Item family"
            placeholder="All families"
            data={familyOptions(families)}
            value={filters.familyId}
            onChange={(next) => setFilter('familyId', next)}
            clearable
            searchable
          />
        </FilterBar.Col>
        <FilterBar.Col span={2}>
          <Select
            label="Cost"
            data={COST_OPTIONS}
            value={filters.costBasis}
            onChange={(next) => setFilter('costBasis', next === 'last' ? 'last' : 'average')}
            allowDeselect={false}
            data-valuation-cost
          />
        </FilterBar.Col>
        <FilterBar.Col span={2}>
          <Switch
            label="Include BIVAC"
            checked={filters.includeBivac}
            onChange={(event) => setFilter('includeBivac', event.currentTarget.checked)}
            mt={{ base: 0, md: 28 }}
            data-valuation-bivac
          />
        </FilterBar.Col>
      </FilterBar>

      {error && (
        <Alert color="red" mb="md">
          {error}
        </Alert>
      )}

      <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="md" mb="xs">
        {stat('Items with stock', formatNumber(data?.itemsWithStock), 'a zero-stock item is listed but is not a line of inventory')}
        {stat('Total on hand', formatNumber(data?.totalOnHandBase), 'base units')}
        {/* Dashes rather than a zero until the figures are in: "0.00 USD" reads as an answer. */}
        {stat(
          'Total inventory value',
          data ? money(data.totalInventoryValue) : '—',
          `${data?.warehouseName ?? 'all warehouses'} · ${last ? 'last cost' : 'average cost'}`,
        )}
      </SimpleGrid>
      {/* What the figures are, said from the criteria (script 124): the day, the BIVAC items, the cost. */}
      <Text fz="xs" c="dimmed" data-valuation-criteria>
        {dated
          ? `What the stock on hand was worth at the end of ${formatDateOnly(filters.asOf)}.`
          : 'What the stock on hand is worth now.'}{' '}
        {filters.includeBivac
          ? last
            ? 'BIVAC items are included.'
            : 'BIVAC items are included, at what their pieces left cost (first in first out).'
          : 'BIVAC items are left out. Turn on Include BIVAC to add them.'}
        {last &&
          ` Last cost is the cost each item was last received at${dated ? ` on or before ${formatDateOnly(filters.asOf)}` : ''}: its latest purchase receipt, else its latest Inventory In. An item never received keeps its average.`}
      </Text>
      {/* Goods receipts (scripts 64-65): received goods enter at the order price until their invoice is posted. */}
      <Text fz="xs" c="dimmed" mb="md" data-valuation-hint>
        Goods received but not invoiced yet are valued at the order price; their cost moves when the invoice is posted.
      </Text>

      <Paper radius="lg" withBorder>
        <DataTable
          storeKey="inventory.stockValuation"
          engine={engine}
          exportFileName="stock-valuation"
          columns={columns}
          idAccessor="key"
          fetching={loading}
          noRecordsText="No stock to value."
        />
      </Paper>
    </div>
  )
}
