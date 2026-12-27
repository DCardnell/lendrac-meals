import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  calculateUKBasketOptimization,
  BasketItemInput,
  LoyaltySettingsInput,
} from './price-optimizer'
import {
  StorePriceMap,
  UK_CANONICAL_PRODUCTS,
  DEFAULT_WEEKLY_STAPLES,
} from './uk-catalog'
import { generateFullUKMealLibrary } from './uk-meals-seed'

function assertDefined<T>(value: T | null | undefined, message?: string): asserts value is T {
  if (value === null || value === undefined) {
    assert.fail(message ?? 'Expected value to be defined')
  }
}

function makeItem(
  id: string,
  name: string,
  prices: Partial<StorePriceMap>,
  overrides?: Partial<BasketItemInput>
): BasketItemInput {
  return {
    id,
    name,
    aisle: 'Tins & Dry Goods',
    packsNeeded: 1,
    unitLabel: '1 x pack',
    sourceNotes: 'Test Meal',
    haveInCupboard: false,
    checked: false,
    storePricesJson: JSON.stringify(prices),
    ...overrides,
  }
}

const DEFAULT_LOYALTY: LoyaltySettingsInput = {
  activeSupermarkets: ['aldi', 'lidl', 'tesco', 'sainsburys'],
  hasTescoClubcard: true,
  hasSainsburysNectar: true,
  hasMorrisonsMore: true,
  hasLidlPlus: true,
  splitShopMinSavingsGbp: 4.0,
}

