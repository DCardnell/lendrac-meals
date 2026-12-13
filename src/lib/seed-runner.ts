import { prisma } from './prisma'
import { UK_CANONICAL_PRODUCTS, DEFAULT_WEEKLY_STAPLES } from './uk-catalog'
import { generateFullUKMealLibrary } from './uk-meals-seed'

let seedPromise: Promise<void> | null = null

export async function ensureDatabaseSeeded(): Promise<void> {
  if (seedPromise) {
    return seedPromise
  }

  seedPromise = (async () => {
    try {
      const allMeals = generateFullUKMealLibrary()

      const [seededMealCount, productCount, stapleCount, existingSettings] = await Promise.all([
        prisma.meal.count({ where: { isCustom: false } }),
        prisma.canonicalProduct.count(),
        prisma.stapleItem.count(),
        prisma.householdSettings.findUnique({ where: { id: 'default' } }),
      ])

      if (
        existingSettings &&
        productCount >= UK_CANONICAL_PRODUCTS.length &&
        stapleCount >= DEFAULT_WEEKLY_STAPLES.length &&
        seededMealCount >= allMeals.length
      ) {
        return
      }

      console.log(
        '[lendrac-meals] Bootstrapping UK Supermarket Catalog, Staples & 200+ Meal Library...'
      )

      await prisma.$transaction(
        async (tx) => {
          // Serialize concurrent container boots on PostgreSQL
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(8842103)`

          // 1. Ensure HouseholdSettings exists
          await tx.householdSettings.upsert({
            where: { id: 'default' },
            update: {},
            create: {
              id: 'default',
              activeSupermarkets: JSON.stringify([
                'aldi',
                'lidl',
                'asda',
                'tesco',
                'sainsburys',
                'morrisons',
                'ocado',
                'waitrose',
              ]),
              hasTescoClubcard: true,
              hasSainsburysNectar: true,
              hasMorrisonsMore: true,
              hasLidlPlus: true,
              splitShopMinSavingsGbp: 4.0,
              currentDeckBatchSize: 30,
              currentDeckSeed: 1,
            },
          })

          // 2. Insert missing Canonical Products in one batch
          await tx.canonicalProduct.createMany({
            data: UK_CANONICAL_PRODUCTS.map((prod) => ({
              id: prod.id,
              name: prod.name,
              aisle: prod.aisle,
              defaultUnit: prod.defaultUnit,
              packSize: prod.packSize,
              packLabel: prod.packLabel,
              storePrices: JSON.stringify(prod.storePrices),
            })),
            skipDuplicates: true,
          })

          // 3. Insert missing Default Weekly Staples in one batch
          await tx.stapleItem.createMany({
            data: DEFAULT_WEEKLY_STAPLES.map((staple) => ({
              name: staple.name,
              aisle: staple.aisle,
              productId: staple.productId,
              quantityPacks: staple.quantityPacks,
              status: staple.status,
              autoNeedWeekly: staple.autoNeedWeekly,
            })),
            skipDuplicates: true,
          })

          // 4. Insert missing UK Meals & their Ingredients in batches
          const existingMeals = await tx.meal.findMany({
            select: { slug: true, inCurrentDeck: true },
          })
          const existingSlugs = new Set(existingMeals.map((m) => m.slug))
          const hasAnyDeckMeal = existingMeals.some((m) => m.inCurrentDeck)

          const missingMeals = allMeals.filter((m) => !existingSlugs.has(m.slug))
          if (missingMeals.length > 0) {
            const initialDeckSet = new Set<number>()
            if (!hasAnyDeckMeal) {
              const indices = missingMeals.map((_, idx) => idx)
              for (let i = indices.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1))
                ;[indices[i], indices[j]] = [indices[j], indices[i]]
              }
              for (const idx of indices.slice(0, 30)) {
                initialDeckSet.add(idx)
              }
            }

            await tx.meal.createMany({
              data: missingMeals.map((m, idx) => ({
                slug: m.slug,
                title: m.title,
                description: m.description,
                cuisine: m.cuisine,
                category: m.category,
                prepMinutes: m.prepMinutes,
                cookMinutes: m.cookMinutes,
                servings: m.servings,
                emoji: m.emoji,
                tags: JSON.stringify(m.tags),
                inCurrentDeck: initialDeckSet.has(idx),
                selectedForWeek: false,
                isCustom: false,
              })),
              skipDuplicates: true,
            })

            const insertedMeals = await tx.meal.findMany({
              where: {
                slug: { in: missingMeals.map((m) => m.slug) },
              },
              select: { id: true, slug: true },
            })
            const mealIdBySlug = new Map(insertedMeals.map((m) => [m.slug, m.id]))

            const ingredientsToCreate: {
              mealId: string
              productId: string
              quantity: number
              displayQuantity: string
              isPantry: boolean
            }[] = []

            for (const m of missingMeals) {
              const mealId = mealIdBySlug.get(m.slug)
              if (!mealId) continue
              for (const ing of m.ingredients) {
                ingredientsToCreate.push({
                  mealId,
                  productId: ing.productId,
                  quantity: ing.quantity,
                  displayQuantity: ing.displayQuantity,
                  isPantry: ing.isPantry ?? false,
                })
              }
            }

            if (ingredientsToCreate.length > 0) {
              await tx.mealIngredient.createMany({
                data: ingredientsToCreate,
              })
            }
          }

          console.log(
            `[lendrac-meals] Seed verified: ${UK_CANONICAL_PRODUCTS.length} UK products, ${DEFAULT_WEEKLY_STAPLES.length} staples, ${missingMeals.length} newly added meals (${allMeals.length} total catalog).`
          )
        },
        { timeout: 30000 }
      )
    } catch (err) {
      console.error('[lendrac-meals] Seed error:', err)
      seedPromise = null
      throw err
    }
  })()

  return seedPromise
}
