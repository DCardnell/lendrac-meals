'use server'

import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { Prisma, HouseholdMember } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { requireHouseholdAuth } from '@/lib/auth'
import { SupermarketId, AISLE_ORDER } from '@/lib/uk-catalog'

export type ActionResult<T = void> =
  | { ok: true; data?: T }
  | { ok: false; error: string }

class ActionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ActionError'
  }
}

const MEMBER_COLORS = [
  '#00f3ff', // Neon Cyan
  '#ff9900', // LCARS Orange
  '#ff00ff', // Neon Pink
  '#00ff9d', // Neon Green
  '#9999ff', // LCARS Blue
  '#ffdf00', // Gold
]

const MAX_HOUSEHOLD_MEMBERS = 20

const idSchema = z.string().trim().min(1, 'Invalid identifier').max(64, 'Identifier too long')
const memberNameSchema = z
  .string()
  .trim()
  .min(1, 'Name cannot be empty')
  .max(32, 'Name must be 32 characters or fewer')
  .refine((val) => !/[\x00-\x1F\x7F]/.test(val), 'Name contains invalid control characters')
const voteChoiceSchema = z.enum(['YES', 'NOT_THIS_WEEK', 'NO'])
const plannedDaySchema = z.enum(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'])
const mealCategorySchema = z.enum([
  'Comfort & Classics',
  'Quick & Midweek',
  'Fakeaway',
  'Traybake & One-Pot',
  'Healthy & Fresh',
  'Veggie & Plant',
])
const stapleStatusSchema = z.enum(['OUT', 'LOW', 'NEEDED', 'IN_STOCK'])
const supermarketIdSchema = z.enum([
  'aldi',
  'lidl',
  'asda',
  'tesco',
  'sainsburys',
  'morrisons',
  'waitrose',
  'ocado',
])
const aisleSchema = z.enum(AISLE_ORDER, {
  errorMap: () => ({ message: 'Invalid aisle selection' }),
})
const batchSizeSchema = z
  .number()
  .finite('Batch size must be a valid number')
  .int('Batch size must be a whole number')
  .min(10, 'Batch size must be at least 10')
  .max(100, 'Batch size cannot exceed 100')
const portionScaleSchema = z
  .number()
  .finite('Portion scale must be a valid number')
  .min(0.5, 'Portion scale must be at least 0.5')
  .max(4.0, 'Portion scale cannot exceed 4.0')
const quantityPacksSchema = z
  .number()
  .finite('Quantity must be a valid number')
  .int('Quantity must be a whole number')
  .positive('Quantity must be positive')
  .max(99, 'Quantity cannot exceed 99')
const packsDeltaSchema = z
  .number()
  .finite('Pack adjustment must be a valid number')
  .int('Pack adjustment must be a whole number')
  .min(-50)
  .max(50)

const createCustomMealSchema = z.object({
  title: z.string().trim().min(1, 'Meal title is required').max(120, 'Meal title is too long'),
  description: z
    .string()
    .trim()
    .max(500, 'Description is too long')
    .transform((v) => v || 'Custom household recipe'),
  cuisine: z
    .string()
    .trim()
    .max(60, 'Cuisine is too long')
    .transform((v) => v || 'British'),
  category: mealCategorySchema,
  prepMinutes: z.number().finite().int().min(0).max(480),
  cookMinutes: z.number().finite().int().min(0).max(1440),
  emoji: z
    .string()
    .trim()
    .max(16)
    .transform((v) => v || '🍲'),
  ingredientProductIds: z
    .array(
      z.object({
        productId: idSchema,
        quantity: z.number().finite().positive().max(100000),
        displayQuantity: z.string().trim().min(1).max(64),
      })
    )
    .max(50, 'Too many ingredients (max 50)'),
})

const addCustomStapleSchema = z.object({
  name: z.string().trim().min(1, 'Staple name is required').max(100, 'Staple name is too long'),
  aisle: aisleSchema,
  productId: z
    .string()
    .trim()
    .max(64)
    .optional()
    .transform((v) => (v ? v : undefined)),
  quantityPacks: quantityPacksSchema,
  autoNeedWeekly: z.boolean(),
})

const updateSupermarketPreferencesSchema = z.object({
  activeSupermarkets: z
    .array(supermarketIdSchema)
    .min(1, 'Select at least one supermarket')
    .max(8)
    .transform((arr) => Array.from(new Set(arr))),
  hasTescoClubcard: z.boolean(),
  hasSainsburysNectar: z.boolean(),
  hasMorrisonsMore: z.boolean(),
  hasLidlPlus: z.boolean(),
  splitShopMinSavingsGbp: z.number().finite().min(0).max(500),
})

function parseInput<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value)
  if (!result.success) {
    const firstIssue = result.error.issues[0]
    throw new ActionError(firstIssue?.message || 'Invalid input')
  }
  return result.data
}

