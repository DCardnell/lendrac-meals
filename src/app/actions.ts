'use server'

import { headers } from 'next/headers'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { SupermarketId } from '@/lib/uk-catalog'

const MEMBER_COLORS = [
  '#00f3ff', // Neon Cyan
  '#ff9900', // LCARS Orange
  '#ff00ff', // Neon Pink
  '#00ff9d', // Neon Green
  '#9999ff', // LCARS Blue
  '#ffdf00', // Gold
]

const idSchema = z.string().trim().min(1, 'Invalid identifier').max(64, 'Identifier too long')
const memberNameSchema = z
  .string()
  .trim()
  .min(1, 'Name cannot be empty')
  .max(32, 'Name must be 32 characters or fewer')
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
const aisleSchema = z.string().trim().min(1, 'Aisle is required').max(64, 'Aisle name too long')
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
    throw new Error(firstIssue?.message || 'Invalid input')
  }
  return result.data
}

/**
 * Enforces that Server Action mutations originate from an authenticated reverse-proxy
 * caller (`Remote-User` header set by Authelia ForwardAuth) in production.
 * Fails closed by default in production unless `ALLOW_LAN_UNAUTHENTICATED=true` is
 * explicitly set during deployment transition.
 */
function verifyHouseholdCaller(): string {
  const reqHeaders = headers()
  const remoteUser = reqHeaders.get('remote-user')?.trim()
  if (remoteUser) {
    return remoteUser
  }
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.ALLOW_LAN_UNAUTHENTICATED !== 'true'
  ) {
    throw new Error('Unauthorized: missing authenticated household user header')
  }
  return 'local-dev'
}

