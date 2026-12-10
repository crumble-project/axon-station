import { expect, test } from "bun:test";
import { loginFieldCallback } from "../desktop/login-field-callback";
import { externalLoginTransport } from "./login-transport";

test("sends external workspace and job IDs to the approved login callback", async () => {
  const requests: Request[] = [];
  const callback = loginFieldCallback({
    origin: "https://caller.example",
    workspace: "crumble_crumble_workspace",
    job: "crumble_job",
    bearer: "operator-approved-token",
    verifyField: async () => true,
    fetch: externalLoginTransport("crumble_workspace", async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ value: "secret-field" });
    }),
  });
  expect(
    await callback.resolve(
      {
        login: "example",
        field: "password",
        ref: "field",
        host: "example.com",
        url: "https://example.com/",
        targetId: "target",
        tabId: "tab",
      },
      {},
    ),
  ).toEqual({ value: "secret-field" });
  const request = requests[0];
  if (!request) throw new Error("Missing callback request");
  expect(request.url).toBe(
    "https://caller.example/station/jobs/crumble_job/login-field",
  );
  expect(request.headers.get("authorization")).toBe(
    "Bearer operator-approved-token",
  );
  expect(await request.json()).toMatchObject({
    workspaceId: "crumble_workspace",
    field: "password",
  });
});