async function runHouseholdAction<T = void>(
  fn: (remoteUser: string) => Promise<T>
): Promise<ActionResult<T>> {
  const auth = requireHouseholdAuth()
  if (!auth.authorized || !auth.remoteUser) {
    return {
      ok: false,
      error: auth.error || 'Unauthorized: household access required.',
    }
  }

  try {
    const data = await fn(auth.remoteUser)
    return data === undefined ? { ok: true } : { ok: true, data }
  } catch (err) {
    if (err instanceof ActionError) {
      return { ok: false, error: err.message }
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === 'P2025') {
        return { ok: false, error: 'Record not found — please refresh and try again.' }
      }
      if (err.code === 'P2003') {
        return { ok: false, error: 'Referenced meal or product does not exist.' }
      }
      if (err.code === 'P2002') {
        return { ok: false, error: 'A record with that name already exists.' }
      }
    }
    console.error('[lendrac-meals] Unexpected server action error:', err)
    return {
      ok: false,
      error: 'An unexpected error occurred while saving. Please try again.',
    }
  }
}

async function getOrCreateMemberInternal(
  tx: Prisma.TransactionClient,
  cleanName: string
): Promise<HouseholdMember> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(8842105)`

  const existing = await tx.householdMember.findFirst({
    where: {
      name: {
        equals: cleanName,
        mode: 'insensitive',
      },
    },
  })

  if (existing) {
    return existing
  }

  const count = await tx.householdMember.count()
  if (count >= MAX_HOUSEHOLD_MEMBERS) {
    throw new ActionError(`Maximum of ${MAX_HOUSEHOLD_MEMBERS} household members reached.`)
  }

  const color = MEMBER_COLORS[count % MEMBER_COLORS.length]

  return tx.householdMember.create({
    data: {
      name: cleanName,
      color,
    },
  })
}

export async function getOrCreateMember(rawName: string): Promise<ActionResult<HouseholdMember>> {
  return runHouseholdAction(async () => {
    const cleanName = parseInput(memberNameSchema, rawName)
    const member = await prisma.$transaction((tx) => getOrCreateMemberInternal(tx, cleanName))
    revalidatePath('/')
    return member
  })
}

export async function castMealVote(
  mealId: string,
  memberName: string,
  choice: 'YES' | 'NOT_THIS_WEEK' | 'NO'
): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const validMealId = parseInput(idSchema, mealId)
    const validMemberName = parseInput(memberNameSchema, memberName)
    const validChoice = parseInput(voteChoiceSchema, choice)

    await prisma.$transaction(async (tx) => {
      const member = await getOrCreateMemberInternal(tx, validMemberName)

      await tx.mealVote.upsert({
        where: {
          mealId_memberId: {
            mealId: validMealId,
            memberId: member.id,
          },
        },
        update: {
          choice: validChoice,
          memberName: member.name,
        },
        create: {
          mealId: validMealId,
          memberId: member.id,
          memberName: member.name,
          choice: validChoice,
        },
      })
    })

    revalidatePath('/')
  })
}

export async function clearMemberVote(mealId: string, memberName: string): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const validMealId = parseInput(idSchema, mealId)
    const validMemberName = parseInput(memberNameSchema, memberName)

    const member = await prisma.householdMember.findFirst({
      where: { name: { equals: validMemberName, mode: 'insensitive' } },
    })
    if (!member) return

    await prisma.mealVote.deleteMany({
      where: {
        mealId: validMealId,
        memberId: member.id,
      },
    })

    revalidatePath('/')
  })
}

export async function randomizeWeeklyVotingDeck(
  batchSize = 30,
  clearCurrentWeekVotes = false
): Promise<ActionResult> {
  return runHouseholdAction(async (remoteUser) => {
    const safeBatchSize = parseInput(batchSizeSchema, batchSize)
    const validClearVotes = parseInput(z.boolean(), clearCurrentWeekVotes)

    console.info(
      `[lendrac-meals] randomizeWeeklyVotingDeck invoked by "${remoteUser}" (batchSize=${safeBatchSize}, clearVotes=${validClearVotes})`
    )

    await prisma.$transaction(async (tx) => {
      if (validClearVotes) {
        await tx.mealVote.deleteMany({})
      }

      const allMeals = await tx.meal.findMany({
        select: { id: true, selectedForWeek: true },
      })

      await tx.meal.updateMany({
        where: { selectedForWeek: false },
        data: { inCurrentDeck: false },
      })

      const unselectedIds = allMeals.filter((m) => !m.selectedForWeek).map((m) => m.id)
      for (let i = unselectedIds.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[unselectedIds[i], unselectedIds[j]] = [unselectedIds[j], unselectedIds[i]]
      }

      const chosenIds = unselectedIds.slice(0, safeBatchSize)
      if (chosenIds.length > 0) {
        await tx.meal.updateMany({
          where: {
            OR: [{ id: { in: chosenIds } }, { selectedForWeek: true }],
          },
          data: { inCurrentDeck: true },
        })
      }

      await tx.householdSettings.upsert({
        where: { id: 'default' },
        update: {
          currentDeckBatchSize: safeBatchSize,
          currentDeckSeed: { increment: 1 },
        },
        create: {
          id: 'default',
          currentDeckBatchSize: safeBatchSize,
          currentDeckSeed: 2,
        },
      })
    })

    revalidatePath('/')
  })
}

export async function toggleMealSelectedForWeek(
  mealId: string,
  selected: boolean,
  plannedDay?: string | null
): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const validMealId = parseInput(idSchema, mealId)
    const validSelected = parseInput(z.boolean(), selected)
    const validPlannedDay = parseInput(plannedDaySchema.nullable().optional(), plannedDay)

    await prisma.$transaction(async (tx) => {
      await tx.meal.update({
        where: { id: validMealId },
        data: {
          selectedForWeek: validSelected,
          inCurrentDeck: validSelected ? true : undefined,
          plannedDay: validSelected ? validPlannedDay ?? null : null,
        },
      })

      await rebuildShoppingListInternal(tx)
    })

    revalidatePath('/')
  })
}

export async function updateMealSchedule(
  mealId: string,
  plannedDay: string | null,
  portionScale: number
): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const validMealId = parseInput(idSchema, mealId)
    const validPlannedDay = parseInput(plannedDaySchema.nullable(), plannedDay)
    const validScale = parseInput(portionScaleSchema, portionScale)

    await prisma.$transaction(async (tx) => {
      await tx.meal.update({
        where: { id: validMealId },
        data: {
          plannedDay: validPlannedDay,
          portionScale: validScale,
        },
      })

      await rebuildShoppingListInternal(tx)
    })

    revalidatePath('/')
  })
}

export async function createCustomHouseholdMeal(input: {
  title: string
  description: string
  cuisine: string
  category: string
  prepMinutes: number
  cookMinutes: number
  emoji: string
  ingredientProductIds: { productId: string; quantity: number; displayQuantity: string }[]
}): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const valid = parseInput(createCustomMealSchema, input)

    const dedupedIngredients: typeof valid.ingredientProductIds = []
    const seenProductIds = new Set<string>()
    for (const ing of valid.ingredientProductIds) {
      if (!seenProductIds.has(ing.productId)) {
        seenProductIds.add(ing.productId)
        dedupedIngredients.push(ing)
      }
    }

    const slugBase =
      valid.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'custom-meal'
    const slug = `${slugBase}-${randomUUID().slice(0, 8)}`

    await prisma.$transaction(async (tx) => {
      if (dedupedIngredients.length > 0) {
        const productIds = dedupedIngredients.map((i) => i.productId)
        const existingProducts = await tx.canonicalProduct.findMany({
          where: { id: { in: productIds } },
          select: { id: true },
        })
        if (existingProducts.length !== productIds.length) {
          throw new ActionError('One or more selected ingredients do not exist in the product catalog.')
        }
      }

      await tx.meal.create({
        data: {
          slug,
          title: valid.title,
          description: valid.description,
          cuisine: valid.cuisine,
          category: valid.category,
          prepMinutes: valid.prepMinutes,
          cookMinutes: valid.cookMinutes,
          emoji: valid.emoji,
          tags: JSON.stringify(['Custom Family Recipe']),
          inCurrentDeck: true,
          selectedForWeek: true,
          isCustom: true,
          ingredients: {
            create: dedupedIngredients.map((ing) => ({
              productId: ing.productId,
              quantity: ing.quantity,
              displayQuantity: ing.displayQuantity,
              isPantry: false,
            })),
          },
        },
      })

      await rebuildShoppingListInternal(tx)
    })

    revalidatePath('/')
  })
}

export async function updateStapleStatus(
  stapleId: string,
  status: 'OUT' | 'LOW' | 'NEEDED' | 'IN_STOCK',
  quantityPacks?: number
): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const validStapleId = parseInput(idSchema, stapleId)
    const validStatus = parseInput(stapleStatusSchema, status)
    const validQty = parseInput(quantityPacksSchema.optional(), quantityPacks)

    await prisma.$transaction(async (tx) => {
      await tx.stapleItem.update({
        where: { id: validStapleId },
        data: {
          status: validStatus,
          quantityPacks: validQty !== undefined ? validQty : undefined,
        },
      })

      await rebuildShoppingListInternal(tx)
    })

    revalidatePath('/')
  })
}

export async function toggleStapleAutoWeekly(
  stapleId: string,
  autoNeedWeekly: boolean
): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const validStapleId = parseInput(idSchema, stapleId)
    const validAutoWeekly = parseInput(z.boolean(), autoNeedWeekly)

    await prisma.stapleItem.update({
      where: { id: validStapleId },
      data: { autoNeedWeekly: validAutoWeekly },
    })

    revalidatePath('/')
  })
}

export async function addCustomStaple(input: {
  name: string
  aisle: string
  productId?: string
  quantityPacks: number
  autoNeedWeekly: boolean
}): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const valid = parseInput(addCustomStapleSchema, input)

    await prisma.$transaction(async (tx) => {
      if (valid.productId) {
        const prod = await tx.canonicalProduct.findUnique({
          where: { id: valid.productId },
          select: { id: true },
        })
        if (!prod) {
          throw new ActionError('Selected UK price product does not exist.')
        }
      }

      await tx.stapleItem.upsert({
        where: { name: valid.name },
        update: {
          aisle: valid.aisle,
          productId: valid.productId ?? null,
          quantityPacks: valid.quantityPacks,
          status: 'NEEDED',
          autoNeedWeekly: valid.autoNeedWeekly,
        },
        create: {
          name: valid.name,
          aisle: valid.aisle,
          productId: valid.productId ?? null,
          quantityPacks: valid.quantityPacks,
          status: 'NEEDED',
          autoNeedWeekly: valid.autoNeedWeekly,
        },
      })

      await rebuildShoppingListInternal(tx)
    })

    revalidatePath('/')
  })
}

export async function resetWeeklyStaplesToDefault(): Promise<ActionResult> {
  return runHouseholdAction(async (remoteUser) => {
    console.info(`[lendrac-meals] resetWeeklyStaplesToDefault invoked by "${remoteUser}"`)

    await prisma.$transaction(async (tx) => {
      await tx.stapleItem.updateMany({
        where: { autoNeedWeekly: true },
        data: { status: 'NEEDED' },
      })
      await rebuildShoppingListInternal(tx)
    })

    revalidatePath('/')
  })
}

async function rebuildShoppingListInternal(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(8842104)`

  const existingNonManualItems = await tx.shoppingItem.findMany({
    where: {
      sourceType: { not: 'MANUAL' },
    },
    orderBy: { createdAt: 'asc' },
  })

  const getMatchKey = (productId: string | null, name: string) =>
    productId ? `prod:${productId}` : `name:${name.toLowerCase()}`

  const existingByKey = new Map<string, (typeof existingNonManualItems)[number]>()
  const duplicateIdsToDelete: string[] = []
  for (const item of existingNonManualItems) {
    const key = getMatchKey(item.productId, item.name)
    if (existingByKey.has(key)) {
      duplicateIdsToDelete.push(item.id)
    } else {
      existingByKey.set(key, item)
    }
  }

  // Fetch selected meals deterministically so sourceNotes stays stable across rebuilds
  const selectedMeals = await tx.meal.findMany({
    where: { selectedForWeek: true },
    orderBy: { id: 'asc' },
    include: {
      ingredients: {
        orderBy: { id: 'asc' },
        include: { product: true },
      },
    },
  })

  // Fetch needed staples (OUT, LOW, or NEEDED) deterministically
  const neededStaples = await tx.stapleItem.findMany({
    where: {
      status: { in: ['OUT', 'LOW', 'NEEDED'] },
    },
    orderBy: { id: 'asc' },
    include: { product: true },
  })

  interface AggregatedEntry {
    productId: string | null
    name: string
    aisle: string
    defaultUnit: string
    packSize: number
    packLabel: string
    totalQuantity: number
    extraPacksFromStaples: number
    sources: string[]
    sourceTypes: Set<string>
    allPantry: boolean
  }

  const aggMap = new Map<string, AggregatedEntry>()

  for (const meal of selectedMeals) {
    const scale = meal.portionScale || 1.0
    const scaleSuffix = scale !== 1 ? ` (${scale}x)` : ''
    for (const ing of meal.ingredients) {
      const prod = ing.product
      const key = prod.id
      const scaledQty = Math.round(ing.quantity * scale * 10) / 10
      const sourceLabel = `${meal.title} (${ing.displayQuantity})${scaleSuffix}`
      const existing = aggMap.get(key)

      if (existing) {
        existing.totalQuantity += scaledQty
        if (!existing.sources.includes(sourceLabel)) {
          existing.sources.push(sourceLabel)
        }
        existing.sourceTypes.add('MEAL')
        if (!ing.isPantry) existing.allPantry = false
      } else {
        aggMap.set(key, {
          productId: prod.id,
          name: prod.name,
          aisle: prod.aisle,
          defaultUnit: prod.defaultUnit,
          packSize: prod.packSize,
          packLabel: prod.packLabel,
          totalQuantity: scaledQty,
          extraPacksFromStaples: 0,
          sources: [sourceLabel],
          sourceTypes: new Set(['MEAL']),
          allPantry: ing.isPantry,
        })
      }
    }
  }

  for (const staple of neededStaples) {
    const statusLabel =
      staple.status === 'OUT'
        ? 'Ran Out 🔴'
        : staple.status === 'LOW'
        ? 'Running Low 🟡'
        : 'Weekly Staple'
    const stapleSource = `${statusLabel} (${staple.quantityPacks}x)`

    if (staple.productId && staple.product) {
      const prod = staple.product
      const key = prod.id
      const existing = aggMap.get(key)
      if (existing) {
        existing.extraPacksFromStaples += staple.quantityPacks
        existing.sources.push(stapleSource)
        existing.sourceTypes.add('STAPLE')
        existing.allPantry = false
      } else {
        aggMap.set(key, {
          productId: prod.id,
          name: prod.name,
          aisle: prod.aisle,
          defaultUnit: prod.defaultUnit,
          packSize: prod.packSize,
          packLabel: prod.packLabel,
          totalQuantity: 0,
          extraPacksFromStaples: staple.quantityPacks,
          sources: [stapleSource],
          sourceTypes: new Set(['STAPLE']),
          allPantry: false,
        })
      }
    } else {
      const key = `staple:${staple.name.toLowerCase()}`
      const existing = aggMap.get(key)
      if (existing) {
        existing.extraPacksFromStaples += staple.quantityPacks
        existing.sources.push(stapleSource)
        existing.sourceTypes.add('STAPLE')
        existing.allPantry = false
      } else {
        aggMap.set(key, {
          productId: null,
          name: staple.name,
          aisle: staple.aisle,
          defaultUnit: 'pack',
          packSize: 1,
          packLabel: 'pack',
          totalQuantity: 0,
          extraPacksFromStaples: staple.quantityPacks,
          sources: [stapleSource],
          sourceTypes: new Set(['STAPLE']),
          allPantry: false,
        })
      }
    }
  }

  const matchedExistingIds = new Set<string>()
  const itemsToUpdate: {
    id: string
    data: {
      name: string
      aisle: string
      productId: string | null
      totalQuantity: number
      packsNeeded: number
      unitLabel: string
      sourceNotes: string
      sourceType: string
      checked: boolean
      haveInCupboard: boolean
    }
  }[] = []
  const itemsToCreate: {
    name: string
    aisle: string
    productId: string | null
    totalQuantity: number
    packsNeeded: number
    unitLabel: string
    sourceNotes: string
    sourceType: string
    checked: boolean
    haveInCupboard: boolean
  }[] = []

  for (const entry of aggMap.values()) {
    const roundedQty = Math.round(entry.totalQuantity * 10) / 10
    const mealPacks =
      roundedQty > 0 && entry.packSize > 0 ? Math.ceil(roundedQty / entry.packSize) : 0
    const computedPacks = Math.max(1, Math.round(mealPacks + entry.extraPacksFromStaples))
    const computedTotalQuantity = roundedQty > 0 ? roundedQty : computedPacks
    const sourceNotes = entry.sources.join(' + ')

    const matchKey = getMatchKey(entry.productId, entry.name)
    const prevItem = existingByKey.get(matchKey)

    const demandUnchanged =
      prevItem !== undefined &&
      prevItem.sourceNotes === sourceNotes &&
      prevItem.totalQuantity === computedTotalQuantity
    const packsNeeded = demandUnchanged ? Math.max(1, prevItem.packsNeeded) : computedPacks

    const unitLabel =
      packsNeeded === 1 ? `1 x ${entry.packLabel}` : `${packsNeeded} x ${entry.packLabel}`

    const sourceType =
      entry.sourceTypes.has('MEAL') && entry.sourceTypes.has('STAPLE')
        ? 'MEAL+STAPLE'
        : entry.sourceTypes.has('STAPLE')
        ? 'STAPLE'
        : 'MEAL'

    const hasActiveStapleDemand = entry.sourceTypes.has('STAPLE')
    const haveInCupboard = prevItem
      ? demandUnchanged
        ? prevItem.haveInCupboard
        : hasActiveStapleDemand
        ? false
        : prevItem.haveInCupboard
      : hasActiveStapleDemand
      ? false
      : entry.allPantry

    const nextData = {
      name: entry.name,
      aisle: entry.aisle,
      productId: entry.productId,
      totalQuantity: computedTotalQuantity,
      packsNeeded,
      unitLabel,
      sourceNotes,
      sourceType,
      checked: prevItem?.checked ?? false,
      haveInCupboard,
    }

    if (prevItem) {
      matchedExistingIds.add(prevItem.id)
      if (
        prevItem.name !== nextData.name ||
        prevItem.aisle !== nextData.aisle ||
        prevItem.productId !== nextData.productId ||
        prevItem.totalQuantity !== nextData.totalQuantity ||
        prevItem.packsNeeded !== nextData.packsNeeded ||
        prevItem.unitLabel !== nextData.unitLabel ||
        prevItem.sourceNotes !== nextData.sourceNotes ||
        prevItem.sourceType !== nextData.sourceType ||
        prevItem.checked !== nextData.checked ||
        prevItem.haveInCupboard !== nextData.haveInCupboard
      ) {
        itemsToUpdate.push({ id: prevItem.id, data: nextData })
      }
    } else {
      itemsToCreate.push(nextData)
    }
  }

  const idsToDelete = [
    ...duplicateIdsToDelete,
    ...existingNonManualItems
      .filter((item) => !matchedExistingIds.has(item.id) && !duplicateIdsToDelete.includes(item.id))
      .map((item) => item.id),
  ]

  if (idsToDelete.length > 0) {
    await tx.shoppingItem.deleteMany({
      where: { id: { in: idsToDelete } },
    })
  }

  for (const updateItem of itemsToUpdate) {
    await tx.shoppingItem.update({
      where: { id: updateItem.id },
      data: updateItem.data,
    })
  }

  if (itemsToCreate.length > 0) {
    await tx.shoppingItem.createMany({
      data: itemsToCreate,
    })
  }
}

