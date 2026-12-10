import { expect, test } from "bun:test";
import { rootCertificates } from "node:tls";
import { WorkspaceSettings } from "../registry";
import { workspaceSetup } from "./workspace-setup";
import { GUEST_CA_PATH } from "../../workspace-image/guest";

test("prepares the pushed public CA for installation only inside the guest", () => {
  const publicCa = rootCertificates[0];
  if (!publicCa) throw new Error("Missing platform CA");
  const setup = workspaceSetup(
    WorkspaceSettings.parse({ setup: { publicCa } }),
  );
  expect(setup.files).toEqual([
    { path: GUEST_CA_PATH, content: publicCa, mode: 0o644 },
  ]);
  expect(setup.commands).toEqual([
    { step: "Install public CA", command: "update-ca-certificates" },
  ]);
});

test("refuses private keys and malformed public CA pushes", () => {
  for (const publicCa of [
    "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----",
    "not a certificate",
  ]) {
    expect(WorkspaceSettings.safeParse({ setup: { publicCa } }).success).toBe(
      false,
    );
  }
});

test("keeps placeholder shell metacharacters as quoted guest data", () => {
  const setup = workspaceSetup(
    WorkspaceSettings.parse({
      setup: { env: { EXAMPLE_TOKEN: "placeholder'; $(touch /host)" } },
    }),
  );
  expect(setup.commands).toEqual([]);
  expect(setup.files).toEqual([
    {
      path: "/etc/profile.d/crumble-workspace.sh",
      content: "export EXAMPLE_TOKEN='placeholder'\\''; $(touch /host)'\n",
      mode: 0o644,
    },
  ]);
});

test("refuses environment names that could inject shell syntax", () => {
  expect(
    WorkspaceSettings.safeParse({
      setup: { env: { "NAME;touch /host": "placeholder" } },
    }).success,
  ).toBe(false);
});

test("writes Git identity and executable helpers to fixed guest paths", () => {
  const setup = workspaceSetup(
    WorkspaceSettings.parse({
      setup: {
        git: {
          name: 'Owner "Quoted"',
          email: "owner@example.test",
          credentialHelper: "#!/bin/sh\nexit 0\n",
          signingHelper: "#!/bin/sh\nexit 1\n",
          signingKey: "key::ssh-ed25519 placeholder",
        },
      },
    }),
  );
  expect(setup.commands).toEqual([]);
  expect(setup.files.map((file) => file.path)).toEqual([
    "/usr/local/lib/crumble/station-credential-helper",
    "/usr/local/lib/crumble/station-signing-helper",
    "/etc/gitconfig",
  ]);
  expect(setup.files[0]?.mode).toBe(0o755);
  expect(setup.files[2]?.content).toContain('name = "Owner \\"Quoted\\""');
  expect(setup.files[2]?.content).toContain(
    "\tprogram = /usr/local/lib/crumble/station-signing-helper",
  );
});
