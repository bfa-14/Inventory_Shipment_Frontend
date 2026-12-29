import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Center,
  Divider,
  Drawer,
  Group,
  Loader,
  NumberInput,
  Paper,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  Textarea,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core'
import { DateInput } from '../ui/DateInput'
import { useMediaQuery } from '@mantine/hooks'
import { IconCopy, IconDeviceFloppy, IconSend, IconTrash, IconX } from '@tabler/icons-react'
import { ApiError } from '../../api/http'
import {
  ALLOCATION_METHODS,
  chargeStatusColour,
  containerChargesApi,
  type AllocationMethod,
  type ContainerChargeAttachmentDto,
  type ContainerChargeDto,
} from '../../api/logistics/containerCharges'
import { containersApi } from '../../api/logistics/containers'
import { AttachmentsPanel, type AttachmentsSource } from '../attachments/AttachmentsPanel'
import { movementsApi } from '../../api/logistics/movements'
import { currenciesApi } from '../../api/masterdata/currencies'
import { partiesApi } from '../../api/masterdata/parties'
import { warehousesApi } from '../../api/masterdata/warehouses'
import { allocationMethodLabel, chargeTypesApi, type ChargeTypeLookupDto } from '../../api/purchase/chargeTypes'
import { purchaseDocumentsApi } from '../../api/purchase/documents'
import type { CurrencyLookupDto, PartyLookupDto, WarehouseLookupDto } from '../../api/types'
import { useAuth } from '../../auth/useAuth'
import { PERMISSIONS } from '../../navigation'
import { CancelReasonModal } from '../documents/CancelReasonModal'
import { dateLabel, stamp } from '../documents/documentKind'
import { currencyLabel, formatDateOnly, formatMoney, formatNumber, numberInputValue } from '../format'
import { confirm } from '../ui/confirm'
import { notify } from '../ui/notify'
import { ApplyChargeModal } from './ApplyChargeModal'
import { ChargePaymentPanel } from './ChargePaymentPanel'
import { chargePaymentErrors, chargePaymentForm, chargePaymentRequest, ON_ACCOUNT, type ChargePaymentForm } from './chargePayment'
import { postPreviewProblem, postPreviewSentence } from './lateCharges'

interface ChargeDrawerProps {
  chargeId: number | null
  onClose: () => void
  onChanged: () => void
  /**
   * A file of the charge was added, edited or deleted (default onChanged). The container page passes a lighter
   * refresh than its full reload, so the drawer stays open while the page's file counts catch up.
   */
  onDocumentsChanged?: () => void
}

interface Header {
  chargeTypeId: string | null
  method: AllocationMethod
  providerId: string | null
  reference: string
  description: string
  date: string
  currencyId: string | null
  rate: number | null
  amount: number | null
  notes: string
  movementId: string | null
  /** (124) A BIVAC charge: the warehouse its piece is taken from, and whether its cost is typed (else first in first out). */
  bivacWarehouseId: string | null
  bivacTyped: boolean
}

/** (124) The piece a BIVAC draft would take from a warehouse: what the drawer says under its Cost. */
interface BivacPiece {
  warehouseId: number | null
  warehouseCode: string | null
  costBase: number | null
  availableBase: number | null
  oldestDate: string | null
}

const CONTAINERS_ROUTE = '/logistics/containers'
const MOVEMENTS_ROUTE = '/logistics/movements'
const OFFLOADED = 6

function headerOf(dto: ContainerChargeDto): Header {
  return {
    chargeTypeId: String(dto.chargeTypeId),
    method: dto.allocationMethod,
    providerId: dto.providerPartyId === null ? null : String(dto.providerPartyId),
    reference: dto.reference ?? '',
    description: dto.description ?? '',
    date: dto.chargeDate.slice(0, 10),
    currencyId: String(dto.currencyId),
    rate: dto.exchangeRate,
    // A deduction is stored negative (script 102) and typed positive: the server signs it from its type.
    amount: Math.abs(dto.amount),
    notes: dto.notes ?? '',
    movementId: dto.movementId === null ? null : String(dto.movementId),
    bivacWarehouseId: dto.bivacWarehouseId === null ? null : String(dto.bivacWarehouseId),
    bivacTyped: dto.bivacCostTyped,
  }
}