export async function generateShoppingListNow(): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    await prisma.$transaction(async (tx) => {
      await rebuildShoppingListInternal(tx)
    })
    revalidatePath('/')
  })
}

export async function toggleShoppingItemChecked(
  itemId: string,
  checked: boolean
): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const validItemId = parseInput(idSchema, itemId)
    const validChecked = parseInput(z.boolean(), checked)

    await prisma.shoppingItem.update({
      where: { id: validItemId },
      data: { checked: validChecked },
    })
    revalidatePath('/')
  })
}

export async function toggleShoppingItemCupboard(
  itemId: string,
  haveInCupboard: boolean
): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const validItemId = parseInput(idSchema, itemId)
    const validCupboard = parseInput(z.boolean(), haveInCupboard)

    await prisma.shoppingItem.update({
      where: { id: validItemId },
      data: { haveInCupboard: validCupboard },
    })
    revalidatePath('/')
  })
}

export async function adjustShoppingItemPacks(
  itemId: string,
  delta: number
): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const validItemId = parseInput(idSchema, itemId)
    const validDelta = parseInput(packsDeltaSchema, delta)

    await prisma.$transaction(async (tx) => {
      const item = await tx.shoppingItem.findUnique({
        where: { id: validItemId },
        include: { product: true },
      })
      if (!item) {
        throw new ActionError('Shopping item not found — please refresh and try again.')
      }

      const newPacks = Math.max(1, Math.min(99, item.packsNeeded + validDelta))
      const packLabel = item.product?.packLabel || 'pack'
      await tx.shoppingItem.update({
        where: { id: validItemId },
        data: {
          packsNeeded: newPacks,
          unitLabel: `${newPacks} x ${packLabel}`,
        },
      })
    })

    revalidatePath('/')
  })
}

