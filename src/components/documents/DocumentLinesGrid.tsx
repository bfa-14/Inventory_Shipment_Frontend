import { useMemo } from 'react'
import { ActionIcon, Anchor, Group, Menu, NumberInput, Select, Table, Text, TextInput, Tooltip } from '@mantine/core'
import { IconAlertTriangle, IconDotsVertical, IconExternalLink, IconTrash } from '@tabler/icons-react'
import { Link } from 'react-router'
import type { ItemLookupDto, ItemUnitDto } from '../../api/types'
import { formatDateOnly, formatNumber, numberInputValue } from '../format'
import { money, unitLabel } from './documentKind'
import { fifoLineCost, fifoLineDifference } from './fifoCosts'
import { notYoursNote } from './lineWarehouses'

/**
 * One row of the grid while it is being edited.
 *
 * IT IS NOT THE API'S LINE. A row being typed into is half-finished by definition — an item chosen
 * but no unit yet, a quantity with no item — so every reference is nullable here and the page turns
 * these into the API's shape only when it saves. Mapping the server's non-null line onto the editor
 * would mean either lying about the types or refusing to let anybody start a row.
 */
export interface EditableLine {
  /** Stable across re-orders and re-renders. Not the id: a new row has no id and two do not collide. */
  key: string
  /** The server's line id, or null on a row that has never been saved. */
  id: number | null
  itemId: number | null
  itemCode: string
  itemName: string
  itemUnitId: number | null
  unitTypeName: string
  packingFormula: number
  warehouseId: number | null
  expiryDate: string | null
  quantity: number
  unitCost: number
  notes: string
  /** Stock in this item and warehouse, or null while it is being fetched. */
  onHandBase: number | null
  /**
   * What the Unit select offers. Narrowed to the three fields it actually draws with, so a line
   * loaded from the server can seed this from the unit it already carries without inventing the
   * rest of an ItemUnitDto - the full list replaces it once the item's units arrive.
   */
  units: Pick<ItemUnitDto, 'id' | 'unitTypeName' | 'packingFormula'>[]
  /** A "Line N: …" message the API sent back about this row. */
  error?: string
  /**
   * (94) THE PAGE HOLDS NO REAL COST FOR THIS LINE: the server sent it without one (read by a reader who could not see
   * item costs), the item it was proposed from came without costs, or an imported row had none and the item's cost has
   * not been proposed yet. Its cost goes to the server as null - a saved line then keeps its own cost (by its id), any
   * other is priced at the item's last cost, else its average - until a cost is typed or proposed. A hidden figure is
   * never saved back as a real one.
   */
  costUnknown?: boolean
  /* (124) FIRST IN FIRST OUT, on a BIVAC Out: whether the line's cost was typed (unitCost is then that cost and stays),
     and what its pieces cost first in first out per unit of the line - on a draft the oldest pieces of its warehouse
     now, with how many are there and when the oldest came in; on a posted document what the pieces taken cost. */
  costTyped?: boolean
  fifoUnitCost?: number | null
  fifoAvailableBase?: number | null
  fifoOldestDate?: string | null
}