describe('calculateUKBasketOptimization', () => {
  it('handles an empty basket and cupboard-only items cleanly', () => {
    const emptyResult = calculateUKBasketOptimization([], DEFAULT_LOYALTY)
    assert.equal(emptyResult.activeItemCount, 0)
    assert.deepEqual(emptyResult.singleStoreRankings, [])
    assert.equal(emptyResult.bestSingleStore, null)
    assert.equal(emptyResult.bestSplitCombo, null)
    assert.deepEqual(emptyResult.allSplitCombos, [])

    const cupboardItem = makeItem(
      'cupboard-1',
      'Olive Oil',
      { aldi: { base: 5.0, stocked: true }, tesco: { base: 6.0, stocked: true } },
      { haveInCupboard: true }
    )
    const cupboardResult = calculateUKBasketOptimization([cupboardItem], DEFAULT_LOYALTY)
    assert.equal(cupboardResult.activeItemCount, 0)
    assert.equal(cupboardResult.bestSingleStore, null)
  })

  it('does not add phantom prices for unstocked items and ranks complete-stock stores first', () => {
    const pasta = makeItem('item-pasta', 'Durum Spaghetti', {
      aldi: { base: 1.0, stocked: true },
      tesco: { base: 2.0, stocked: true },
    })
    const gochujang = makeItem('item-gochujang', 'Korean Gochujang Paste', {
      aldi: { base: 2.15, stocked: false },
      tesco: { base: 2.5, stocked: true },
    })

    const result = calculateUKBasketOptimization([pasta, gochujang], {
      ...DEFAULT_LOYALTY,
      activeSupermarkets: ['aldi', 'tesco'],
      splitShopMinSavingsGbp: 0.5,
    })

    assert.equal(result.activeItemCount, 2)
    assert.equal(result.singleStoreRankings.length, 2)

    // Tesco stocks all items (£4.50) so it MUST rank ahead of Aldi (missing 1 item, partial £1.00)
    assertDefined(result.bestSingleStore)
    assert.equal(result.bestSingleStore.storeId, 'tesco')
    assert.equal(result.bestSingleStore.missingItemCount, 0)
    assert.equal(result.bestSingleStore.totalCost, 4.5)

    const aldiResult = result.singleStoreRankings.find((r) => r.storeId === 'aldi')
    assertDefined(aldiResult)
    assert.equal(aldiResult.missingItemCount, 1)
    assert.deepEqual(aldiResult.missingItemNames, ['Korean Gochujang Paste'])
    // Crucial: Aldi totalCost is £1.00 (pasta only), NOT £3.15 with phantom unstocked price
    assert.equal(aldiResult.totalCost, 1.0)
    const missingLine = aldiResult.itemBreakdown.find((b) => b.itemId === 'item-gochujang')
    assertDefined(missingLine)
    assert.equal(missingLine.stocked, false)
    assert.equal(missingLine.unitPrice, 0)
    assert.equal(missingLine.lineTotal, 0)

    // 2-shop split: Aldi (pasta £1.00) + Tesco (gochujang £2.50) = £3.50, saves £1.00 vs Tesco (£4.50)
    assertDefined(result.bestSplitCombo)
    assert.equal(result.bestSplitCombo.missingItemCount, 0)
    assert.equal(result.bestSplitCombo.combinedTotal, 3.5)
    assert.equal(result.bestSplitCombo.savingsVsBestSingle, 1.0)
    assert.equal(result.bestSplitCombo.isWorthSecondStop, true)
    assert.equal(result.bestSplitCombo.storeAItems.length, 1)
    assert.equal(result.bestSplitCombo.storeBItems.length, 1)
    assert.equal(result.bestSplitCombo.storeBItems[0].reason, 'only-stocked-here')
    assert.equal(result.bestSplitCombo.storeBItems[0].savedVsOther, 0)
  })

  it('tracks items unstocked at BOTH stores in 2-shop split instead of assigning to Store A', () => {
    const milk = makeItem('item-milk', 'Semi-Skimmed Milk', {
      aldi: { base: 1.4, stocked: true },
      lidl: { base: 1.5, stocked: true },
      tesco: { base: 1.65, stocked: true },
    })
    const bread = makeItem('item-bread', 'Farmhouse Loaf', {
      aldi: { base: 1.2, stocked: true },
      lidl: { base: 1.0, stocked: true },
      tesco: { base: 1.35, stocked: true },
    })
    const harissa = makeItem('item-harissa', 'Rose Harissa Paste', {
      aldi: { base: 1.75, stocked: false },
      lidl: { base: 1.77, stocked: false },
      tesco: { base: 2.0, stocked: true },
    })

    // Case 1: Only Aldi & Lidl enabled — neither stocks Harissa
    const discountersOnly = calculateUKBasketOptimization([milk, bread, harissa], {
      ...DEFAULT_LOYALTY,
      activeSupermarkets: ['aldi', 'lidl'],
      hasLidlPlus: false,
      splitShopMinSavingsGbp: 0.1,
    })

    assertDefined(discountersOnly.bestSplitCombo)
    assert.equal(discountersOnly.bestSplitCombo.missingItemCount, 1)
    assert.deepEqual(discountersOnly.bestSplitCombo.missingItemNames, ['Rose Harissa Paste'])
    // Only milk (£1.40 at Aldi) + bread (£1.00 at Lidl) = £2.40; harissa NOT assigned to Store A
    assert.equal(discountersOnly.bestSplitCombo.combinedTotal, 2.4)
    assert.equal(
      discountersOnly.bestSplitCombo.storeAItems.some((i) => i.itemId === 'item-harissa'),
      false
    )
    assert.equal(
      discountersOnly.bestSplitCombo.storeBItems.some((i) => i.itemId === 'item-harissa'),
      false
    )
    assert.equal(discountersOnly.bestSplitCombo.savingsVsBestSingle, 0)
    assert.equal(discountersOnly.bestSplitCombo.isWorthSecondStop, false)

    // Case 2: Aldi, Lidl & Tesco enabled — complete-stock split ranks ahead of incomplete Aldi+Lidl
    const withTesco = calculateUKBasketOptimization([milk, bread, harissa], {
      ...DEFAULT_LOYALTY,
      activeSupermarkets: ['aldi', 'lidl', 'tesco'],
      hasLidlPlus: false,
    })

    assertDefined(withTesco.bestSplitCombo)
    assert.equal(withTesco.bestSplitCombo.missingItemCount, 0)
    assert.equal(withTesco.bestSplitCombo.storeB, 'tesco')
  })

  it('applies loyalty card pricing when enabled and falls back to base pricing when disabled', () => {
    const chicken = makeItem(
      'item-chicken',
      'Chicken Breast',
      {
        tesco: { base: 5.0, loyalty: 4.0, stocked: true },
        sainsburys: { base: 5.2, loyalty: 4.2, stocked: true },
        morrisons: { base: 5.1, loyalty: 4.5, stocked: true },
        lidl: { base: 4.4, loyalty: 4.1, stocked: true },
      },
      { packsNeeded: 2 }
    )

    const withCards = calculateUKBasketOptimization([chicken], {
      activeSupermarkets: ['tesco', 'sainsburys', 'morrisons', 'lidl'],
      hasTescoClubcard: true,
      hasSainsburysNectar: true,
      hasMorrisonsMore: true,
      hasLidlPlus: true,
      splitShopMinSavingsGbp: 4.0,
    })

    const tescoWith = withCards.singleStoreRankings.find((r) => r.storeId === 'tesco')
    assertDefined(tescoWith)
    assert.equal(tescoWith.totalCost, 8.0)
    assert.equal(tescoWith.baseWithoutLoyaltyCost, 10.0)
    assert.equal(tescoWith.loyaltySavings, 2.0)

    const lidlWith = withCards.singleStoreRankings.find((r) => r.storeId === 'lidl')
    assertDefined(lidlWith)
    assert.equal(lidlWith.totalCost, 8.2)
    assert.equal(lidlWith.loyaltySavings, 0.6)

    const withoutCards = calculateUKBasketOptimization([chicken], {
      activeSupermarkets: ['tesco', 'sainsburys', 'morrisons', 'lidl'],
      hasTescoClubcard: false,
      hasSainsburysNectar: false,
      hasMorrisonsMore: false,
      hasLidlPlus: false,
      splitShopMinSavingsGbp: 4.0,
    })

    const tescoWithout = withoutCards.singleStoreRankings.find((r) => r.storeId === 'tesco')
    assertDefined(tescoWithout)
    assert.equal(tescoWithout.totalCost, 10.0)
    assert.equal(tescoWithout.loyaltySavings, 0)
    assert.equal(withoutCards.bestSingleStore?.storeId, 'lidl')
  })

  it('does not emit spurious £0 2-shop splits on tied manual items', () => {
    const manualOne = makeItem(
      'manual-1',
      'Birthday Cake',
      {},
      { storePricesJson: null }
    )
    const manualTwo = makeItem(
      'manual-2',
      'Tin Foil',
      {},
      { storePricesJson: null }
    )

    const allTied = calculateUKBasketOptimization([manualOne, manualTwo], {
      ...DEFAULT_LOYALTY,
      activeSupermarkets: ['aldi', 'tesco'],
    })
    assert.equal(allTied.bestSplitCombo, null)
    assert.deepEqual(allTied.allSplitCombos, [])

    const cheaperAtAldi = makeItem('item-pasta', 'Pasta', {
      aldi: { base: 0.75, stocked: true },
      tesco: { base: 1.25, stocked: true },
    })
    const oneCheaperPlusManual = calculateUKBasketOptimization([cheaperAtAldi, manualOne], {
      ...DEFAULT_LOYALTY,
      activeSupermarkets: ['aldi', 'tesco'],
    })
    assert.equal(oneCheaperPlusManual.bestSplitCombo, null)
  })

  it('treats missing store entries in partial storePricesJson as unstocked rather than £2.00 fallback', () => {
    const partialItem = makeItem('item-partial', 'Partial Store Product', {
      aldi: { base: 1.5, stocked: true },
    })

    const result = calculateUKBasketOptimization([partialItem], {
      ...DEFAULT_LOYALTY,
      activeSupermarkets: ['aldi', 'tesco'],
    })

    const aldi = result.singleStoreRankings.find((r) => r.storeId === 'aldi')
    const tesco = result.singleStoreRankings.find((r) => r.storeId === 'tesco')
    assertDefined(aldi)
    assertDefined(tesco)
    assert.equal(aldi.missingItemCount, 0)
    assert.equal(aldi.totalCost, 1.5)
    assert.equal(tesco.missingItemCount, 1)
    assert.equal(tesco.totalCost, 0)
    assert.deepEqual(tesco.missingItemNames, ['Partial Store Product'])
  })

  it('flags requiredForFullCoverage when no single store stocks all items', () => {
    const aldiOnly = makeItem('item-aldi-only', 'Aldi Special', {
      aldi: { base: 2.0, stocked: true },
      tesco: { base: 0, stocked: false },
    })
    const tescoOnly = makeItem('item-tesco-only', 'Tesco Special', {
      aldi: { base: 0, stocked: false },
      tesco: { base: 3.0, stocked: true },
    })

    const result = calculateUKBasketOptimization([aldiOnly, tescoOnly], {
      ...DEFAULT_LOYALTY,
      activeSupermarkets: ['aldi', 'tesco'],
      splitShopMinSavingsGbp: 0.5,
    })

    assertDefined(result.bestSingleStore)
    assert.equal(result.bestSingleStore.missingItemCount, 1)
    assertDefined(result.bestSplitCombo)
    assert.equal(result.bestSplitCombo.missingItemCount, 0)
    assert.equal(result.bestSplitCombo.requiredForFullCoverage, true)
    assert.equal(result.bestSplitCombo.savingsVsBestSingle, 0)
    assert.equal(result.bestSplitCombo.isWorthSecondStop, false)
    assert.equal(result.bestSplitCombo.combinedTotal, 5.0)
  })
})