export async function addManualShoppingItem(
  name: string,
  aisle: string,
  packsNeeded = 1
): Promise<ActionResult> {
  return runHouseholdAction(async () => {
    const cleanName = parseInput(
      z.string().trim().min(1, 'Item name is required').max(100, 'Item name is too long'),
      name
    )
    const validAisle = parseInput(aisleSchema, aisle || 'Household & Breakfast')
    const validPacks = parseInput(z.number().finite().int().min(1).max(99), packsNeeded)

    await prisma.shoppingItem.create({
      data: {
        name: cleanName,
        aisle: validAisle,
        packsNeeded: validPacks,
        totalQuantity: validPacks,
        unitLabel: `${validPacks} x pack`,
        sourceNotes: 'Added manually',
        sourceType: 'MANUAL',
        checked: false,
        haveInCupboard: false,
      },
    })

    revalidatePath('/')
  })
}

export async function deleteShoppingItem(itemId: string): Promise<ActionResult> {
  return runHouseholdAction(async (remoteUser) => {
    const validItemId = parseInput(idSchema, itemId)

    console.info(`[lendrac-meals] deleteShoppingItem invoked by "${remoteUser}" (id=${validItemId})`)

    const deleted = await prisma.shoppingItem.deleteMany({
      where: {
        id: validItemId,
        sourceType: 'MANUAL',
      },
    })

    if (deleted.count === 0) {
      throw new ActionError('Manual shopping item not found.')
    }

    revalidatePath('/')
  })
}

