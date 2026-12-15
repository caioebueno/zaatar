import { randomUUID } from "node:crypto";
import prisma from "../../../../prisma.js";
import { DEFAULT_MENU_NAME } from "../../../catalog/infrastructure/native/constants/menu.js";
import type { SquareRootMenu } from "./buildSquareCatalogMenus.js";
import type { SquareCatalogGateway } from "../ports/SquareCatalogGateway.js";

/*
 * Runs after a successful publish of the live (`isDefault`) menu. Square must
 * show the live Foody menu and nothing else, so this removes what an earlier
 * live menu (or an older per-menu sync) left behind:
 *
 * 1. Square menus and sections mapped to Foody menus that are not live: the
 *    root MENU_CATEGORY, its section MENU_CATEGORYs and the matching
 *    REGULAR_CATEGORYs are deleted, and their Foody mappings cleared.
 * 2. Square items for products that are no longer on the live menu: they are
 *    kept (orders and reports still point at them) but taken off every
 *    location and out of the deleted sections, so DoorDash and Uber Eats stop
 *    listing them. A product that comes back is made present again by the
 *    next publish.
 *
 * Items are updated from the object Square returns, so fields Foody does not
 * manage (taxes, images, location overrides) are kept as they are.
 */

const SQUARE_BATCH_DELETE_LIMIT = 200;
const SQUARE_BATCH_RETRIEVE_LIMIT = 1000;
const SQUARE_BATCH_UPSERT_LIMIT = 1000;

export type CleanupStaleSquareLiveMenuObjectsOutput = {
  deletedObjectIds: string[];
  hiddenItemIds: string[];
};

