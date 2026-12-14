import { Prisma } from "../../../../../../../web/src/generated/prisma/index.js";
import prisma from "../../../../../prisma.js";
import type { SquareCatalogSyncTaskView } from "../../../../integrations/application/ports/SquareCatalogSyncTaskRepository.js";
import { PrismaSquareCatalogSyncTaskRepository } from "../../../../integrations/infrastructure/prisma/PrismaSquareCatalogSyncTaskRepository.js";
import { PrismaSquareConnectionRepository } from "../../../../integrations/infrastructure/prisma/PrismaSquareConnectionRepository.js";
import { triggerSquareCatalogSyncTaskProcessing } from "../../../../integrations/main/runSquareCatalogSyncTasks.js";

const squareCatalogSyncTaskRepository = new PrismaSquareCatalogSyncTaskRepository();
const squareConnectionRepository = new PrismaSquareConnectionRepository();

/*
 * Square mirrors only the ACTIVE menu — the `isDefault` one the storefront
 * serves. Edits to any other menu (its sections, its products) are not synced;
 * making a menu active goes through PATCH/POST /menus, which enqueues that menu
 * after the flag is saved, so the newly active menu is pushed then. The manual
 * "publish all" integration endpoint does not go through here.
 */

export async function enqueueSquareProductSyncTask(input: {
  businessId: string | null | undefined;
  productId: string;
  requestPayload?: unknown;
  /**
   * Whether the product was on the active menu BEFORE the change (from
   * `isProductOnActiveMenu`). A product just removed from the active menu must
   * still sync so Square drops it; without this it would be skipped.
   */
  wasOnActiveMenu?: boolean;
}): Promise<SquareCatalogSyncTaskView | null> {
  const businessId = normalizeId(input.businessId);
  const productId = normalizeId(input.productId);

  if (!businessId || !productId) {
    return null;
  }

  if (!(await hasSquareConnection(businessId))) {
    return null;
  }

  // Only products on (or just taken off) the active menu reach Square.
  if (!input.wasOnActiveMenu && !(await isProductOnActiveMenu(productId))) {
    return null;
  }

  const task = await squareCatalogSyncTaskRepository.createProductUpdateTask({
    businessId,
    productId,
    requestPayload: input.requestPayload,
  });

  triggerSquareCatalogSyncTaskProcessing(5);
  return task;
}

export async function enqueueSquareMenuSyncTasks(input: {
  businessId: string | null | undefined;
  menuIds: string[];
  requestPayload?: unknown;
}): Promise<SquareCatalogSyncTaskView[]> {
  const businessId = normalizeId(input.businessId);
  const requestedMenuIds = Array.from(
    new Set(input.menuIds.map((menuId) => normalizeId(menuId)).filter((menuId): menuId is string => Boolean(menuId))),
  );

  if (!businessId || requestedMenuIds.length === 0) {
    return [];
  }

  if (!(await hasSquareConnection(businessId))) {
    return [];
  }

  // Drop every menu but the active one (see the note at the top).
  const activeMenuId = await loadActiveMenuId();
  const menuIds = activeMenuId && requestedMenuIds.includes(activeMenuId) ? [activeMenuId] : [];
  if (menuIds.length === 0) {
    return [];
  }

  const tasks = await Promise.all(
    menuIds.map((menuId) =>
      squareCatalogSyncTaskRepository.createMenuUpdateTask({
        businessId,
        menuId,
        requestPayload: input.requestPayload,
      }),
    ),
  );

  if (tasks.length > 0) {
    triggerSquareCatalogSyncTaskProcessing(Math.max(5, tasks.length));
  }

  return tasks;
}

export async function enqueueSquareCategorySync(input: {
  businessId: string | null | undefined;
  categoryId?: string | null;
  menuIds?: string[];
  requestPayload?: unknown;
}): Promise<SquareCatalogSyncTaskView[]> {
  const menuIds =
    input.menuIds && input.menuIds.length > 0
      ? input.menuIds
      : input.categoryId
        ? await loadMenuIdsForCategory(input.categoryId)
        : [];

  return enqueueSquareMenuSyncTasks({
    businessId: input.businessId,
    menuIds,
    requestPayload: input.requestPayload,
  });
}

export async function enqueueSquareModifierGroupSync(input: {
  businessId: string | null | undefined;
  modifierGroupIds: string[];
  requestPayload?: unknown;
}): Promise<SquareCatalogSyncTaskView[]> {
  const productIds = await loadProductIdsForModifierGroups(input.modifierGroupIds);
  const menuIds = await loadRelatedMenuIdsForProducts(productIds);

  return enqueueSquareMenuSyncTasks({
    businessId: input.businessId,
    menuIds,
    requestPayload: input.requestPayload,
  });
}

/**
 * Keeps ONE stable Square menu for "the live Foody menu".
 *
 * DoorDash and Uber Eats publish the Square menu a merchant picked in Square
 * Channels, along with the menu hours set on it there. If each Foody menu had
 * its own Square menu, switching the live menu would leave the channels on
 * the old one. So when the live (`isDefault`) menu changes, the Square root
 * moves with it: the new live menu takes over the old live menu's
 * `squareMenuId`, and the old menu takes whatever root the new one had (that
 * leftover root is deleted by the next live sync, see
 * `cleanupStaleSquareLiveMenuObjects`).
 *
 * Call inside the same transaction that moves `isDefault`, BEFORE the flag is
 * cleared on the previous live menu. `nextLiveMenuId` must already exist.
 */