export async function updateSupermarketPreferences(input: {
  activeSupermarkets: SupermarketId[]
  hasTescoClubcard: boolean
  hasSainsburysNectar: boolean
  hasMorrisonsMore: boolean
  hasLidlPlus: boolean
  splitShopMinSavingsGbp: number
}): Promise<ActionResult> {
  return runHouseholdAction(async (remoteUser) => {
    const valid = parseInput(updateSupermarketPreferencesSchema, input)

    console.info(
      `[lendrac-meals] updateSupermarketPreferences invoked by "${remoteUser}" (stores=${valid.activeSupermarkets.join(',')})`
    )

    await prisma.householdSettings.upsert({
      where: { id: 'default' },
      update: {
        activeSupermarkets: JSON.stringify(valid.activeSupermarkets),
        hasTescoClubcard: valid.hasTescoClubcard,
        hasSainsburysNectar: valid.hasSainsburysNectar,
        hasMorrisonsMore: valid.hasMorrisonsMore,
        hasLidlPlus: valid.hasLidlPlus,
        splitShopMinSavingsGbp: valid.splitShopMinSavingsGbp,
      },
      create: {
        id: 'default',
        activeSupermarkets: JSON.stringify(valid.activeSupermarkets),
        hasTescoClubcard: valid.hasTescoClubcard,
        hasSainsburysNectar: valid.hasSainsburysNectar,
        hasMorrisonsMore: valid.hasMorrisonsMore,
        hasLidlPlus: valid.hasLidlPlus,
        splitShopMinSavingsGbp: valid.splitShopMinSavingsGbp,
      },
    })

    revalidatePath('/')
  })
}