type SquareObjectNode = {
  id?: string;
  type?: string;
  is_deleted?: boolean;
  present_at_all_locations?: boolean;
  present_at_location_ids?: string[];
  item_data?: {
    categories?: Array<{ id?: string }>;
    reporting_category?: { id?: string } | null;
    variations?: SquareObjectNode[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

/** The storefront's live menu (`isDefault`). Menus are global: at most one. */
export async function loadLiveMenuId(): Promise<string | null> {
  const menu = await prisma.menu.findFirst({
    where: { isDefault: true },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  return menu?.id.trim() || null;
}

/**
 * The fixed Square menu every active Foody menu is published into, stored on
 * the business's branches (Branch.squareMenuId). All of the business's
 * branches are kept pointing at the same Square menu; the oldest branch with
 * one wins. Null when the business has no branch (the active menu then keeps
 * a Square menu of its own).
 */
export async function loadSquareRootMenu(
  businessId: string | null | undefined,
): Promise<SquareRootMenu | null> {
  const normalizedBusinessId = businessId?.trim();
  if (!normalizedBusinessId) {
    return null;
  }

  const branches = await prisma.branch.findMany({
    where: { businessId: normalizedBusinessId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, squareMenuId: true, squareMenuVersion: true },
  });
  if (branches.length === 0) {
    return null;
  }

  const withSquareMenu = branches.find((branch) => branch.squareMenuId);
  return {
    branchIds: branches.map((branch) => branch.id),
    name: DEFAULT_MENU_NAME,
    squareMenuId: withSquareMenu?.squareMenuId ?? null,
    squareMenuVersion: withSquareMenu?.squareMenuVersion ?? null,
  };
}

export async function cleanupStaleSquareLiveMenuObjects(input: {
  accessToken?: string;
  liveMenuId: string;
  /**
   * True when the live menu was published into the branch-level fixed Square
   * menu: then every Square menu mapped to a Foody menu, the live one's own
   * included, is stale.
   */
  usesFixedRoot?: boolean;
  squareCatalogGateway: SquareCatalogGateway;
  syncedProductIds: string[];
}): Promise<CleanupStaleSquareLiveMenuObjectsOutput> {
  const staleMenus = await prisma.menu.findMany({
    where: {
      ...(input.usesFixedRoot ? {} : { id: { not: input.liveMenuId } }),
      squareMenuId: { not: null },
    },
    select: { id: true, squareMenuId: true },
  });
  const staleMenuCategories = await prisma.menuCategory.findMany({
    where: {
      menuId: { not: input.liveMenuId },
      OR: [{ squareMenuCategoryId: { not: null } }, { squareCategoryId: { not: null } }],
    },
    select: {
      menuId: true,
      categoryId: true,
      squareMenuCategoryId: true,
      squareCategoryId: true,
    },
  });

  const staleCategoryIds = uniqueIds([
    ...staleMenus.map((menu) => menu.squareMenuId),
    ...staleMenuCategories.flatMap((row) => [row.squareMenuCategoryId, row.squareCategoryId]),
  ]);

  const syncedProductIds = new Set(input.syncedProductIds);
  const productsOffMenu = (
    await prisma.product.findMany({
      where: { squareItemId: { not: null } },
      select: { id: true, squareItemId: true },
    })
  ).filter((product) => !syncedProductIds.has(product.id));

  const hiddenItemIds = await hideSquareItems({
    accessToken: input.accessToken,
    itemIds: uniqueIds(productsOffMenu.map((product) => product.squareItemId)),
    staleCategoryIds: new Set(staleCategoryIds),
    squareCatalogGateway: input.squareCatalogGateway,
  });

  const deletedObjectIds: string[] = [];
  if (staleCategoryIds.length > 0) {
    if (!input.squareCatalogGateway.batchDeleteCatalogObjects) {
      throw new Error("SQUARE_BATCH_DELETE_NOT_SUPPORTED");
    }

    for (const objectIds of chunk(staleCategoryIds, SQUARE_BATCH_DELETE_LIMIT)) {
      const result = await input.squareCatalogGateway.batchDeleteCatalogObjects({
        accessToken: input.accessToken,
        objectIds,
      });
      deletedObjectIds.push(...result.deletedObjectIds);
    }

    // Deleted (or already gone) in Square: forget the mappings so a menu that
    // goes live again gets fresh sections under the live root.
    await prisma.$transaction([
      prisma.menu.updateMany({
        where: { id: { in: staleMenus.map((menu) => menu.id) } },
        data: { squareMenuId: null, squareMenuVersion: null },
      }),
      ...staleMenuCategories.map((row) =>
        prisma.menuCategory.update({
          where: { menuId_categoryId: { menuId: row.menuId, categoryId: row.categoryId } },
          data: {
            squareMenuCategoryId: null,
            squareMenuCategoryVersion: null,
            squareCategoryId: null,
            squareCategoryVersion: null,
          },
        }),
      ),
    ]);
  }

  return { deletedObjectIds, hiddenItemIds };
}

async function hideSquareItems(input: {
  accessToken?: string;
  itemIds: string[];
  squareCatalogGateway: SquareCatalogGateway;
  staleCategoryIds: Set<string>;
}): Promise<string[]> {
  if (input.itemIds.length === 0) {
    return [];
  }

  const toUpsert: SquareObjectNode[] = [];

  for (const objectIds of chunk(input.itemIds, SQUARE_BATCH_RETRIEVE_LIMIT)) {
    const retrieved = await input.squareCatalogGateway.batchRetrieveCatalogObjects({
      accessToken: input.accessToken,
      objectIds,
    });

    for (const raw of retrieved.objects) {
      const object = raw as SquareObjectNode;
      if (!object?.id || object.type !== "ITEM" || object.is_deleted) {
        continue;
      }

      const hidden = hideObjectEverywhere(object);
      const variations = object.item_data?.variations ?? [];
      const categories = (object.item_data?.categories ?? []).filter(
        (category) => !category.id || !input.staleCategoryIds.has(category.id),
      );
      const reportingCategoryId = object.item_data?.reporting_category?.id;
      const alreadyClean =
        object.present_at_all_locations === false &&
        (object.present_at_location_ids ?? []).length === 0 &&
        variations.every(
          (variation) =>
            variation.present_at_all_locations === false &&
            (variation.present_at_location_ids ?? []).length === 0,
        ) &&
        categories.length === (object.item_data?.categories ?? []).length &&
        !(reportingCategoryId && input.staleCategoryIds.has(reportingCategoryId));

      if (alreadyClean) {
        continue;
      }

      const itemData = { ...(object.item_data ?? {}) };
      itemData.categories = categories;
      if (reportingCategoryId && input.staleCategoryIds.has(reportingCategoryId)) {
        delete itemData.reporting_category;
      }
      itemData.variations = variations.map(hideObjectEverywhere);

      toUpsert.push({ ...hidden, item_data: itemData });
    }
  }

  if (toUpsert.length === 0) {
    return [];
  }

  for (const objects of chunk(toUpsert, SQUARE_BATCH_UPSERT_LIMIT)) {
    await input.squareCatalogGateway.batchUpsertCatalogObjects({
      accessToken: input.accessToken,
      idempotencyKey: randomUUID(),
      objects,
    });
  }

  return toUpsert.map((object) => object.id as string);
}

function hideObjectEverywhere(object: SquareObjectNode): SquareObjectNode {
  const next: SquareObjectNode = { ...object, present_at_all_locations: false };
  delete next.present_at_location_ids;
  delete next.absent_at_location_ids;
  return next;
}

function uniqueIds(values: Array<string | null | undefined>): string[] {
  return Array.from(
    new Set(values.map((value) => value?.trim() ?? "").filter((value) => value.length > 0)),
  );
}

function chunk<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}
