import { describe, it, expect, vi, beforeEach } from "vitest";
import { GmailClient, GMAIL_REQUEST_TIMEOUT_MS } from "./client";
import { createMockFetchResponse } from "@/test/mocks";
import { pauseGmailQuota } from "./quota";

vi.mock("./quota", async (importOriginal) => ({
  ...await importOriginal<typeof import("./quota")>(),
  waitForGmailQuota:vi.fn().mockResolvedValue(undefined), pauseGmailQuota:vi.fn(),
}));

// Mock dependencies so the constructor works
vi.mock("./auth", () => ({
  refreshAccessToken: vi.fn(),
}));

vi.mock("../db/connection", () => ({
  getDb: vi.fn().mockResolvedValue({ execute: vi.fn(), select: vi.fn() }),
}));

vi.mock("@/utils/crypto", () => ({
  encryptValue: vi.fn().mockResolvedValue("encrypted"),
}));

vi.mock("@/utils/timestamp", () => ({
  getCurrentUnixTimestamp: () => 1000,
}));

describe("GmailClient.request", () => {
  let client: GmailClient;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    client = new GmailClient("acc-1", "client-id", {
      accessToken: "test-token",
      refreshToken: "refresh-token",
      expiresAt: 9999999999, // far future so no refresh needed
    });
  });

  it("should handle 204 No Content responses without JSON parse error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      createMockFetchResponse({ status: 204 }),
    ));

    const result = await client.request("/drafts/draft-1", { method: "DELETE" });
    expect(result).toBeUndefined();
  });

  it("should parse JSON for normal 200 responses", async () => {
    const mockData = { id: "draft-1", message: { id: "msg-1" } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      createMockFetchResponse({ status: 200, data: mockData }),
    ));

    const result = await client.request("/drafts");
    expect(result).toEqual(mockData);
  });

  it.each([500, 503])("retries HTTP %s and then succeeds without pausing the quota bucket", async (status) => {
    vi.mocked(pauseGmailQuota).mockClear();
    const unavailable = JSON.stringify({
      error: { code: status, message: "The service is currently unavailable.", status: "UNAVAILABLE", errors: [{ reason: "backendError" }] },
    });
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(createMockFetchResponse({ status, text: unavailable, headers: { "Retry-After": "0" } }))
      .mockResolvedValueOnce(createMockFetchResponse({ status: 200, data: { historyId: "100" } }));
    vi.stubGlobal("fetch", mockFetch);

    await expect(client.request("/profile")).resolves.toEqual({ historyId: "100" });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(pauseGmailQuota).not.toHaveBeenCalled();
  });

  it("backs off before retrying a 503 when Gmail sends no Retry-After", async () => {
    vi.useFakeTimers();
    try {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce(createMockFetchResponse({ status: 503, text: "unavailable" }))
        .mockResolvedValueOnce(createMockFetchResponse({ status: 200, data: { ok: true } }));
      vi.stubGlobal("fetch", mockFetch);
      const pending = client.request("/profile");
      await vi.advanceTimersByTimeAsync(999);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ ok: true });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws the 503 after the retry budget is spent", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      createMockFetchResponse({ status: 503, text: "The service is currently unavailable.", headers: { "Retry-After": "0" } }),
    );
    vi.stubGlobal("fetch", mockFetch);
    await expect(client.request("/profile")).rejects.toThrow(/Gmail API error: 503/);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("retries a Gmail call that never returns instead of stalling the sync", async () => {
    vi.useFakeTimers();
    try {
      const mockFetch = vi.fn()
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValueOnce(createMockFetchResponse({ status: 200, data: { id: "after-timeout" } }));
      vi.stubGlobal("fetch", mockFetch);
      const pending = client.request("/profile");
      await vi.advanceTimersByTimeAsync(GMAIL_REQUEST_TIMEOUT_MS);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toEqual({ id: "after-timeout" });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should throw on non-ok responses", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      createMockFetchResponse({ status: 404, text: "Not Found" }),
    ));

    await expect(client.request("/drafts/bad-id")).rejects.toThrow("Gmail API error: 404 Not Found");
  });

  it("should retry on 429 and succeed", async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 429, text: "Rate Limit Exceeded", headers: { "Retry-After": "0" } }),
      )
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 200, data: { id: "success" } }),
      );
    vi.stubGlobal("fetch", mockFetch);

    const result = await client.request("/threads/t1");
    expect(result).toEqual({ id: "success" });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("should respect Retry-After header on 429", async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 429, text: "Rate Limit Exceeded", headers: { "Retry-After": "1" } }),
      )
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 200, data: { id: "ok" } }),
      );
    vi.stubGlobal("fetch", mockFetch);

    const start = Date.now();
    await client.request("/threads/t1");
    const elapsed = Date.now() - start;

    expect(elapsed).toBeGreaterThanOrEqual(900); // ~1s with some tolerance
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("should throw after max 429 retries exceeded", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      createMockFetchResponse({ status: 429, text: "Rate Limit Exceeded", headers: { "Retry-After": "0" } }),
    );
    vi.stubGlobal("fetch", mockFetch);

    await expect(client.request("/threads/t1")).rejects.toThrow("Gmail API error: 429 Rate Limit Exceeded");
    expect(mockFetch).toHaveBeenCalledTimes(3); // 3 attempts total
  });

  it("should use exponential backoff when no Retry-After header", async () => {
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 429, text: "Rate Limit Exceeded" }),
      )
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 200, data: { id: "ok" } }),
      );
    vi.stubGlobal("fetch", mockFetch);

    const start = Date.now();
    await client.request("/threads/t1");
    const elapsed = Date.now() - start;

    // First backoff = 1000ms (INITIAL_BACKOFF_MS * 2^0)
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("should handle 429 after 401 token refresh", async () => {
    const { refreshAccessToken } = await import("./auth");
    vi.mocked(refreshAccessToken).mockResolvedValue({
      access_token: "new-token",
      expires_in: 3600,
      token_type: "Bearer",
      scope: "https://mail.google.com/",
    });

    const mockFetch = vi.fn()
      // Initial request returns 401
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 401, text: "Unauthorized" }),
      )
      // Post-refresh retry returns 429, then succeeds
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 429, text: "Rate Limit Exceeded", headers: { "Retry-After": "0" } }),
      )
      .mockResolvedValueOnce(
        createMockFetchResponse({ status: 200, data: { id: "after-429" } }),
      );
    vi.stubGlobal("fetch", mockFetch);

    const result = await client.request("/threads/t1");
    expect(result).toEqual({ id: "after-429" });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});