function manualOf(dto: ContainerChargeDto): Record<number, number | null> {
  return Object.fromEntries(dto.allocations.map((a) => [a.containerLineId, Math.abs(a.amountBase)]))
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

/**
 * One container charge, opened from the charges list or the container page.
 *
 * A DRAFT IS A FORM, a posted or cancelled charge is a record: the header fields become text. The
 * allocation table is the point of the drawer — what the charge adds to the cost of every item on
 * the container. With the Manual method the reader types that split, and Save waits until nothing
 * is left to allocate (the server refuses a split that does not add up anyway).
 *
 * THE PROVIDER'S INVOICE IS UPLOADED ONCE FOR THE WHOLE GROUP: the same charge typed for three
 * containers is three drafts, and the file lands on all three containers.
 */
export function ChargeDrawer({ chargeId, onClose, onChanged, onDocumentsChanged }: ChargeDrawerProps) {
  const narrow = useMediaQuery('(max-width: 48em)')

  return (
    <Drawer
      opened={chargeId !== null}
      onClose={onClose}
      position="right"
      size={narrow ? '100%' : 'xl'}
      title={<Text fw={700} fz="lg">Container charge</Text>}
    >
      {chargeId !== null && (
        <ChargeBody
          key={chargeId}
          chargeId={chargeId}
          onClose={onClose}
          onChanged={onChanged}
          onDocumentsChanged={onDocumentsChanged ?? onChanged}
        />
      )}
    </Drawer>
  )
}

function ChargeBody({
  chargeId,
  onClose,
  onChanged,
  onDocumentsChanged,
}: {
  chargeId: number
  onClose: () => void
  onChanged: () => void
  onDocumentsChanged: () => void
}) {
  const { hasPermission } = useAuth()
  const mayEdit = hasPermission(PERMISSIONS.containerChargesCreate)
  const mayPost = hasPermission(PERMISSIONS.containerChargesPost)
  const mayCancel = hasPermission(PERMISSIONS.containerChargesCancel)
  const mayAttach = hasPermission(PERMISSIONS.containerAttachmentsManage)

  const [dto, setDto] = useState<ContainerChargeDto | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [header, setHeader] = useState<Header | null>(null)
  const [manual, setManual] = useState<Record<number, number | null>>({})
  const [payment, setPayment] = useState<ChargePaymentForm>(ON_ACCOUNT)
  const [dirty, setDirty] = useState(false)

  const [chargeTypes, setChargeTypes] = useState<ChargeTypeLookupDto[]>([])
  const [currencies, setCurrencies] = useState<CurrencyLookupDto[]>([])
  const [providers, setProviders] = useState<PartyLookupDto[]>([])
  const [movementOptions, setMovementOptions] = useState<{ value: string; label: string }[]>([])
  // (124) A BIVAC draft: the warehouses its piece may be taken from, and the piece of a warehouse just chosen.
  const [warehouses, setWarehouses] = useState<WarehouseLookupDto[]>([])
  const [pieceRead, setPieceRead] = useState<{ key: string; piece: BivacPiece } | null>(null)

  const [busy, setBusy] = useState<'save' | 'post' | 'cancel' | 'delete' | null>(null)
  const [cancelOpen, setCancelOpen] = useState(false)
  const [copyOpen, setCopyOpen] = useState(false)
  const [rateLoading, setRateLoading] = useState(false)

  const adopt = useCallback((next: ContainerChargeDto) => {
    setDto(next)
    setHeader(headerOf(next))
    setManual(manualOf(next))
    setPayment(chargePaymentForm(next))
    setDirty(false)
  }, [])

  const load = useCallback(async () => {
    try {
      adopt(await containerChargesApi.get(chargeId))
      setLoadError(null)
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : 'The charge could not be loaded.')
    }
  }, [chargeId, adopt])

  useEffect(() => {
    let alive = true
    containerChargesApi
      .get(chargeId)
      .then((next) => alive && adopt(next))
      .catch((err: unknown) => alive && setLoadError(err instanceof ApiError ? err.message : 'The charge could not be loaded.'))
    return () => {
      alive = false
    }
  }, [chargeId, adopt])

  const containerId = dto?.containerId ?? null
  const typeId = dto?.chargeTypeId ?? null
  const providerPartyId = dto?.providerPartyId ?? null
  const currentMovementId = dto?.movementId ?? null
  const currentMovementNo = dto?.movementNo ?? null

  useEffect(() => {
    if (containerId === null || typeId === null) return
    let alive = true
    chargeTypesApi.lookup(true, typeId).then((t) => alive && setChargeTypes(t)).catch(() => {})
    currenciesApi.lookup(true).then((c) => alive && setCurrencies(c)).catch(() => {})
    partiesApi
      .lookup({ partyType: 'Supplier', activeOnly: true, includeId: providerPartyId ?? undefined })
      .then((p) => alive && setProviders(p))
      .catch(() => {})
    movementsApi
      .list({ containerId, pageSize: 100 })
      .then((result) => {
        if (!alive) return
        const rows = result.items
          .filter((m) => m.status !== 4)
          .map((m) => ({ value: String(m.id), label: `${m.movementNo} - ${m.typeName}` }))
        if (currentMovementId !== null && !rows.some((r) => r.value === String(currentMovementId))) {
          rows.unshift({ value: String(currentMovementId), label: currentMovementNo ?? `#${currentMovementId}` })
        }
        setMovementOptions(rows)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [containerId, typeId, providerPartyId, currentMovementId, currentMovementNo])

  const editable = Boolean(dto?.canEdit && mayEdit)

  /* (124) A BIVAC CHARGE takes one piece of its item out of a warehouse, first in first out, and costs what that piece
     cost unless a cost is typed. The draft may change the warehouse and type (or clear) the cost. */
  const isBivacCharge = dto?.isBivacType === true && dto.bivacItemId !== null
  const bivacEditable = editable && isBivacCharge
  const bivacContainerId = dto?.containerId ?? null
  const bivacItem = dto?.bivacItemId ?? null
  const storedBivacWarehouse = dto?.bivacWarehouseId ?? null
  const chosenBivacWarehouse = header?.bivacWarehouseId ?? null

  useEffect(() => {
    if (!bivacEditable || warehouses.length > 0) return
    warehousesApi.lookup(true, undefined, storedBivacWarehouse ?? undefined).then(setWarehouses).catch(() => {})
  }, [bivacEditable, warehouses.length, storedBivacWarehouse])

  // The piece of a warehouse just chosen (not saved yet): asked of the same question Add charge asks.
  const pieceKey = `${bivacContainerId}|${bivacItem}|${chosenBivacWarehouse ?? ''}`
  useEffect(() => {
    if (!bivacEditable || bivacContainerId === null || bivacItem === null) return
    if (chosenBivacWarehouse === null || chosenBivacWarehouse === String(storedBivacWarehouse ?? '')) return
    const controller = new AbortController()
    containerChargesApi
      .bivacOptions(
        { containerIds: [bivacContainerId], containers: [{ containerId: bivacContainerId, warehouseId: Number(chosenBivacWarehouse) }], itemId: bivacItem },
        controller.signal,
      )
      .then((answer) => {
        const piece = answer.containers[0]
        if (piece) {
          setPieceRead({
            key: pieceKey,
            piece: {
              warehouseId: piece.warehouseId,
              warehouseCode: piece.warehouseCode,
              costBase: piece.costBase,
              availableBase: piece.availableBase,
              oldestDate: piece.hasPiece ? piece.oldestDate : null,
            },
          })
        }
      })
      .catch(() => {})
    return () => controller.abort()
  }, [bivacEditable, bivacContainerId, bivacItem, chosenBivacWarehouse, storedBivacWarehouse, pieceKey])

  const bivacPiece: BivacPiece | null = !isBivacCharge || !dto
    ? null
    : chosenBivacWarehouse !== null && chosenBivacWarehouse !== String(storedBivacWarehouse ?? '')
      ? pieceRead?.key === pieceKey
        ? pieceRead.piece
        : null
      : {
          warehouseId: dto.bivacWarehouseId,
          warehouseCode: dto.bivacWarehouseCode,
          costBase: dto.bivacProposedCostBase,
          availableBase: dto.bivacAvailableBase,
          oldestDate: dto.bivacOldestDate,
        }
  const bivacWarehouseOptions = warehouses
    .filter((w) => (w.isActive && w.childCount === 0 && !w.isTransit && w.canUse !== false) || w.id === storedBivacWarehouse)
    .map((w) => ({ value: String(w.id), label: `${w.warehouseCode} - ${w.warehouseName}` }))
  const currency = currencies.find((c) => String(c.id) === header?.currencyId)
  const isBase = currency ? currency.isBaseCurrency : header?.rate === 1
  const baseCode = currencies.find((c) => c.isBaseCurrency)?.currencyCode ?? 'USD'
  const code = currency?.currencyCode ?? dto?.currencyCode ?? baseCode
  const deduction = (dto?.amount ?? 0) < 0 || chargeTypes.find((t) => String(t.id) === header?.chargeTypeId)?.isDeduction === true

  const amountBase = useMemo(() => {
    if (!header || header.amount === null) return null
    const rate = isBase ? 1 : header.rate
    if (!rate || rate <= 0) return null
    return round2(header.amount / rate)
  }, [header, isBase])

  const isManual = header?.method === 'Manual'
  const placed = Object.values(manual).reduce<number>((sum, value) => sum + (value ?? 0), 0)
  const remaining = round2((amountBase ?? 0) - placed)
  const manualComplete = !isManual || Math.abs(remaining) < 0.005

  function patch(next: Partial<Header>) {
    setHeader((current) => (current ? { ...current, ...next } : current))
    setDirty(true)
  }

  async function resolveRate(nextCurrencyId: string | null, date: string) {
    const picked = currencies.find((c) => String(c.id) === nextCurrencyId)
    if (!picked) return
    if (picked.isBaseCurrency) {
      patch({ rate: 1 })
      return
    }
    setRateLoading(true)
    try {
      const answer = await purchaseDocumentsApi.rate(picked.id, 1, date || null)
      patch({ rate: answer.isBaseCurrency ? 1 : answer.rate })
    } catch {
      patch({ rate: null })
    } finally {
      setRateLoading(false)
    }
  }

  function fail(err: unknown, fallback: string) {
    notify.error(err instanceof ApiError ? err.message : fallback)
    if (err instanceof ApiError && err.code === 'CONCURRENCY') void load()
  }

  async function save() {
    if (!dto || !header) return
    // (124) A BIVAC charge at first in first out types no amount: the server sets it from the piece.
    const fifoBivac = isBivacCharge && !header.bivacTyped
    if (!header.chargeTypeId || !header.date || (!fifoBivac && (header.amount === null || header.amount <= 0))) {
      notify.error(
        isBivacCharge
          ? 'Type a cost above zero, or leave Cost empty to charge what the oldest piece cost.'
          : 'Charge type, date and an amount above zero are required.',
      )
      return
    }
    if (!isBase && (header.rate === null || header.rate <= 0)) {
      notify.error('Enter the exchange rate.')
      return
    }
    const paymentProblem = deduction ? undefined : Object.values(chargePaymentErrors(payment, header.providerId !== null))[0]
    if (paymentProblem) {
      notify.error(paymentProblem)
      return
    }
    setBusy('save')
    try {
      const next = await containerChargesApi.update(dto.id, {
        movementId: header.movementId === null ? null : Number(header.movementId),
        chargeTypeId: Number(header.chargeTypeId),
        description: header.description.trim() || null,
        providerPartyId: header.providerId === null ? null : Number(header.providerId),
        reference: header.reference.trim() || null,
        chargeDate: header.date,
        currencyId: header.currencyId === null ? null : Number(header.currencyId),
        rateType: dto.rateType,
        exchangeRate: isBase ? 1 : header.rate,
        // Not used for a BIVAC charge at first in first out (the server takes the piece's cost): any amount above zero.
        amount: fifoBivac ? Math.max(Math.abs(dto.amount), 0.01) : (header.amount ?? 0),
        allocationMethod: header.method,
        notes: header.notes.trim() || null,
        manual: isManual
          ? Object.entries(manual)
              .filter(([, value]) => value !== null && value !== 0)
              .map(([lineId, value]) => ({ containerLineId: Number(lineId), amountBase: value ?? 0 }))
          : [],
        rowVersion: dto.rowVersion,
        ...(isBivacCharge
          ? {
              bivacWarehouseId: header.bivacWarehouseId === null ? null : Number(header.bivacWarehouseId),
              bivacCostTyped: header.bivacTyped,
            }
          : {}),
        ...chargePaymentRequest(deduction ? ON_ACCOUNT : payment),
      })
      adopt(next)
      notify.success('Charge saved.')
      onChanged()
    } catch (err) {
      fail(err, 'The charge could not be saved.')
    } finally {
      setBusy(null)
    }
  }

  async function post() {
    if (!dto) return
    let first =
      dto.containerStatus === OFFLOADED
        ? 'Post this charge? The goods are received: the item costs will be adjusted.'
        : 'Post this charge? It is locked once posted and counts in the item costs.'
    // (118, 124) said before the click (lateCharges.ts): the split of a late charge, the piece a BIVAC charge takes and
    // its cost; a refusal the post would give is said now
    try {
      const previews = await containerChargesApi.postPreview([dto.id])
      const problem = postPreviewProblem(previews)
      if (problem) {
        notify.error(problem)
        return
      }
      const sentence = postPreviewSentence(previews, baseCode)
      if (sentence) first = `Post this charge? ${sentence}`
    } catch {
      // an API without the preview: the usual sentence
    }
    const go = await confirm({
      title: 'Post charge',
      message:
        first
        + (dto.paymentType === 1 && dto.amount > 0
          ? ` Paid cash: a supplier payment to ${dto.providerName ?? 'the provider'} is made and posted with it.`
          : ''),
      confirmLabel: 'Post',
    })
    if (!go) return
    setBusy('post')
    try {
      adopt(await containerChargesApi.post(dto.id, dto.rowVersion))
      notify.success('Charge posted.')
      onChanged()
    } catch (err) {
      fail(err, 'The charge could not be posted.')
    } finally {
      setBusy(null)
    }
  }

  async function cancelCharge(reason: string) {
    if (!dto) return
    setBusy('cancel')
    try {
      adopt(await containerChargesApi.cancel(dto.id, reason, dto.rowVersion))
      setCancelOpen(false)
      notify.success('Charge cancelled.')
      onChanged()
    } catch (err) {
      fail(err, 'The charge could not be cancelled.')
    } finally {
      setBusy(null)
    }
  }

  async function remove() {
    if (!dto) return
    const go = await confirm({
      title: 'Delete draft',
      message: `Delete this ${dto.chargeName} draft on ${dto.containerRef}? This cannot be undone.`,
      confirmLabel: 'Delete',
      danger: true,
    })
    if (!go) return
    setBusy('delete')
    try {
      await containerChargesApi.remove(dto.id)
      notify.success('Draft deleted.')
      onChanged()
      onClose()
    } catch (err) {
      fail(err, 'The draft could not be deleted.')
    } finally {
      setBusy(null)
    }
  }

  /** Every container of the group: an upload goes on all of them. */
  const groupContainerIds = dto ? Array.from(new Set([dto.containerId, ...dto.group.map((g) => g.containerId)])) : []

  if (loadError) return <Alert color="red">{loadError}</Alert>
  if (!dto || !header) {
    return (
      <Center py="xl">
        <Loader />
      </Center>
    )
  }

  const others = dto.group.filter((g) => g.id !== dto.id)

  /* THE CHARGE'S FILES on the shared list: the provider's invoice went to every container of the group, so its edit
     and its delete reach the whole group too (allShared); a charge's file stays with its charge (no movement choice).
     The list is the charge's own read, made again after every upload, edit and delete - so the header being typed
     stays as it is (a file does not touch the charge's row). */
  const documentSource: AttachmentsSource<ContainerChargeAttachmentDto> = {
    list: async () => (await containerChargesApi.get(dto.id)).attachments,
    upload: (file, fields) =>
      containersApi.addAttachment({ file, containerIds: groupContainerIds, chargeId: dto.id, movementId: dto.movementId, ...fields }),
    update: (row, edit) => containersApi.updateAttachment(row.id, true, edit),
    download: (row) => containersApi.downloadAttachment(row.id, row.fileName),
    asksBeforeRemove: true,
    remove: async (row) => {
      const go = await confirm({
        title: 'Delete document',
        message: `Delete ${row.fileName}${others.length > 0 ? ` from all ${formatNumber(others.length + 1)} containers of the group` : ''}? This cannot be undone.`,
        confirmLabel: 'Delete',
        danger: true,
      })
      if (!go) return false
      await containersApi.removeAttachment(row.id, true)
      return true
    },
  }
  const chargeType = chargeTypes.find((t) => String(t.id) === header.chargeTypeId)

  return (
    <Stack gap="md">
      <Group gap="xs" wrap="wrap">
        <Anchor component={Link} to={`${CONTAINERS_ROUTE}/${dto.containerId}`} fw={600}>
          {dto.containerRef}
        </Anchor>
        {dto.containerNo && <Text c="dimmed" fz="sm">{dto.containerNo}</Text>}
        <Badge variant="light" color={chargeStatusColour(dto.status)}>{dto.statusName}</Badge>
        {dto.adjustedAfterOffload && <Badge variant="light" color="orange" size="sm">after receipt</Badge>}
        {!dto.includeInLandedCost && <Badge variant="light" color="gray" size="sm">not in cost</Badge>}
      </Group>

      {others.length > 0 && (
        <Text fz="sm">
          Also on{' '}
          {others.map((g, index) => (
            <span key={g.id}>
              {index > 0 && ', '}
              <Anchor component={Link} to={`${CONTAINERS_ROUTE}/${g.containerId}`} fz="sm">
                {g.containerRef}
              </Anchor>
            </span>
          ))}
        </Text>
      )}

      {dto.status === 3 && dto.cancelReason && (
        <Alert color="red" title={`Cancelled${dto.cancelledByName ? ` by ${dto.cancelledByName}` : ''} on ${stamp(dto.cancelledAtUtc)}`}>
          {dto.cancelReason}
        </Alert>
      )}

      <Paper withBorder radius="lg" p="md">
        {editable ? (
          <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md" verticalSpacing="sm">
            <Stack gap={4}>
              <Select
                label="Charge type"
                withAsterisk
                data={chargeTypes.map((t) => ({ value: String(t.id), label: `${t.chargeCode} - ${t.chargeName}` }))}
                value={header.chargeTypeId}
                onChange={(next) => {
                  const type = chargeTypes.find((t) => String(t.id) === next)
                  patch({ chargeTypeId: next, ...(type ? { method: type.allocationMethod } : {}) })
                }}
                searchable
                allowDeselect={false}
                nothingFoundMessage="No charge type matches"
              />
              {chargeType && (
                <Text fz="xs" c="dimmed">
                  Default: {allocationMethodLabel(chargeType.allocationMethod)} · {chargeType.includeInLandedCost ? 'enters the item cost' : 'not in cost'}
                </Text>
              )}
            </Stack>
            <Select
              label="Allocation method"
              data={ALLOCATION_METHODS.map((m) => ({ value: m, label: allocationMethodLabel(m) }))}
              value={header.method}
              onChange={(next) => next && patch({ method: next as AllocationMethod })}
              allowDeselect={false}
            />
            <Select
              label="Provider"
              placeholder="Who billed it"
              data={providers.map((p) => ({ value: String(p.id), label: `${p.partyCode} - ${p.partyName}` }))}
              value={header.providerId}
              onChange={(next) => patch({ providerId: next })}
              searchable
              clearable
              nothingFoundMessage="No provider matches"
            />
            <TextInput label="Reference" maxLength={100} value={header.reference} onChange={(e) => patch({ reference: e.currentTarget.value })} />
            <DateInput
              label="Date"
              withAsterisk
              valueFormat="DD/MM/YYYY"
              value={header.date || null}
              onChange={(next) => {
                const value = next ? String(next).slice(0, 10) : ''
                patch({ date: value })
                if (value) void resolveRate(header.currencyId, value)
              }}
            />
            <Select
              label="Movement"
              placeholder="None"
              data={movementOptions}
              value={header.movementId}
              onChange={(next) => patch({ movementId: next })}
              searchable
              clearable
            />
            <Select
              label="Currency"
              withAsterisk
              data={currencies.map((c) => ({ value: String(c.id), label: currencyLabel(c) }))}
              value={header.currencyId}
              onChange={(next) => {
                patch({ currencyId: next })
                void resolveRate(next, header.date)
              }}
              searchable
              allowDeselect={false}
              // (124) What a BIVAC piece cost is in the base currency, and so is its charge.
              disabled={bivacEditable}
              description={bivacEditable ? 'A BIVAC charge is in the base currency' : undefined}
            />
            {isBase ? (
              <TextInput label="Exchange rate" value="1 (base currency)" readOnly />
            ) : (
              <NumberInput
                label={`Exchange rate (${code} per 1 ${baseCode})`}
                withAsterisk
                placeholder={rateLoading ? 'Looking up…' : 'Enter a rate'}
                value={header.rate ?? ''}
                min={0}
                decimalScale={6}
                thousandSeparator=","
                onChange={(next) => {
                  const parsed = numberInputValue(next)
                  patch({ rate: parsed !== null && parsed > 0 ? parsed : null })
                }}
                error={header.rate === null && !rateLoading ? 'No rate for this date — enter one.' : undefined}
              />
            )}
            {bivacEditable ? (
              <>
                {/* (124) Where the piece is taken from, and its cost: empty = first in first out (the placeholder is
                    the cost of the oldest piece there), typed = that cost stays whatever the piece cost. */}
                <Stack gap={2}>
                  <Select
                    label="Taken from (warehouse)"
                    placeholder="Choose the warehouse"
                    data={bivacWarehouseOptions}
                    value={header.bivacWarehouseId}
                    onChange={(next) => patch({ bivacWarehouseId: next })}
                    searchable
                    allowDeselect={false}
                    data-bivac-warehouse
                  />
                  {bivacPiece && (
                    <Text fz="xs" c={bivacPiece.warehouseId === null || !bivacPiece.availableBase ? 'red' : 'dimmed'} data-bivac-pieces>
                      {bivacPiece.warehouseId === null
                        ? 'No warehouse to take the piece from: choose one'
                        : bivacPiece.availableBase
                          ? `${formatNumber(bivacPiece.availableBase)} of ${dto.bivacItemCode ?? 'the item'} in ${bivacPiece.warehouseCode ?? 'it'}`
                          : `No piece of ${dto.bivacItemCode ?? 'the item'} left in ${bivacPiece.warehouseCode ?? 'it'}`}
                    </Text>
                  )}
                </Stack>
                <Stack gap={2}>
                  <NumberInput
                    label={`Cost (${baseCode})`}
                    placeholder={bivacPiece?.costBase != null ? formatNumber(bivacPiece.costBase, 2) : 'First in first out'}
                    value={header.bivacTyped ? (header.amount ?? '') : ''}
                    min={0}
                    decimalScale={2}
                    thousandSeparator=","
                    onChange={(next) => {
                      const value = numberInputValue(next)
                      patch(value === null ? { bivacTyped: false } : { bivacTyped: true, amount: value })
                    }}
                    data-bivac-cost
                  />
                  <Text fz="xs" c="dimmed" data-bivac-cost-note>
                    {header.bivacTyped
                      ? bivacPiece?.costBase != null && header.amount !== null
                        ? `Typed · first in first out ${formatNumber(bivacPiece.costBase, 2)} (${header.amount - bivacPiece.costBase >= 0 ? '+' : ''}${formatNumber(header.amount - bivacPiece.costBase, 2)}). Clear it to charge what the piece cost.`
                        : 'Typed. Clear it to charge what the piece cost.'
                      : bivacPiece?.oldestDate
                        ? `First in first out: the oldest piece, ${formatNumber(bivacPiece.costBase, 2)} (${formatDateOnly(bivacPiece.oldestDate.slice(0, 10))}). Set again when the charge is posted.`
                        : 'First in first out: the cost of the oldest piece when the charge is posted.'}
                  </Text>
                </Stack>
              </>
            ) : (
              <NumberInput
                label={chargeType?.isDeduction ? `Amount deducted (${code})` : `Amount (${code})`}
                withAsterisk
                value={header.amount ?? ''}
                min={0}
                decimalScale={2}
                fixedDecimalScale
                thousandSeparator=","
                onChange={(next) => patch({ amount: numberInputValue(next) })}
                description={`= ${amountBase === null ? '—' : formatMoney(amountBase, baseCode)}`}
              />
            )}
            <TextInput label="Description" maxLength={200} value={header.description} onChange={(e) => patch({ description: e.currentTarget.value })} />
            <Textarea
              label="Notes"
              autosize
              minRows={2}
              maxLength={500}
              value={header.notes}
              onChange={(e) => patch({ notes: e.currentTarget.value })}
              style={{ gridColumn: '1 / -1' }}
            />
          </SimpleGrid>
        ) : (
          <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="md" verticalSpacing="xs">
            <Field label="Charge type" value={`${dto.chargeCode} - ${dto.chargeName}`} />
            <Field label="Allocation method" value={allocationMethodLabel(dto.allocationMethod)} />
            <Field label="Provider" value={dto.providerName} />
            <Field label="Reference" value={dto.reference} />
            <Field label="Date" value={dateLabel(dto.chargeDate)} />
            <Field
              label="Movement"
              value={
                dto.movementId ? (
                  hasPermission(PERMISSIONS.movementsView) ? (
                    <Anchor component={Link} to={`${MOVEMENTS_ROUTE}/${dto.movementId}`} fz="sm">
                      {dto.movementNo ?? `#${dto.movementId}`}
                    </Anchor>
                  ) : (
                    dto.movementNo ?? `#${dto.movementId}`
                  )
                ) : null
              }
            />
            {dto.bivacItemId !== null && (
              <Field label="BIVAC item" value={`${dto.bivacItemCode ?? ''} - ${dto.bivacItemName ?? ''}`} />
            )}
            {dto.bivacItemId !== null && (
              <Field
                label="BIVAC Out"
                value={
                  dto.bivacOutDocumentId ? (
                    hasPermission(PERMISSIONS.bivacOutView) ? (
                      <Anchor component={Link} to={`/inventory/bivac-out/${dto.bivacOutDocumentId}`} fz="sm">
                        {dto.bivacOutNumber ?? `#${dto.bivacOutDocumentId}`}
                        {dto.bivacOutStatus === 3 ? ' (cancelled)' : ''}
                      </Anchor>
                    ) : (
                      `${dto.bivacOutNumber ?? `#${dto.bivacOutDocumentId}`}${dto.bivacOutStatus === 3 ? ' (cancelled)' : ''}`
                    )
                  ) : (
                    'Posted with the charge: 1 pc, the oldest in its warehouse'
                  )
                }
              />
            )}
            {/* (124) Where the piece comes from, what it cost first in first out, and what a typed cost differs by. */}
            {isBivacCharge && (
              <Field
                label="Taken from"
                value={dto.bivacWarehouseCode ? `${dto.bivacWarehouseCode} - ${dto.bivacWarehouseName ?? ''}` : 'No warehouse'}
              />
            )}
            {isBivacCharge && (
              <Field
                label="Cost"
                value={
                  dto.bivacCostTyped
                    ? dto.bivacFifoCostBase !== null
                      ? `Typed · first in first out ${formatNumber(dto.bivacFifoCostBase, 2)} (difference ${dto.amountBase - dto.bivacFifoCostBase >= 0 ? '+' : ''}${formatNumber(dto.amountBase - dto.bivacFifoCostBase, 2)})`
                      : 'Typed'
                    : 'First in first out: what the piece cost'
                }
              />
            )}
            <Field label={dto.amount < 0 ? 'Amount (deduction)' : 'Amount'} value={formatMoney(dto.amount, dto.currencyCode)} />
            <Field label={`Amount (${baseCode})`} value={formatNumber(dto.amountBase, 2)} />
            <Field label="Exchange rate" value={formatNumber(dto.exchangeRate, 6)} />
            <Field label="Description" value={dto.description} />
            <Field label="Notes" value={dto.notes} />
            <Field label="Posted" value={dto.postedAtUtc ? `${stamp(dto.postedAtUtc)}${dto.postedByName ? ` by ${dto.postedByName}` : ''}` : null} />
          </SimpleGrid>
        )}
      </Paper>

      <ChargePaymentPanel
        value={payment}
        onChange={(next) => {
          setPayment((prev) => ({ ...prev, ...next }))
          setDirty(true)
        }}
        currencyId={header?.currencyId ? Number(header.currencyId) : dto.currencyId}
        currencyCode={code}
        disabled={!editable}
        deduction={deduction}
        cashPayment={dto.cashPaymentId !== null ? { id: dto.cashPaymentId, number: dto.cashPaymentNumber } : null}
      />

      <div>
        <Group justify="space-between" mb={4} wrap="wrap">
          <Title order={5}>Allocation over the items</Title>
          {isManual && editable && (
            <Badge variant="light" color={manualComplete ? 'green' : 'red'}>
              Remaining to allocate: {formatNumber(remaining, 2)} {baseCode}
            </Badge>
          )}
        </Group>
        {dirty && !isManual && (
          <Text fz="xs" c="dimmed" mb={4}>
            The figures below are as saved; they are recomputed on Save.
          </Text>
        )}
        <Table.ScrollContainer minWidth={560}>
          <Table striped verticalSpacing={4} fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th w={40}>#</Table.Th>
                <Table.Th>Item</Table.Th>
                <Table.Th ta="right">Quantity</Table.Th>
                <Table.Th ta="right">Basis</Table.Th>
                <Table.Th ta="right" w={isManual && editable ? 150 : undefined}>Amount ({baseCode})</Table.Th>
                <Table.Th ta="right">Per unit</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {dto.allocations.length === 0 && (
                <Table.Tr>
                  <Table.Td colSpan={6}>
                    <Text fz="sm" c="dimmed">Nothing loaded on the container yet.</Text>
                  </Table.Td>
                </Table.Tr>
              )}
              {dto.allocations.map((a) => (
                <Table.Tr key={a.containerLineId}>
                  <Table.Td>{a.lineNumber}</Table.Td>
                  <Table.Td>
                    <Text fz="sm" fw={500}>{a.itemCode}</Text>
                    <Text fz="xs" c="dimmed" lineClamp={1}>{a.itemName}</Text>
                  </Table.Td>
                  <Table.Td ta="right">{formatNumber(a.quantityBase)}</Table.Td>
                  <Table.Td ta="right">{a.basis === null ? '—' : formatNumber(a.basis, 2)}</Table.Td>
                  <Table.Td ta="right">
                    {isManual && editable ? (
                      <NumberInput
                        size="xs"
                        value={manual[a.containerLineId] ?? ''}
                        min={0}
                        decimalScale={2}
                        thousandSeparator=","
                        onChange={(next) => {
                          setManual((current) => ({ ...current, [a.containerLineId]: numberInputValue(next) }))
                          setDirty(true)
                        }}
                        aria-label={`Amount for line ${a.lineNumber}`}
                      />
                    ) : (
                      formatNumber(a.amountBase, 2)
                    )}
                  </Table.Td>
                  <Table.Td ta="right">
                    {isManual && editable
                      ? a.quantityBase > 0
                        ? formatNumber((manual[a.containerLineId] ?? 0) / a.quantityBase, 4)
                        : '—'
                      : a.perUnitBase === null
                        ? '—'
                        : formatNumber(a.perUnitBase, 4)}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      </div>

      <div>
        <Title order={5} mb={4}>Documents</Title>
        {mayAttach && dto.status === 3 ? (
          <Text fz="xs" c="dimmed" mb={4}>
            This charge is cancelled: no new document can be added.
          </Text>
        ) : others.length > 0 && mayAttach ? (
          <Text fz="xs" c="dimmed" mb={4}>
            An upload goes on every container of the group ({formatNumber(others.length + 1)} containers).
          </Text>
        ) : null}
        <AttachmentsPanel
          card={false}
          layout="cards"
          documentKind="CONTAINER"
          source={documentSource}
          reloadKey={dto.id}
          // No new file on a cancelled charge; what it has can still be read, retyped, edited and removed.
          canAdd={mayAttach && dto.status !== 3}
          canEdit={mayAttach}
          canRemove={mayAttach}
          filing={{
            containerIds: groupContainerIds,
            otherContainers: [],
            movementOptions: [],
            fixedText:
              groupContainerIds.length > 1
                ? `Filed under this charge on ${formatNumber(groupContainerIds.length)} containers.`
                : `Filed under this charge on ${dto.containerRef}.`,
          }}
          emptyText="No document yet — the provider's invoice belongs here."
          onChanged={onDocumentsChanged}
        />
      </div>

      <Divider />

      <Group justify="flex-end" gap="xs" wrap="wrap">
        {dto.canCopy && mayEdit && (
          <Tooltip label="Save your changes first" disabled={!dirty} withArrow>
            <Button
              variant="light"
              leftSection={<IconCopy size={16} />}
              disabled={dirty || busy !== null}
              onClick={() => setCopyOpen(true)}
              data-apply-charge
            >
              Apply to other containers…
            </Button>
          </Tooltip>
        )}
        {dto.canDelete && mayEdit && (
          <Button color="red" variant="light" leftSection={<IconTrash size={16} />} loading={busy === 'delete'} disabled={busy !== null && busy !== 'delete'} onClick={() => void remove()}>
            Delete
          </Button>
        )}
        {dto.canCancel && mayCancel && (
          <Button color="red" variant="light" leftSection={<IconX size={16} />} disabled={busy !== null} onClick={() => setCancelOpen(true)}>
            Cancel charge
          </Button>
        )}
        {editable && (
          <Tooltip label="The manual split must use the whole amount" disabled={manualComplete} withArrow>
            <Button
              variant="default"
              leftSection={<IconDeviceFloppy size={16} />}
              loading={busy === 'save'}
              disabled={!dirty || !manualComplete || (busy !== null && busy !== 'save')}
              onClick={() => void save()}
            >
              Save
            </Button>
          </Tooltip>
        )}
        {dto.canPost && mayPost && (
          <Tooltip label="Save your changes first" disabled={!dirty} withArrow>
            <Button
              leftSection={<IconSend size={16} />}
              loading={busy === 'post'}
              disabled={dirty || (busy !== null && busy !== 'post')}
              onClick={() => void post()}
            >
              Post
            </Button>
          </Tooltip>
        )}
      </Group>

      {copyOpen && (
        <ApplyChargeModal
          charge={dto}
          onClose={() => setCopyOpen(false)}
          onCopied={() => {
            setCopyOpen(false)
            // The group now lists the new containers.
            void load()
            onChanged()
          }}
        />
      )}

      <CancelReasonModal
        opened={cancelOpen}
        onClose={() => setCancelOpen(false)}
        documentLabel={`${dto.chargeName} on ${dto.containerRef}`}
        busy={busy === 'cancel'}
        confirmLabel="Cancel charge"
        description={
          dto.containerStatus === OFFLOADED
            ? 'The goods are already received: the item costs will be adjusted back. The charge stays as a record. It cannot be undone.'
            : 'The charge stops counting in the item costs and stays as a record. It cannot be undone.'
        }
        onConfirm={(reason) => void cancelCharge(reason)}
      />
    </Stack>
  )
}

function Field({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <Text fz="xs" c="dimmed">{label}</Text>
      <Text fz="sm" component="div">{value === null || value === undefined || value === '' ? '—' : value}</Text>
    </div>
  )
}
