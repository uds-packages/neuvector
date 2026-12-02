/**
 * Copyright 2025-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { expect, test, type Page } from "@playwright/test";

const FIFTEEN_SECONDS = 15_000;
const SCANNER_REGISTRATION_TIMEOUT = 10 * 60_000;
const SCANNER_REGISTRATION_RETRY_TIMEOUT = 30_000;
const SCANNER_REFRESH_INTERVAL = 10_000;
const SCAN_POLL_INTERVAL = 5_000;
const SCAN_TIMEOUT = 2 * 60_000;
const SCAN_TARGET_COUNT = 5;

const url = `https://neuvector.admin.uds.dev`;
test.use({ baseURL: url });

type ScanSummary = {
  status?: string;
  result?: string;
  scanned_timestamp?: number;
};

type ScanSummaryEntry = {
  workloadId?: string;
  imageId?: string;
  displayName: string;
  summary?: ScanSummary;
};

type ScannedWorkloadsResponse = {
  status: number;
  body: string;
  scanSummaries: ScanSummaryEntry[];
};

const loginWithOpenId = async (page: Page) => {
  const eulaPromise = page.waitForResponse((res) =>
    res.url().startsWith(`${url}/eula`)
  );
  await page.goto("/");
  await page.waitForLoadState("domcontentloaded");
  await eulaPromise;

  await expect(
    page.getByRole("button", { name: "Login with OpenID" })
  ).toBeVisible();
  const termsCheckbox = page.getByRole("checkbox");
  if (await termsCheckbox.isVisible()) {
    await termsCheckbox.click();
  }
  const openIdPromise = page.waitForResponse((res) =>
    res.url().startsWith(`${url}/openId_auth`)
  );
  await page.getByRole("button", { name: "Login with OpenID" }).click();
  await openIdPromise;
  await expect(page).toHaveURL(
    (currentUrl) =>
      currentUrl.origin === url &&
      ["/", "/index.html"].includes(currentUrl.pathname) &&
      currentUrl.hash === "#/dashboard",
    { timeout: FIFTEEN_SECONDS }
  );
  await expect(page.locator(".navbar-header")).toBeVisible({
    timeout: FIFTEEN_SECONDS,
  });
};

test.describe("authenticated checks", () => {
  test.describe.configure({ mode: "serial" });

  test("validate system health", async ({ page }, testInfo) => {
    await loginWithOpenId(page);

    // Expect counts for scanner, controller, enforcer are based on chart defaults
    await test.step("check system components", async () => {
      await page.goto("/#/controllers");
      await page.waitForLoadState("domcontentloaded");

      // A cold install can spend several minutes uploading the CVE database and retrying the registration lock.
      await page.getByRole("tab", { name: "Scanners" }).click();
      await page.waitForLoadState("domcontentloaded");
      const refreshScanners = page
        .getByLabel("Scanners")
        .getByRole("button", { name: "refresh Refresh" });
      // Registration continues in the cluster between Playwright retries.
      const registrationTimeout = testInfo.retry === 0
        ? SCANNER_REGISTRATION_TIMEOUT
        : SCANNER_REGISTRATION_RETRY_TIMEOUT;
      testInfo.setTimeout(testInfo.timeout + registrationTimeout);

      await expect(async () => {
        const [scannerResponse] = await Promise.all([
          page.waitForResponse(`${url}/scanner`, { timeout: FIFTEEN_SECONDS }),
          refreshScanners.click({ timeout: FIFTEEN_SECONDS }),
        ]);
        expect(scannerResponse.ok(), "scanner API response should succeed").toBe(true);
        const scannerData = await scannerResponse.json();
        expect(scannerData).toHaveProperty("scanners");
        expect(Array.isArray(scannerData.scanners)).toBe(true);
        expect(scannerData.scanners.length, "registered NeuVector scanners").toBeGreaterThanOrEqual(3);
      }, {
        message: "NeuVector should register at least three scanners",
      }).toPass({
        timeout: registrationTimeout,
        intervals: [SCANNER_REFRESH_INTERVAL],
      });

      // Ensure at least three controller exists and all are connected
      await page.getByRole("tab", { name: "Controllers" }).click();
      await page.waitForLoadState("domcontentloaded");
      const controllerPromise = page.waitForResponse(`${url}/controller`);
      await page
        .getByLabel("Controllers")
        .getByRole("button", { name: "refresh Refresh" })
        .click();
      const controllerResponse = await controllerPromise;
      const controllerData = await controllerResponse.json();

      expect(controllerData).toHaveProperty("controllers");
      expect(Array.isArray(controllerData.controllers)).toBe(true);
      expect(controllerData.controllers.length).toBeGreaterThanOrEqual(3);
      controllerData.controllers.forEach(
        (controller: { connection_state: string }) => {
          expect(controller.connection_state).toBe("connected");
        }
      );

      // Ensure at least one enforcer exists and all are connected
      await page.getByRole("tab", { name: "Enforcers" }).click();
      await page.waitForLoadState("domcontentloaded");
      const enforcerPromise = page.waitForResponse(`${url}/enforcer`);
      await page
        .getByLabel("Enforcers")
        .getByRole("button", { name: "refresh Refresh" })
        .click();
      const enforcerResponse = await enforcerPromise;
      const enforcerData = await enforcerResponse.json();

      expect(enforcerData).toHaveProperty("enforcers");
      expect(Array.isArray(enforcerData.enforcers)).toBe(true);
      expect(enforcerData.enforcers.length).toBeGreaterThanOrEqual(1);
      enforcerData.enforcers.forEach(
        (enforcer: { connection_state: string }) => {
          expect(enforcer.connection_state).toBe("connected");
        }
      );
    });
  });

  test("validate scanning functionality", async ({ page }) => {
    test.setTimeout(2 * SCAN_TIMEOUT + FIFTEEN_SECONDS);
    await loginWithOpenId(page);
    await test.step("check scanning functionality", async () => {
      const getScannedWorkloads = () =>
        page.evaluate<ScannedWorkloadsResponse, string>(async (requestUrl) => {
          type ScannedWorkload = {
            brief?: {
              id?: string;
              display_name?: string;
              image_id?: string;
            };
            security?: {
              scan_summary?: ScanSummary;
            };
            children?: ScannedWorkload[];
          };

          const collectScanSummaries = (
            workload: ScannedWorkload
          ): ScanSummaryEntry[] => {
            // Pod grouping rows can have IDs of their own. Scan their containers.
            if (workload.children?.length) {
              return workload.children.flatMap(collectScanSummaries);
            }

            return [
              {
                workloadId: workload.brief?.id,
                imageId: workload.brief?.image_id,
                displayName: workload.brief?.display_name ?? "unknown workload",
                summary: workload.security?.scan_summary,
              },
            ];
          };

          const storedToken = localStorage.getItem("token");
          const token = storedToken
            ? (JSON.parse(storedToken) as { token?: { token?: string } }).token
                ?.token
            : undefined;
          const response = await fetch(requestUrl, {
            headers: token ? { token } : undefined,
          });
          const body = await response.text();
          const scannedWorkloads = response.ok
            ? (JSON.parse(body) as { workloads: ScannedWorkload[] }).workloads
            : [];

          return {
            status: response.status,
            body: response.ok ? "" : body,
            scanSummaries: scannedWorkloads.flatMap(collectScanSummaries),
          };
        }, `${url}/workload/scanned`);

      const triggerScans = (workloadIds: string[]) =>
        page.evaluate(
          async ({ requestUrl, workloadIds }) => {
            const storedToken = localStorage.getItem("token");
            const token = storedToken
              ? (JSON.parse(storedToken) as { token?: { token?: string } })
                  .token?.token
              : undefined;

            const responses = await Promise.all(
              workloadIds.map(async (workloadId) => {
                const response = await fetch(requestUrl, {
                  method: "POST",
                  headers: {
                    "Content-Type": "text/plain",
                    ...(token ? { Token: token } : {}),
                  },
                  body: workloadId,
                });

                return {
                  workloadId,
                  status: response.status,
                  body: await response.text(),
                };
              })
            );

            return responses;
          },
          { requestUrl: `${url}/scan/workload`, workloadIds }
        );

      // A manual scan can be accepted while an automatic scan is still queued.
      // Start with completed scans so each manual request has a known baseline.
      const initialScanTimestamps = new Map<string, number>();
      await expect
        .poll(async () => {
          const { status, body, scanSummaries } = await getScannedWorkloads();
          expect(status, body).toBe(200);

          const targetImageIds = new Set<string>();
          initialScanTimestamps.clear();
          for (const { workloadId, imageId, summary } of scanSummaries) {
            if (
              !workloadId ||
              !imageId ||
              targetImageIds.has(imageId) ||
              summary?.status !== "finished" ||
              summary.result !== "succeeded" ||
              !summary.scanned_timestamp
            ) {
              continue;
            }

            targetImageIds.add(imageId);
            initialScanTimestamps.set(workloadId, summary.scanned_timestamp);
            if (initialScanTimestamps.size === SCAN_TARGET_COUNT) {
              break;
            }
          }
          return initialScanTimestamps.size;
        }, {
          message: `NeuVector should have successful scans for ${SCAN_TARGET_COUNT} distinct images before requesting rescans`,
          timeout: SCAN_TIMEOUT,
          intervals: [SCAN_POLL_INTERVAL],
        })
        .toBe(SCAN_TARGET_COUNT);

      const scanTargetIds = [...initialScanTimestamps.keys()];
      const deadline = Date.now() + SCAN_TIMEOUT;
      const scanRequests = await triggerScans(scanTargetIds);
      expect(
        scanRequests.filter(({ status }) => status !== 200),
        `Failed to trigger scans: ${JSON.stringify(scanRequests)}`
      ).toEqual([]);

      const isFreshScan = (workloadId: string, summary?: ScanSummary) => {
        const scannedTimestamp = summary?.scanned_timestamp ?? 0;
        const initialScannedTimestamp = initialScanTimestamps.get(workloadId) ?? 0;
        return scannedTimestamp > initialScannedTimestamp;
      };

      let scannedWorkloadsResponse:
        | Awaited<ReturnType<typeof getScannedWorkloads>>
        | undefined;
      while (Date.now() < deadline) {
        scannedWorkloadsResponse = await getScannedWorkloads();
        expect(
          scannedWorkloadsResponse.status,
          scannedWorkloadsResponse.body
        ).toBe(200);
        const triggeredScans = scannedWorkloadsResponse.scanSummaries.filter(
          ({ workloadId }) => workloadId && scanTargetIds.includes(workloadId)
        );
        const freshTriggeredScans = triggeredScans.filter(
          ({ workloadId, summary }) =>
            workloadId !== undefined && isFreshScan(workloadId, summary)
        );

        const failures = freshTriggeredScans.filter(
          ({ summary }) =>
            summary?.status === "failed" ||
            (summary?.status === "finished" && summary.result !== "succeeded")
        );
        expect(
          failures,
          `Terminal scan failures: ${failures
            .map(
              ({ displayName, summary }) =>
                `${displayName} (status=${
                  summary?.status ?? "missing"
                }, result=${summary?.result ?? "missing"})`
            )
            .join(", ")}`
        ).toEqual([]);

        if (
          freshTriggeredScans.length === scanTargetIds.length &&
          freshTriggeredScans.every(
            ({ summary }) =>
              summary?.status === "finished" && summary.result === "succeeded"
          )
        ) {
          return;
        }

        await page.waitForTimeout(SCAN_POLL_INTERVAL);
      }

      expect(
        scannedWorkloadsResponse,
        "No scan response received before timeout"
      ).toBeDefined();
      const lastObservedScans = scannedWorkloadsResponse?.scanSummaries.filter(
        ({ workloadId }) => workloadId && scanTargetIds.includes(workloadId)
      );
      expect(
        lastObservedScans?.filter(
          ({ workloadId, summary }) =>
            workloadId &&
            scanTargetIds.includes(workloadId) &&
            isFreshScan(workloadId, summary) &&
            summary?.status === "finished" &&
            summary.result === "succeeded"
        ).length,
        `Not all retriggered scans succeeded within ${
          SCAN_TIMEOUT / 1000
        } seconds for targets ${scanTargetIds.join(", ")}. Last observed: ${JSON.stringify(lastObservedScans)}`
      ).toBe(scanTargetIds.length);
    });
  });
});

test("validate local login is blocked", async ({ page }) => {
  await test.step("check local login", async () => {
    const eulaPromise = page.waitForResponse((res) =>
      res.url().startsWith(`${url}/eula`)
    );
    await page.goto("/");
    await page.waitForLoadState("domcontentloaded");
    await eulaPromise;

    const termsCheckbox = page.getByRole("checkbox");
    if (await termsCheckbox.isVisible()) {
      await termsCheckbox.click();
    }

    await page.locator("#Email1").fill("admin");
    await page.locator("#password1").fill("admin");
    await page.getByRole("button", { name: "Login", exact: true }).click();
    await expect(page.getByText("RBAC: access denied")).toBeVisible();
  });
});

// Add a 15 second delay after a test failure
test.afterEach(async ({ page }, testInfo) => {
  if (
    testInfo.status === testInfo.expectedStatus ||
    testInfo.retry === testInfo.project.retries
  ) {
    return;
  }

  testInfo.setTimeout(testInfo.timeout + FIFTEEN_SECONDS);
  console.info(`Backoff: waiting 15s before the next test retry`);
  await page.waitForTimeout(FIFTEEN_SECONDS);
});