describe('UK catalog and meal seed integrity', () => {
  it('ensures every meal and staple references valid canonical products with fixed ingredients', () => {
    const productIds = new Set(UK_CANONICAL_PRODUCTS.map((p) => p.id))
    const meals = generateFullUKMealLibrary()

    assert.equal(meals.length >= 200, true, `Expected at least 200 meals, got ${meals.length}`)

    const slugs = new Set<string>()
    for (const meal of meals) {
      assert.equal(slugs.has(meal.slug), false, `Duplicate meal slug: ${meal.slug}`)
      slugs.add(meal.slug)
      for (const ing of meal.ingredients) {
        assert.equal(
          productIds.has(ing.productId),
          true,
          `Meal "${meal.title}" references unknown productId "${ing.productId}"`
        )
      }
    }

    for (const staple of DEFAULT_WEEKLY_STAPLES) {
      assert.equal(
        productIds.has(staple.productId),
        true,
        `Staple "${staple.name}" references unknown productId "${staple.productId}"`
      )
    }

    // Verify Sprint 0 seed bug fixes
    const squashMeals = meals.filter((m) => m.title.includes('Roasted Squash & Chickpea'))
    assert.equal(squashMeals.length > 0, true)
    for (const m of squashMeals) {
      assert.equal(
        m.ingredients.some((i) => i.productId === 'butternut-squash'),
        true,
        `Expected butternut-squash in "${m.title}"`
      )
    }

    const blackBeanHalloumiMeals = meals.filter((m) =>
      m.title.includes('Smoky Black Bean & Halloumi')
    )
    assert.equal(blackBeanHalloumiMeals.length > 0, true)
    for (const m of blackBeanHalloumiMeals) {
      assert.equal(
        m.ingredients.some((i) => i.productId === 'halloumi'),
        true,
        `Expected halloumi in "${m.title}"`
      )
    }

    const mushroomGnocchi = meals.find((m) =>
      m.title.includes('Garlic Chestnut Mushroom')
    )
    assertDefined(mushroomGnocchi, 'Expected Garlic Chestnut Mushroom gnocchi meal to exist')
    assert.equal(
      mushroomGnocchi.ingredients.some((i) => i.productId === 'mushrooms'),
      true
    )
  })
})
