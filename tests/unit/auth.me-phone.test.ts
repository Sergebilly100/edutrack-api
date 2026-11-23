import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  withTenantSchema: vi.fn(),
  verifyAccessToken: vi.fn(),
  updateMe: vi.fn(),
}));

vi.mock("../../src/shared/cache/tenant-status.js", async () => ({
  ...(await vi.importActual<
    typeof import("../../src/shared/cache/tenant-status.js")
  >("../../src/shared/cache/tenant-status.js")),
  getBlockingTenantStatus: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../src/shared/database/db.js", () => ({
  withTenantSchema: mocks.withTenantSchema,
}));
vi.mock("../../src/modules/auth/auth.service.js", async () => ({
  ...(await vi.importActual<
    typeof import("../../src/modules/auth/auth.service.js")
  >("../../src/modules/auth/auth.service.js")),
  verifyAccessToken: mocks.verifyAccessToken,
  updateMe: mocks.updateMe,
}));

import authController from "../../src/modules/auth/auth.controller.js";

const buildApp = async () => {
  const app = Fastify();
  await app.register(authController);
  await app.ready();
  return app;
};

const parseBody = (payload: string): unknown => JSON.parse(payload);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.withTenantSchema.mockImplementation(async (_schema, callback) =>
    callback({ execute: vi.fn() }),
  );
  mocks.verifyAccessToken.mockResolvedValue({
    sub: "user-1",
    role: "teacher",
    schemaName: "tenant_demo",
  });
});

describe("PATCH /api/v1/auth/me - téléphone", () => {
  const patchPhone = async (phone: unknown) => {
    const app = await buildApp();
    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/auth/me",
      headers: { authorization: "Bearer valid-token" },
      payload: { phone },
    });
    await app.close();
    return response;
  };

  it.each([
    "12345678",
    "abcdefghij",
    "0700",
    "07000000011",
    "+22507000000",
    "225070000000012",
    "0700000001x2",
  ])("refuse un numéro incorrect (%s)", async (phone) => {
    const response = await patchPhone(phone);
    expect(response.statusCode).toBe(400);
    expect(mocks.updateMe).not.toHaveBeenCalled();
  });

  it.each([
    ["07 00 00 00 01", "2250700000001"],
    ["+225 07 00 00 00 01", "2250700000001"],
    ["00225-07-00-00-00-01", "2250700000001"],
    ["2250700000001", "2250700000001"],
  ])("normalise %s en %s", async (input, stored) => {
    mocks.updateMe.mockResolvedValue({ user: { id: "user-1", phone: stored } });
    const response = await patchPhone(input);
    expect(response.statusCode).toBe(200);
    expect(mocks.updateMe).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ phone: stored }),
    );
  });

  it("répond 409 quand le numéro appartient à un autre compte", async () => {
    mocks.updateMe.mockRejectedValue(
      Object.assign(new Error("Failed query"), {
        cause: { code: "23505", constraint_name: "users_phone_unique" },
      }),
    );
    const response = await patchPhone("0700000002");
    expect(response.statusCode).toBe(409);
    expect(parseBody(response.body)).toMatchObject({
      code: "PHONE_ALREADY_EXISTS",
    });
  });
});
