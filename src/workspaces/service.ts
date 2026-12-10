import { MachineWorkspaces } from "./machine-workspaces";
import type {
  MachineWorkspacesOptions,
  WorkspaceBackendOptions,
  WorkspaceMachines,
} from "./machine-workspaces";
import { MicrosandboxWorkspaces } from "./microsandbox-workspaces";
import { RailwayWorkspaces } from "./railway/railway-workspaces";
import { egressRelay } from "./egress-relay";
import type { EgressRelayOptions } from "./egress-relay";
import { workspaceHttp } from "./http";

export type WorkspaceServiceOptions = WorkspaceBackendOptions & {
  provider: "microsandbox" | "railway";
  image?: string;
  desktopImage?: string;
  region?: string;
  egress?: EgressRelayOptions;
};

export function createWorkspaceService(options: WorkspaceServiceOptions) {
  const egress = options.egress;
  if (egress) {
    egressRelay(egress, "validate-configuration");
  }
  const configured = {
    ...options,
    ...(egress && {
      intercept: (id: string) => egressRelay(egress, id),
    }),
  };
  const workspaces =
    options.provider === "railway"
      ? new RailwayWorkspaces(configured)
      : new MicrosandboxWorkspaces(requiredImage(options.image), configured);
  return { workspaces, ...workspaceHttp(workspaces) };
}

function requiredImage(image: string | undefined) {
  if (!image) {
    throw new Error("Microsandbox requires an operator-configured image");
  }
  return image;
}

export function createMachineWorkspaceService(
  machines: WorkspaceMachines,
  image: string,
  options: MachineWorkspacesOptions = {},
) {
  const workspaces = new MachineWorkspaces(machines, image, options);
  return { workspaces, ...workspaceHttp(workspaces) };
}
