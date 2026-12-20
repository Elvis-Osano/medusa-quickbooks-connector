/// <reference types="jest" />

import {
  canReuseRefreshedConnection,
  isConnectionExpired,
  refreshOauthToken,
  toRefreshedConnection,
} from "../quickbooks";

const refreshUsingToken = jest.fn();
const refresh = jest.fn();

jest.mock("intuit-oauth", () =>
  jest.fn().mockImplementation(() => ({
    refresh,
    refreshUsingToken,
  })),
);

describe("QuickBooks refresh persistence", () => {
  it("treats a missing expiry as expired", () => {
    expect(isConnectionExpired({})).toBe(true);
    expect(
      isConnectionExpired({
        expires_at: new Date(Date.now() + 10 * 60 * 1000),
      }),
    ).toBe(false);
  });

  it("keeps realm, environment, and the previous refresh token on refresh", () => {
    const refreshed = toRefreshedConnection(
      {
        environment: "sandbox",
        realm_id: "realm-1",
        refresh_token: "rt-old",
        company_name: "Sandbox Co",
        connected_at: "2026-12-01T00:00:00.000Z",
      },
      {
        access_token: "at-new",
        expires_in: 3600,
        createdAt: Date.parse("2026-12-18T12:00:00.000Z"),
      },
      "user_1",
    );

    expect(refreshed.realm_id).toBe("realm-1");
    expect(refreshed.environment).toBe("sandbox");
    expect(refreshed.refresh_token).toBe("rt-old");
    expect(refreshed.access_token).toBe("at-new");
    expect(refreshed.company_name).toBe("Sandbox Co");
    expect(refreshed.status).toBe("connected");
  });

  it("stores a rotated refresh token when Intuit returns one", () => {
    const refreshed = toRefreshedConnection(
      {
        environment: "production",
        realm_id: "realm-2",
        refresh_token: "rt-old",
      },
      {
        access_token: "at-new",
        refresh_token: "rt-new",
        realmId: "realm-2",
        expires_in: 3600,
      },
    );

    expect(refreshed.refresh_token).toBe("rt-new");
    expect(refreshed.environment).toBe("production");
  });

  it("refreshes the stored refresh token without the local expiry check", async () => {
    refreshUsingToken.mockResolvedValue({
      getToken: () => ({
        access_token: "at-new",
        refresh_token: "rt-new",
        expires_in: 3600,
      }),
    });

    const token = await refreshOauthToken(
      {
        access_token: "at-old",
        refresh_token: "rt-stored",
      },
      {
        clientId: "client",
        clientSecret: "secret",
        environment: "sandbox",
        redirectUri: "http://localhost:9000/admin/quickbooks/callback",
        configured: true,
        missingKeys: [],
      },
    );

    expect(refreshUsingToken).toHaveBeenCalledWith("rt-stored");
    expect(refresh).not.toHaveBeenCalled();
    expect(token.access_token).toBe("at-new");
    expect(token.refresh_token).toBe("rt-new");
  });

  it("reuses a connection another refresh already rotated", () => {
    expect(
      canReuseRefreshedConnection("rt-old", {
        access_token: "at-new",
        refresh_token: "rt-new",
        realm_id: "realm-1",
        status: "connected",
        expires_at: new Date(Date.now() + 30 * 60 * 1000),
      }),
    ).toBe(true);

    expect(
      canReuseRefreshedConnection("rt-old", {
        access_token: "at-old",
        refresh_token: "rt-old",
        realm_id: "realm-1",
        status: "connected",
        expires_at: new Date(Date.now() + 30 * 60 * 1000),
      }),
    ).toBe(false);
  });
});