async function getOrCreateMemberInternal(cleanName: string) {
  const existing = await prisma.householdMember.findFirst({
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

  const count = await prisma.householdMember.count()
  const color = MEMBER_COLORS[count % MEMBER_COLORS.length]

  return prisma.householdMember.create({
    data: {
      name: cleanName,
      color,
    },
  })
}

export async function getOrCreateMember(rawName: string) {
  verifyHouseholdCaller()
  const cleanName = parseInput(memberNameSchema, rawName)
  const member = await getOrCreateMemberInternal(cleanName)
  revalidatePath('/')
  return member
}

export async function castMealVote(
  mealId: string,
  memberName: string,
  choice: 'YES' | 'NOT_THIS_WEEK' | 'NO'
) {
  verifyHouseholdCaller()
  const validMealId = parseInput(idSchema, mealId)
  const validMemberName = parseInput(memberNameSchema, memberName)
  const validChoice = parseInput(voteChoiceSchema, choice)

  const member = await getOrCreateMemberInternal(validMemberName)

  await prisma.mealVote.upsert({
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

  revalidatePath('/')
}

export async function clearMemberVote(mealId: string, memberName: string) {
  verifyHouseholdCaller()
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
}

export async function randomizeWeeklyVotingDeck(batchSize = 30, clearCurrentWeekVotes = false) {
  verifyHouseholdCaller()
  const safeBatchSize = parseInput(batchSizeSchema, batchSize)
  const validClearVotes = parseInput(z.boolean(), clearCurrentWeekVotes)

  await prisma.$transaction(async (tx) => {
    if (validClearVotes) {
      await tx.mealVote.deleteMany({})
    }

    const allMeals = await tx.meal.findMany({
      select: { id: true, selectedForWeek: true },
    })

    // Reset inCurrentDeck on unselected meals, then randomly pick safeBatchSize meals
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
}

export async function toggleMealSelectedForWeek(
  mealId: string,
  selected: boolean,
  plannedDay?: string | null
) {
  verifyHouseholdCaller()
  const validMealId = parseInput(idSchema, mealId)
  const validSelected = parseInput(z.boolean(), selected)
  const validPlannedDay = parseInput(plannedDaySchema.nullable().optional(), plannedDay)

  await prisma.meal.update({
    where: { id: validMealId },
    data: {
      selectedForWeek: validSelected,
      inCurrentDeck: validSelected ? true : undefined,
      plannedDay: validSelected ? validPlannedDay ?? null : null,
    },
  })

  // Automatically rebuild shopping list so selected meals sync immediately
  await rebuildShoppingListInternal()
  revalidatePath('/')
}

export async function updateMealSchedule(
  mealId: string,
  plannedDay: string | null,
  portionScale: number
) {
  verifyHouseholdCaller()
  const validMealId = parseInput(idSchema, mealId)
  const validPlannedDay = parseInput(plannedDaySchema.nullable(), plannedDay)
  const validScale = parseInput(portionScaleSchema, portionScale)

  await prisma.meal.update({
    where: { id: validMealId },
    data: {
      plannedDay: validPlannedDay,
      portionScale: validScale,
    },
  })

  await rebuildShoppingListInternal()
  revalidatePath('/')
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
}) {
  verifyHouseholdCaller()
  const valid = parseInput(createCustomMealSchema, input)

  const slugBase =
    valid.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'custom-meal'
  const slug = `${slugBase}-${Date.now().toString(36)}`

  await prisma.meal.create({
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
        create: valid.ingredientProductIds.map((ing) => ({
          productId: ing.productId,
          quantity: ing.quantity,
          displayQuantity: ing.displayQuantity,
          isPantry: false,
        })),
      },
    },
  })

  await rebuildShoppingListInternal()
  revalidatePath('/')
}

export async function updateStapleStatus(
  stapleId: string,
  status: 'OUT' | 'LOW' | 'NEEDED' | 'IN_STOCK',
  quantityPacks?: number
) {
  verifyHouseholdCaller()
  const validStapleId = parseInput(idSchema, stapleId)
  const validStatus = parseInput(stapleStatusSchema, status)
  const validQty = parseInput(quantityPacksSchema.optional(), quantityPacks)

  await prisma.stapleItem.update({
    where: { id: validStapleId },
    data: {
      status: validStatus,
      quantityPacks: validQty !== undefined ? validQty : undefined,
    },
  })

  await rebuildShoppingListInternal()
  revalidatePath('/')
}

export async function toggleStapleAutoWeekly(stapleId: string, autoNeedWeekly: boolean) {
  verifyHouseholdCaller()
  const validStapleId = parseInput(idSchema, stapleId)
  const validAutoWeekly = parseInput(z.boolean(), autoNeedWeekly)

  await prisma.stapleItem.update({
    where: { id: validStapleId },
    data: { autoNeedWeekly: validAutoWeekly },
  })
  revalidatePath('/')
}

export async function addCustomStaple(input: {
  name: string
  aisle: string
  productId?: string
  quantityPacks: number
  autoNeedWeekly: boolean
}) {
  verifyHouseholdCaller()
  const valid = parseInput(addCustomStapleSchema, input)

  await prisma.stapleItem.upsert({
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

  await rebuildShoppingListInternal()
  revalidatePath('/')
}

export async function resetWeeklyStaplesToDefault() {
  verifyHouseholdCaller()
  // Set all autoNeedWeekly staples back to NEEDED for a fresh weekly shop
  await prisma.stapleItem.updateMany({
    where: { autoNeedWeekly: true },
    data: { status: 'NEEDED' },
  })
  await rebuildShoppingListInternal()
  revalidatePath('/')
}

async function rebuildShoppingListInternal() {
  await prisma.$transaction(async (tx) => {
    // Capture existing non-manual item state (checked, cupboard, and manual pack adjustments)
    const existingNonManualItems = await tx.shoppingItem.findMany({
      where: {
        sourceType: { not: 'MANUAL' },
      },
    })

    interface PrevShoppingState {
      checked: boolean
      haveInCupboard: boolean
      packsNeeded: number
      totalQuantity: number
      sourceNotes: string
    }

    const existingStateByKey = new Map<string, PrevShoppingState>()
    for (const item of existingNonManualItems) {
      const key = item.productId || `name:${item.name.toLowerCase()}`
      existingStateByKey.set(key, {
        checked: item.checked,
        haveInCupboard: item.haveInCupboard,
        packsNeeded: item.packsNeeded,
        totalQuantity: item.totalQuantity,
        sourceNotes: item.sourceNotes,
      })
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

    // Aggregate by CanonicalProduct ID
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
      for (const ing of meal.ingredients) {
        const prod = ing.product
        const key = prod.id
        const scaledQty = Math.round(ing.quantity * scale * 10) / 10
        const existing = aggMap.get(key)

        if (existing) {
          existing.totalQuantity += scaledQty
          if (!existing.sources.includes(`${meal.title} (${ing.displayQuantity})`)) {
            existing.sources.push(`${meal.title} (${ing.displayQuantity})`)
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
            sources: [`${meal.title} (${ing.displayQuantity})`],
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

      if (staple.productId && staple.product) {
        const prod = staple.product
        const key = prod.id
        const existing = aggMap.get(key)
        if (existing) {
          existing.extraPacksFromStaples += staple.quantityPacks
          existing.sources.push(`${statusLabel} (${staple.quantityPacks}x)`)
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
            sources: [`${statusLabel} (${staple.quantityPacks}x)`],
            sourceTypes: new Set(['STAPLE']),
            allPantry: false,
          })
        }
      } else {
        const key = `staple:${staple.name.toLowerCase()}`
        aggMap.set(key, {
          productId: null,
          name: staple.name,
          aisle: staple.aisle,
          defaultUnit: 'pack',
          packSize: 1,
          packLabel: 'pack',
          totalQuantity: 0,
          extraPacksFromStaples: staple.quantityPacks,
          sources: [statusLabel],
          sourceTypes: new Set(['STAPLE']),
          allPantry: false,
        })
      }
    }

    const itemsToCreate = Array.from(aggMap.values()).map((entry) => {
      const mealPacks =
        entry.totalQuantity > 0 && entry.packSize > 0
          ? Math.ceil(entry.totalQuantity / entry.packSize)
          : 0
      const computedPacks = Math.max(1, Math.round(mealPacks + entry.extraPacksFromStaples))
      const computedTotalQuantity =
        entry.totalQuantity > 0 ? Math.round(entry.totalQuantity * 10) / 10 : computedPacks
      const sourceNotes = entry.sources.join(' + ')

      const stateKey = entry.productId || `name:${entry.name.toLowerCase()}`
      const prevState = existingStateByKey.get(stateKey)

      // Preserve user's manual +/- pack override if underlying meal/staple demand is unchanged
      const demandUnchanged =
        prevState !== undefined &&
        prevState.sourceNotes === sourceNotes &&
        prevState.totalQuantity === computedTotalQuantity
      const packsNeeded = demandUnchanged ? Math.max(1, prevState.packsNeeded) : computedPacks

      const unitLabel =
        packsNeeded === 1
          ? `1 x ${entry.packLabel}`
          : `${packsNeeded} x ${entry.packLabel}`

      const sourceType =
        entry.sourceTypes.has('MEAL') && entry.sourceTypes.has('STAPLE')
          ? 'MEAL+STAPLE'
          : entry.sourceTypes.has('STAPLE')
          ? 'STAPLE'
          : 'MEAL'

      // Active staple demand (OUT / LOW / NEEDED) must override stale cupboard flag
      const hasActiveStapleDemand = entry.sourceTypes.has('STAPLE')
      const haveInCupboard = hasActiveStapleDemand
        ? false
        : prevState?.haveInCupboard ?? entry.allPantry

      return {
        name: entry.name,
        aisle: entry.aisle,
        productId: entry.productId,
        totalQuantity: computedTotalQuantity,
        packsNeeded,
        unitLabel,
        sourceNotes,
        sourceType,
        checked: prevState?.checked ?? false,
        haveInCupboard,
      }
    })

    // Atomically replace all non-manual items in one batch while preserving manual items
    await tx.shoppingItem.deleteMany({
      where: {
        sourceType: { not: 'MANUAL' },
      },
    })

    if (itemsToCreate.length > 0) {
      await tx.shoppingItem.createMany({
        data: itemsToCreate,
      })
    }
  })
}

export async function generateShoppingListNow() {
  verifyHouseholdCaller()
  await rebuildShoppingListInternal()
  revalidatePath('/')
}

export async function toggleShoppingItemChecked(itemId: string, checked: boolean) {
  verifyHouseholdCaller()
  const validItemId = parseInput(idSchema, itemId)
  const validChecked = parseInput(z.boolean(), checked)

  await prisma.shoppingItem.update({
    where: { id: validItemId },
    data: { checked: validChecked },
  })
  revalidatePath('/')
}

export async function toggleShoppingItemCupboard(itemId: string, haveInCupboard: boolean) {
  verifyHouseholdCaller()
  const validItemId = parseInput(idSchema, itemId)
  const validCupboard = parseInput(z.boolean(), haveInCupboard)

  await prisma.shoppingItem.update({
    where: { id: validItemId },
    data: { haveInCupboard: validCupboard },
  })
  revalidatePath('/')
}

export async function adjustShoppingItemPacks(itemId: string, delta: number) {
  verifyHouseholdCaller()
  const validItemId = parseInput(idSchema, itemId)
  const validDelta = parseInput(packsDeltaSchema, delta)

  const item = await prisma.shoppingItem.findUnique({
    where: { id: validItemId },
    include: { product: true },
  })
  if (!item) return

  const newPacks = Math.max(1, Math.min(99, item.packsNeeded + validDelta))
  const packLabel = item.product?.packLabel || 'pack'
  await prisma.shoppingItem.update({
    where: { id: validItemId },
    data: {
      packsNeeded: newPacks,
      unitLabel: `${newPacks} x ${packLabel}`,
    },
  })
  revalidatePath('/')
}

export async function addManualShoppingItem(name: string, aisle: string, packsNeeded = 1) {
  verifyHouseholdCaller()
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
}

export async function deleteShoppingItem(itemId: string) {
  verifyHouseholdCaller()
  const validItemId = parseInput(idSchema, itemId)

  await prisma.shoppingItem.deleteMany({
    where: { id: validItemId },
  })
  revalidatePath('/')
}

export async function updateSupermarketPreferences(input: {
  activeSupermarkets: SupermarketId[]
  hasTescoClubcard: boolean
  hasSainsburysNectar: boolean
  hasMorrisonsMore: boolean
  hasLidlPlus: boolean
  splitShopMinSavingsGbp: number
}) {
  verifyHouseholdCaller()
  const valid = parseInput(updateSupermarketPreferencesSchema, input)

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
}
