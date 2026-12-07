import { FX_SOURCE_URLS } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { egressFor } from "../../lib/egress";
import { controlFakeFx, type HrStack, hrFxTestEnv, startHrStack } from "../../testing-hr";
import { fetchFxQuote, fxSourceUrls } from "./fx";

/**
 * 07.19-09 (D-07): an HR stack reads both FX sources from the fake FX mounted in its in-process fake model, through
 * the stack's own egress guard (`fake-fx` test host). Nothing reaches Airwallex or the ECB.
 */

let stack: HrStack;

beforeAll(async () => {
  stack = await startHrStack({ OCW_EGRESS_TEST_HOSTS: "other-fake=127.0.0.1" });
});

afterAll(async () => {
  await stack?.stop();
});

describe("startHrStack FX wiring", () => {
  it("points both sources at the fake and merges the caller's test hosts", () => {
    const port = new URL(stack.fake.baseUrl).port;
    expect(fxSourceUrls(stack.env)).toEqual({
      airwallex: `http://fake-fx:${port}/fx/airwallex/liveRate`,
      ecb: `http://fake-fx:${port}/fx/ecb/eurofxref-daily.xml`,
    });
    expect(stack.env.OCW_EGRESS_TEST_HOSTS.get("fake-fx")).toBe("127.0.0.1");
    expect(stack.env.OCW_EGRESS_TEST_HOSTS.get("other-fake")).toBe("127.0.0.1");
  });

  it("reads a quote from each source through the stack's egress guard, and a failure stays a failure", async () => {
    const egress = egressFor(stack.env);
    const urls = fxSourceUrls(stack.env);
    await controlFakeFx(stack, { reset: true, airwallexRate: 1.0912 });
    expect(
      await fetchFxQuote(egress, urls, { source: "airwallex", pay: "USD", funding: "EUR" }),
    ).toMatchObject({
      ok: true,
      quote: { base: "EUR", quote: "USD", rate: "1.0912", source: "airwallex" },
    });
    expect(await fetchFxQuote(egress, urls, { source: "ecb", pay: "USD", funding: "EUR" })).toMatchObject({
      ok: true,
      quote: { base: "EUR", quote: "USD", rate: "1.0865", source: "ecb" },
    });
    await controlFakeFx(stack, { fail: "both", status: 503 });
    expect(await fetchFxQuote(egress, urls, { source: "airwallex", pay: "USD", funding: "EUR" })).toEqual({
      ok: false,
      code: "fx_unavailable",
      detail: "status_503",
    });
    await controlFakeFx(stack, { reset: true });
  });
});

describe("hrFxTestEnv", () => {
  it("keeps the caller's own FX URLs and never duplicates the fake-fx host", () => {
    const env = hrFxTestEnv("4291", {
      OCW_HR_FX_ECB_URL: "",
      OCW_EGRESS_TEST_HOSTS: "fake-fx=127.0.0.2, fake-mcp=127.0.0.1",
    });
    expect(env.OCW_HR_FX_AIRWALLEX_URL).toBe("http://fake-fx:4291/fx/airwallex/liveRate");
    expect(env.OCW_HR_FX_ECB_URL).toBe("");
    expect(env.OCW_EGRESS_TEST_HOSTS).toBe("fake-mcp=127.0.0.1,fake-fx=127.0.0.1");
  });

  it("an empty override means the real source (the production shape)", () => {
    expect(fxSourceUrls({ OCW_HR_FX_AIRWALLEX_URL: null, OCW_HR_FX_ECB_URL: null })).toEqual(FX_SOURCE_URLS);
  });
});