describe('Android managed Gmail tokens',()=>{
 afterEach(()=>vi.unstubAllGlobals());
 it('shares native renewal across simultaneous requests without a refresh token',async()=>{
  const native=vi.fn().mockResolvedValue({accessToken:'native-new',expiresAt:9999999999});
  const client=new GmailClient('android','',{accessToken:'',refreshToken:'',expiresAt:0},undefined,native);
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(createMockFetchResponse({status:200,data:{id:'ok'}})));
  await Promise.all([client.getProfile(),client.listLabels()]);
  expect(native).toHaveBeenCalledOnce();expect(native).toHaveBeenCalledWith(undefined);
  expect(fetch).toHaveBeenCalledWith(expect.any(String),expect.objectContaining({headers:expect.objectContaining({Authorization:'Bearer native-new'})}));
 });
 it('invalidates a rejected native token on 401 and retries using its replacement',async()=>{
  const native=vi.fn().mockResolvedValue({accessToken:'replacement',expiresAt:9999999999});
  const client=new GmailClient('android','',{accessToken:'rejected',refreshToken:'',expiresAt:9999999999},undefined,native);
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(createMockFetchResponse({status:401})).mockResolvedValueOnce(createMockFetchResponse({status:200,data:{id:'ok'}})));
  expect(await client.request('/profile')).toEqual({id:'ok'});expect(native).toHaveBeenCalledWith('rejected');
 });
});

describe('Gmail 403 quota retries',()=>{
 afterEach(()=>vi.unstubAllGlobals());
 it('retries quota 403s rather than treating them as permanent permission failures',async()=>{
  const client=new GmailClient('quota403','',{accessToken:'valid',refreshToken:'',expiresAt:9999999999});
  const fetcher=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({error:{errors:[{reason:'rateLimitExceeded'}]}}),{status:403,headers:{'Retry-After':'0'}})).mockResolvedValueOnce(createMockFetchResponse({status:200,data:{ok:true}}));
  vi.stubGlobal('fetch',fetcher);expect(await client.request('/profile')).toEqual({ok:true});expect(fetcher).toHaveBeenCalledTimes(2);
 });
 it('does not retry genuine missing permissions',async()=>{
  const client=new GmailClient('denied','',{accessToken:'valid',refreshToken:'',expiresAt:9999999999});
  const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({error:{errors:[{reason:'insufficientPermissions'}]}}),{status:403}));
  vi.stubGlobal('fetch',fetcher);await expect(client.request('/profile')).rejects.toThrow('403');expect(fetcher).toHaveBeenCalledOnce();
 });
});
