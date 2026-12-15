import type { SquareCatalogSyncTaskRepository } from "../ports/SquareCatalogSyncTaskRepository.js";
import { PublishSquareMenusUseCase } from "./PublishSquareMenusUseCase.js";
import { SquareConnectionAccessTokenResolver } from "../../infrastructure/http/SquareConnectionAccessTokenResolver.js";
import type { SquareCatalogGateway } from "../ports/SquareCatalogGateway.js";
import {
  cleanupStaleSquareLiveMenuObjects,
  loadLiveMenuId,
  loadSquareRootMenu,
} from "../services/cleanupStaleSquareLiveMenuObjects.js";

type ProcessSquareCatalogSyncTasksInput = {
  limit?: number;
};

export type ProcessSquareCatalogSyncTasksOutput = {
  failed: number;
  processed: number;
  skipped: number;
};

export class ProcessSquareCatalogSyncTasksUseCase {
  constructor(
    private readonly repository: SquareCatalogSyncTaskRepository,
    private readonly squareTokenResolver: SquareConnectionAccessTokenResolver,
    private readonly publishSquareMenusUseCase: PublishSquareMenusUseCase,
    private readonly squareCatalogGateway: SquareCatalogGateway,
  ) {}

  async execute(
    input: ProcessSquareCatalogSyncTasksInput = {},
  ): Promise<ProcessSquareCatalogSyncTasksOutput> {
    const tasks = await this.repository.claimPendingTasks(input.limit ?? 5);

    let processed = 0;
    let failed = 0;
    let skipped = 0;

    for (const task of tasks) {
      try {
        // Square mirrors only the live menu, published into one stable Square
        // menu. Every task republishes it: a product edit may have taken the
        // product OFF the live menu, which the cleanup below then hides.
        const liveMenuId = await loadLiveMenuId();
        const relatedMenuIds = liveMenuId
          ? (await loadTaskMenuIds(task, liveMenuId)).filter((menuId) => menuId === liveMenuId)
          : [];
        if (relatedMenuIds.length === 0) {
          await this.repository.markTaskCompleted({
            taskId: task.id,
            status: "SKIPPED",
            responsePayload: {
              reason:
                task.taskType === "MENU_UPDATE"
                  ? "MENU_TASK_HAS_NO_RELATED_MENU"
                  : "PRODUCT_HAS_NO_RELATED_MENU",
            },
          });
          skipped += 1;
          continue;
        }

        const accessToken = await this.squareTokenResolver.resolveForBusiness(
          task.businessId,
        );
        const squareRootMenu = await loadSquareRootMenu(task.businessId);
        const result = await this.publishSquareMenusUseCase.execute({
          accessToken,
          menuIds: relatedMenuIds,
          squareRootMenu,
        });

        if (!result.success) {
          await this.repository.markTaskFailed({
            taskId: task.id,
            errorMessage: extractPublishErrorMessage(result),
            responsePayload: result,
            retryAt: getRetryDate(task.attempts),
          });
          failed += 1;
          continue;
        }

        const cleanup = await cleanupStaleSquareLiveMenuObjects({
          accessToken,
          liveMenuId: relatedMenuIds[0],
          usesFixedRoot: Boolean(squareRootMenu),
          squareCatalogGateway: this.squareCatalogGateway,
          syncedProductIds: result.syncedProductIds,
        });

        await this.repository.markTaskCompleted({
          taskId: task.id,
          responsePayload: { ...result, cleanup },
        });
        processed += 1;
      } catch (error) {
        const errorMessage = toErrorMessage(error);

        if (errorMessage === "SQUARE_NOT_CONNECTED") {
          await this.repository.markTaskCompleted({
            taskId: task.id,
            status: "SKIPPED",
            responsePayload: {
              reason: "SQUARE_NOT_CONNECTED",
            },
          });
          skipped += 1;
          continue;
        }

        await this.repository.markTaskFailed({
          taskId: task.id,
          errorMessage,
          responsePayload: {
            error: errorMessage,
          },
          retryAt: getRetryDate(task.attempts),
        });
        failed += 1;
      }
    }

    return {
      failed,
      processed,
      skipped,
    };
  }
}

async function loadTaskMenuIds(
  task: {
    menuId: string | null;
    productId: string | null;
  },
  liveMenuId: string,
): Promise<string[]> {
  if (task.menuId?.trim()) {
    return [task.menuId.trim()];
  }

  // A product task was only queued because the product is (or just was) on
  // the live menu, so the live menu is what needs republishing.
  return task.productId?.trim() ? [liveMenuId] : [];
}

function extractPublishErrorMessage(result: {
  menus: Array<{ error?: string; success: boolean }>;
}): string {
  const firstError = result.menus.find((menu) => !menu.success)?.error?.trim();
  return firstError || "SQUARE_CATALOG_SYNC_FAILED";
}

function getRetryDate(attempts: number): Date {
  const delayInSeconds = Math.min(30 * 2 ** Math.max(attempts - 1, 0), 15 * 60);
  return new Date(Date.now() + delayInSeconds * 1000);
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error);
  } catch {
    return "Unknown Square catalog sync task error";
  }
}