export async function transferLiveSquareMenuRoot(
  tx: Prisma.TransactionClient,
  nextLiveMenuId: string,
): Promise<void> {
  const previous = await tx.menu.findFirst({
    where: { isDefault: true },
    orderBy: { createdAt: "asc" },
    select: { id: true, squareMenuId: true, squareMenuVersion: true },
  });

  if (!previous || previous.id === nextLiveMenuId || !previous.squareMenuId) {
    return;
  }

  const next = await tx.menu.findUnique({
    where: { id: nextLiveMenuId },
    select: { squareMenuId: true, squareMenuVersion: true },
  });

  if (!next) {
    return;
  }

  // squareMenuId is unique: free it before handing it over.
  await tx.menu.update({
    where: { id: previous.id },
    data: { squareMenuId: null, squareMenuVersion: null },
  });
  await tx.menu.update({
    where: { id: nextLiveMenuId },
    data: {
      squareMenuId: previous.squareMenuId,
      squareMenuVersion: previous.squareMenuVersion,
    },
  });
  if (next.squareMenuId) {
    await tx.menu.update({
      where: { id: previous.id },
      data: {
        squareMenuId: next.squareMenuId,
        squareMenuVersion: next.squareMenuVersion,
      },
    });
  }
}

/** True when the product sits in any section of the active menu. */
export async function isProductOnActiveMenu(productId: string): Promise<boolean> {
  const activeMenuId = await loadActiveMenuId();
  if (!activeMenuId) return false;
  return (await loadRelatedMenuIdsForProducts([productId])).includes(activeMenuId);
}

/** The storefront's menu. Menus are global, so there is at most one. */
export async function loadActiveMenuId(): Promise<string | null> {
  const menu = await prisma.menu.findFirst({
    where: { isDefault: true },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  return normalizeId(menu?.id);
}

async function hasSquareConnection(businessId: string): Promise<boolean> {
  const squareConnection = await squareConnectionRepository.findByBusinessId(businessId);
  return Boolean(squareConnection);
}

async function loadMenuIdsForCategory(categoryId: string): Promise<string[]> {
  const normalizedCategoryId = normalizeId(categoryId);
  if (!normalizedCategoryId) {
    return [];
  }

  const rows = await prisma.$queryRaw<Array<{ menuId: string | null }>>`
    SELECT DISTINCT source."menuId" AS "menuId"
    FROM (
      SELECT category."menuId"
      FROM "Category" category
      WHERE category."id" = ${normalizedCategoryId}

      UNION

      SELECT menu_category."menuId"
      FROM "MenuCategory" menu_category
      WHERE menu_category."categoryId" = ${normalizedCategoryId}
    ) source
    WHERE source."menuId" IS NOT NULL
  `;

  return Array.from(
    new Set(
      rows
        .map((row) => normalizeId(row.menuId))
        .filter((menuId): menuId is string => Boolean(menuId)),
    ),
  );
}

async function loadProductIdsForModifierGroups(modifierGroupIds: string[]): Promise<string[]> {
  const normalizedModifierGroupIds = Array.from(
    new Set(
      modifierGroupIds
        .map((modifierGroupId) => normalizeId(modifierGroupId))
        .filter((modifierGroupId): modifierGroupId is string => Boolean(modifierGroupId)),
    ),
  );

  if (normalizedModifierGroupIds.length === 0) {
    return [];
  }

  const groups = await prisma.modifierGroup.findMany({
    where: {
      id: {
        in: normalizedModifierGroupIds,
      },
    },
    select: {
      products: {
        select: {
          id: true,
        },
      },
    },
  });

  return Array.from(
    new Set(groups.flatMap((group) => group.products.map((product) => product.id.trim())).filter(Boolean)),
  );
}

async function loadRelatedMenuIdsForProducts(productIds: string[]): Promise<string[]> {
  const normalizedProductIds = Array.from(
    new Set(
      productIds
        .map((productId) => normalizeId(productId))
        .filter((productId): productId is string => Boolean(productId)),
    ),
  );

  if (normalizedProductIds.length === 0) {
    return [];
  }

  const rows = await prisma.$queryRaw<Array<{ menuId: string | null }>>`
    SELECT DISTINCT source."menuId" AS "menuId"
    FROM (
      SELECT category."menuId"
      FROM "Product" product
      INNER JOIN "Category" category ON category."id" = product."categoryId"
      WHERE product."id" IN (${Prisma.join(normalizedProductIds)})

      UNION

      SELECT category."menuId"
      FROM "ProductCategory" product_category
      INNER JOIN "Category" category ON category."id" = product_category."categoryId"
      WHERE product_category."productId" IN (${Prisma.join(normalizedProductIds)})

      UNION

      SELECT menu_category."menuId"
      FROM "ProductCategory" product_category
      INNER JOIN "MenuCategory" menu_category
        ON menu_category."categoryId" = product_category."categoryId"
      WHERE product_category."productId" IN (${Prisma.join(normalizedProductIds)})
    ) source
    WHERE source."menuId" IS NOT NULL
  `;

  return Array.from(
    new Set(
      rows
        .map((row) => normalizeId(row.menuId))
        .filter((menuId): menuId is string => Boolean(menuId)),
    ),
  );
}

function normalizeId(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}