interface DocumentLinesGridProps {
  lines: EditableLine[]
  onChange: (key: string, patch: Partial<EditableLine>) => void
  onRemove: (key: string) => void
  onAdd: () => void
  /**
   * The items a line may hold, for the Item Code select: every active item, or only the BIVAC ones on a
   * type whose bivacItemsOnly is set. Searchable, with at most 100 rows drawn at a time, so the whole list
   * is fine.
   */
  items: ItemLookupDto[]
  /** The Item select's placeholder. Absent: "Choose an item". */
  itemPlaceholder?: string
  /**
   * What the Item select says when nothing matches what was typed, or when a narrowed list is empty
   * (no BIVAC item yet): how to widen it. Absent: the select simply shows no options.
   */
  itemsNothingFound?: string
  /**
   * The options of the per-line Warehouse select: leaves of every branch (see lineWarehouses).
   *
   * THE WAREHOUSE IS A LINE'S, NOT THE DOCUMENT'S. One document may move stock in several
   * warehouses, so the choice belongs next to the quantity it applies to — and On Hand, the column
   * beside it, is only meaningful once this cell has a value.
   */
  warehouses: { value: string; label: string }[]
  /** When an item is picked, the page fetches its units and its last cost. */
  onItemChosen: (key: string, itemId: number) => void
  currencyCode: string
  /** False on an Inventory Out: the cost is the average, applied by the database. */
  costIsEditable: boolean
  /**
   * (94) False for a reader without View item costs (inventory.costs.view): the Unit Cost and Total Cost columns are not
   * drawn at all - the page decides by the permission, never by the data. Absent: true.
   */
  showCosts?: boolean
  /**
   * (94) The tooltip of a cost that cannot be typed. Absent: "Average cost is applied automatically" (an Out); an In
   * passes its own words, since its server-side default is the item's last cost.
   */
  costHint?: string
  /**
   * (124) A BIVAC Out: the Unit Cost is proposed first in first out (the placeholder) and may be typed; under the Total
   * Cost, what a typed cost differs by. costIsEditable is not read then.
   */
  fifoCosts?: boolean
  /** True on an Out — the grid then warns when a line asks for more than there is. */
  warnOnOverdraw: boolean
  readOnly: boolean
}

/**
 * The lines of a document, edited in place.
 *
 * A PLAIN TABLE RATHER THAN THE SHARED DataTable, and the reason is the inputs. The shared grid is
 * built for reading — paging, sorting, per-column funnels — and a document's lines are a form: eight
 * to fifteen rows, no paging, every cell editable, and the tab order left-to-right through all of
 * them. Bending a reading grid into a form is how both stop working.
 *
 * IT SCROLLS SIDEWAYS ON A PHONE rather than reflowing. Eleven columns cannot stack into something
 * readable, and a row whose cells wrap into a paragraph is worse than one the reader swipes.
 */
export function DocumentLinesGrid({
  lines,
  onChange,
  onRemove,
  onAdd,
  items,
  itemPlaceholder = 'Choose an item',
  itemsNothingFound,
  warehouses,
  onItemChosen,
  currencyCode,
  costIsEditable,
  showCosts = true,
  costHint = 'Average cost is applied automatically',
  fifoCosts = false,
  warnOnOverdraw,
  readOnly,
}: DocumentLinesGridProps) {
  /* THE OPTIONS ARE BUILT ONCE PER LIST, not on every render. The list is the whole catalogue (no row limit since
     script 66), and a new array on every keystroke anywhere in the grid would make each row's Select parse it
     again. */
  const itemOptions = useMemo(
    () => items.map((i) => ({ value: String(i.id), label: `${i.itemCode} — ${i.itemName}` })),
    [items],
  )
  const listed = useMemo(() => new Set(items.map((i) => i.id)), [items])

  /* A LINE'S OWN ITEM STAYS AN OPTION ON ITS OWN LINE, even when the list does not hold it (made inactive, or no
     longer a BIVAC item, since the draft was saved; or the list has not arrived yet): without it the cell would
     show nothing, and a refusal such as "Line 2: … is not a BIVAC item." would point at an empty box. It is
     never offered on another line: the list is what a line may take, and a BIVAC Out's list holds BIVAC items
     only. It goes first, so the dropdown's 100-row limit never hides it. The key is a string, so these arrays
     keep their identity while quantities or prices change. */
  const missingKey = JSON.stringify(
    lines
      .filter((line) => line.itemId !== null && !listed.has(line.itemId))
      .map((line) => [line.itemId, `${line.itemCode} — ${line.itemName}`]),
  )
  const ownItemOptions = useMemo(() => {
    const missing = JSON.parse(missingKey) as [number, string][]
    return new Map(
      missing.map(([itemId, label]): [number, typeof itemOptions] => [itemId, [{ value: String(itemId), label }, ...itemOptions]]),
    )
  }, [itemOptions, missingKey])
  const optionsFor = (line: EditableLine) =>
    (line.itemId === null ? undefined : ownItemOptions.get(line.itemId)) ?? itemOptions

  /**
   * Enter in a quantity moves to the next row's item.
   *
   * That is the rhythm of typing a document from a paper note: item, quantity, next item. Without it
   * the reader tabs through five cells to get back to where they were going.
   */
  function jumpToNextRow(index: number) {
    const next = document.querySelector<HTMLInputElement>(`[data-line-item="${index + 1}"] input`)
    next?.focus()
  }

  const fifo = fifoCosts && showCosts
  const total = (line: EditableLine) => line.quantity * (fifo ? fifoLineCost(line, !readOnly) : line.unitCost)
  /* (94) Without the two cost columns the row is 260 px narrower; the empty and "add" rows span what is drawn. */
  const columnCount = showCosts ? 11 : 9
  const warehouseCode = (id: number | null) => warehouses.find((w) => w.value === String(id))?.label.split(' - ')[0] ?? 'its warehouse'

  return (
    <Table.ScrollContainer minWidth={showCosts ? (fifo ? 1280 : 1240) : 980}>
      <Table striped highlightOnHover verticalSpacing="xs">
        <Table.Thead>
          <Table.Tr>
            <Table.Th w={44}>#</Table.Th>
            <Table.Th w={240}>Item Code</Table.Th>
            <Table.Th w={200}>Item Name</Table.Th>
            <Table.Th w={140}>Unit</Table.Th>
            <Table.Th w={190}>Warehouse</Table.Th>
            <Table.Th w={90} ta="right">On Hand</Table.Th>
            <Table.Th w={100} ta="right">Qty</Table.Th>
            {showCosts && <Table.Th w={fifo ? 170 : 130} ta="right">Unit Cost</Table.Th>}
            {showCosts && <Table.Th w={130} ta="right">Total Cost</Table.Th>}
            <Table.Th w={160}>Notes</Table.Th>
            <Table.Th w={84} />
          </Table.Tr>
        </Table.Thead>

        <Table.Tbody>
          {lines.map((line, index) => {
            /* THE COMPARISON IS IN BASE UNITS, because that is what the ledger holds: two Boxes of
               twelve is twenty-four pieces, and comparing 2 against an on-hand of 20 would call a
               line fine that the server is about to refuse. */
            const wanted = line.quantity * (line.packingFormula || 1)
            const short = warnOnOverdraw && line.onHandBase !== null && wanted > line.onHandBase

            return (
              <Table.Tr
                key={line.key}
                bg={line.error ? 'var(--mantine-color-red-0)' : undefined}
              >
                <Table.Td>
                  <Group gap={4} wrap="nowrap">
                    {index + 1}
                    {line.error && (
                      <Tooltip label={line.error} multiline w={280} withArrow>
                        <IconAlertTriangle size={15} color="var(--mantine-color-red-6)" />
                      </Tooltip>
                    )}
                  </Group>
                </Table.Td>

                {/* THE CODE IS A LINK TO THE ITEM, in a new tab so the document stays where it is.
                    tabIndex -1 everywhere: the link and its icon are for the mouse, and a reader
                    tabbing item → unit → quantity must not land on them. */}
                <Table.Td data-line-item={index} className="line-item-link">
                  {readOnly ? (
                    line.itemId === null ? (
                      <Text fz="sm" fw={500}>{line.itemCode}</Text>
                    ) : (
                      <ItemLink itemId={line.itemId} code={line.itemCode} />
                    )
                  ) : (
                    <Group gap={4} wrap="nowrap">
                      <Select
                        data={optionsFor(line)}
                        value={line.itemId === null ? null : String(line.itemId)}
                        placeholder={itemPlaceholder}
                        searchable
                        /* The open list shows 100 rows at most; typing searches the whole list. */
                        limit={100}
                        nothingFoundMessage={itemsNothingFound}
                        onChange={(next) => {
                          if (!next) return
                          onItemChosen(line.key, Number(next))
                        }}
                        error={Boolean(line.error) && line.itemId === null}
                        comboboxProps={{ withinPortal: true }}
                        style={{ flex: 1 }}
                      />
                      {line.itemId !== null && (
                        <Tooltip label="View item details (new tab)" withArrow>
                          <ActionIcon
                            component="a"
                            href={`/inventory/items/${line.itemId}`}
                            target="_blank"
                            rel="noopener"
                            variant="subtle"
                            size="sm"
                            tabIndex={-1}
                            aria-label={`View item ${line.itemCode}`}
                          >
                            <IconExternalLink size={15} className="line-item-link-icon" />
                          </ActionIcon>
                        </Tooltip>
                      )}
                    </Group>
                  )}
                </Table.Td>

                <Table.Td>
                  <Text fz="sm" c="dimmed">{line.itemName || '—'}</Text>
                </Table.Td>

                <Table.Td>
                  {readOnly ? (
                    <Text fz="sm">{unitLabel(line.unitTypeName, line.packingFormula)}</Text>
                  ) : (
                    <Select
                      data={line.units.map((u) => ({
                        value: String(u.id),
                        label: unitLabel(u.unitTypeName, u.packingFormula),
                      }))}
                      value={line.itemUnitId === null ? null : String(line.itemUnitId)}
                      placeholder={line.itemId ? 'Unit' : '—'}
                      disabled={line.units.length === 0}
                      onChange={(next) => {
                        const unit = line.units.find((u) => String(u.id) === next)
                        if (!unit) return
                        onChange(line.key, {
                          itemUnitId: unit.id,
                          unitTypeName: unit.unitTypeName,
                          packingFormula: unit.packingFormula,
                          // (94) THE COST IS PER UNIT: a Box of 12 costs twelve pieces.
                          unitCost:
                            Math.round((line.unitCost / (line.packingFormula || 1)) * unit.packingFormula * 10000) / 10000,
                        })
                      }}
                      comboboxProps={{ withinPortal: true }}
                    />
                  )}
                </Table.Td>

                <Table.Td>
                  {readOnly ? (
                    <Text fz="sm">
                      {warehouses.find((w) => w.value === String(line.warehouseId))?.label ?? '—'}
                    </Text>
                  ) : (
                    <Select
                      data={warehouses}
                      value={line.warehouseId === null ? null : String(line.warehouseId)}
                      placeholder={warehouses.length === 0 ? 'No warehouse to choose' : 'Warehouse'}
                      disabled={warehouses.length === 0}
                      searchable
                      /* On Hand belongs to the item AND the warehouse, so changing this makes the
                         number beside it stale. Clearing it back to null shows a dash rather than
                         the previous warehouse's stock while the new figure is fetched. */
                      onChange={(next) => {
                        if (!next) return
                        onChange(line.key, { warehouseId: Number(next), onHandBase: null })
                      }}
                      // (92) a warehouse the reader may not use says so under the cell, which cuts the label's mark
                      error={notYoursNote(warehouses, line.warehouseId) ?? (Boolean(line.error) && line.warehouseId === null)}
                      comboboxProps={{ withinPortal: true }}
                    />
                  )}
                </Table.Td>

                <Table.Td ta="right">
                  {line.onHandBase === null ? (
                    <Text fz="sm" c="dimmed">—</Text>
                  ) : (
                    <Text fz="sm" fw={short ? 700 : 400} c={short ? 'red' : undefined}>
                      {formatNumber(line.onHandBase)}
                    </Text>
                  )}
                </Table.Td>

                <Table.Td data-line-qty={line.key}>
                  {readOnly ? (
                    <Text fz="sm" ta="right">{formatNumber(line.quantity)}</Text>
                  ) : (
                    <NumberInput
                      /* Empty while it is being retyped: a cleared box snapped back to 1 would make
                         the next keystroke append ("7" → "71"). 0 is "nothing yet"; the page refuses to
                         save a line at 0. */
                      value={line.quantity > 0 ? line.quantity : ''}
                      min={1}
                      step={1}
                      allowDecimal={false}
                      thousandSeparator=","
                      onChange={(next) => onChange(line.key, { quantity: numberInputValue(next) ?? 0 })}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          jumpToNextRow(index)
                        }
                      }}
                      error={short}
                    />
                  )}
                </Table.Td>

                {/* (124) A BIVAC Out: the cost of the oldest pieces is the placeholder; a typed cost replaces it for the
                    document (the stock still gives up the real pieces), and clearing the field goes back to it. */}
                {fifo && (
                  <Table.Td data-line-cost={line.key}>
                    {readOnly ? (
                      <>
                        <Text fz="sm" ta="right">{formatNumber(line.unitCost, 2)}</Text>
                        <Text fz="xs" ta="right" c="dimmed">
                          {line.costTyped ? 'typed' : 'first in first out'}
                        </Text>
                      </>
                    ) : (
                      <>
                        <NumberInput
                          aria-label={`Unit cost of line ${index + 1}`}
                          value={line.costTyped ? line.unitCost : ''}
                          placeholder={line.fifoUnitCost != null ? formatNumber(line.fifoUnitCost, 2) : line.itemId === null ? '' : '—'}
                          min={0}
                          decimalScale={2}
                          thousandSeparator=","
                          onChange={(next) => {
                            const typed = numberInputValue(next)
                            onChange(line.key, typed === null ? { costTyped: false } : { costTyped: true, unitCost: typed, costUnknown: false })
                          }}
                        />
                        {line.itemId !== null &&
                          (line.costTyped ? (
                            <Text fz="xs" ta="right" c="dimmed">
                              Typed ·{' '}
                              <Anchor component="button" type="button" fz="xs" onClick={() => onChange(line.key, { costTyped: false })}>
                                Use first in first out
                              </Anchor>
                            </Text>
                          ) : (
                            <Tooltip
                              multiline
                              w={260}
                              withArrow
                              label={
                                line.fifoAvailableBase
                                  ? `First in first out: the oldest pieces in ${warehouseCode(line.warehouseId)} (${formatNumber(line.fifoAvailableBase)} there${line.fifoOldestDate ? `, the oldest from ${formatDateOnly(line.fifoOldestDate.slice(0, 10))}` : ''}). Type a cost to use another one.`
                                  : `No piece left in ${warehouseCode(line.warehouseId)}: this is the newest cost known. The document cannot be posted until the pieces are there.`
                              }
                            >
                              <Text fz="xs" ta="right" c={line.fifoAvailableBase === 0 ? 'red' : 'dimmed'}>
                                {line.fifoAvailableBase === 0 ? `No piece left in ${warehouseCode(line.warehouseId)}` : 'First in first out'}
                              </Text>
                            </Tooltip>
                          ))}
                      </>
                    )}
                  </Table.Td>
                )}

                {showCosts && !fifo && (
                  <Table.Td data-line-cost={line.key}>
                    {readOnly || !costIsEditable ? (
                      <Tooltip
                        label={costHint}
                        // Said in every mode on an Out: a posted Out's cost is still the average, not a typed figure.
                        disabled={costIsEditable}
                        withArrow
                      >
                        <Text fz="sm" ta="right" c={costIsEditable ? undefined : 'dimmed'}>
                          {formatNumber(line.unitCost, 2)}
                        </Text>
                      </Tooltip>
                    ) : (
                      <NumberInput
                        value={line.unitCost}
                        min={0}
                        decimalScale={2}
                        fixedDecimalScale
                        thousandSeparator=","
                        // Parsed, not type-checked: with fixedDecimalScale the value arrives as "2,150.00". (94) A cost
                        // typed (a different figure) is a real one: the line is no longer priced by the server.
                        onChange={(next) => {
                          const unitCost = numberInputValue(next) ?? 0
                          onChange(line.key, unitCost === line.unitCost ? { unitCost } : { unitCost, costUnknown: false })
                        }}
                      />
                    )}
                  </Table.Td>
                )}

                {showCosts && (
                  <Table.Td ta="right">
                    <Text fz="sm" fw={500}>{money(total(line), currencyCode)}</Text>
                    {/* (124) What a typed cost differs by from first in first out, for the whole line. */}
                    {fifo &&
                      (() => {
                        const difference = fifoLineDifference(line)
                        if (difference === null) return null
                        return (
                          <Tooltip label={`Typed ${formatNumber(line.unitCost, 2)}; first in first out ${formatNumber(line.fifoUnitCost, 2)} per unit`} withArrow>
                            <Text fz="xs" c={Math.abs(difference) < 0.005 ? 'dimmed' : 'orange'} data-line-difference={line.key}>
                              difference {difference >= 0 ? '+' : '−'}
                              {formatNumber(Math.abs(difference), 2)}
                            </Text>
                          </Tooltip>
                        )
                      })()}
                  </Table.Td>
                )}

                <Table.Td>
                  {readOnly ? (
                    <Text fz="sm" c="dimmed">{line.notes || '—'}</Text>
                  ) : (
                    <TextInput
                      value={line.notes}
                      placeholder="Optional"
                      maxLength={300}
                      onChange={(event) => onChange(line.key, { notes: event.currentTarget.value })}
                    />
                  )}
                </Table.Td>

                <Table.Td>
                  <Group gap={2} wrap="nowrap" justify="flex-end">
                    {!readOnly && (
                      <Tooltip label="Remove line" withArrow>
                        <ActionIcon variant="subtle" color="red" onClick={() => onRemove(line.key)} aria-label={`Remove line ${index + 1}`}>
                          <IconTrash size={16} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                    {/* The row menu: what can be done with the line beyond editing it. */}
                    <Menu position="bottom-end" withinPortal shadow="md" width={200}>
                      <Menu.Target>
                        <ActionIcon variant="subtle" tabIndex={-1} aria-label={`Actions for line ${index + 1}`}>
                          <IconDotsVertical size={16} />
                        </ActionIcon>
                      </Menu.Target>
                      <Menu.Dropdown>
                        <Menu.Item
                          component="a"
                          href={line.itemId === null ? undefined : `/inventory/items/${line.itemId}`}
                          target="_blank"
                          rel="noopener"
                          leftSection={<IconExternalLink size={14} />}
                          disabled={line.itemId === null}
                        >
                          View item details
                        </Menu.Item>
                        {!readOnly && (
                          <Menu.Item color="red" leftSection={<IconTrash size={14} />} onClick={() => onRemove(line.key)}>
                            Remove line
                          </Menu.Item>
                        )}
                      </Menu.Dropdown>
                    </Menu>
                  </Group>
                </Table.Td>
              </Table.Tr>
            )
          })}

          {lines.length === 0 && (
            <Table.Tr>
              <Table.Td colSpan={columnCount}>
                <Text ta="center" c="dimmed" py="lg">
                  No lines yet. Scan an item above, or add one below.
                </Text>
              </Table.Td>
            </Table.Tr>
          )}

          {/* The row that is also a button. A grid whose only way to grow is a toolbar button above
              it makes people hunt upwards after every line they finish. */}
          {!readOnly && (
            <Table.Tr style={{ cursor: 'pointer' }} onClick={onAdd}>
              <Table.Td colSpan={columnCount}>
                <Text c="dimmed" fz="sm">
                  + Click to add an item…
                </Text>
              </Table.Td>
            </Table.Tr>
          )}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  )
}

/** The item code as a link to Item Definition, in a new tab, with the icon appearing on hover. */
function ItemLink({ itemId, code }: { itemId: number; code: string }) {
  return (
    <Anchor
      component={Link}
      to={`/inventory/items/${itemId}`}
      target="_blank"
      rel="noopener"
      fz="sm"
      fw={500}
      tabIndex={-1}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
    >
      {code}
      <IconExternalLink size={14} className="line-item-link-icon" />
    </Anchor>
  )
}
