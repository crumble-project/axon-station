import type { WorkspaceSettings } from "../registry";
import type { GuestSetup } from "../workspaces/machine-workspaces";
import { GUEST_CA_PATH, GUEST_HELPERS } from "../../workspace-image/guest";

const shellQuote = (value: string) =>
  `'${value.replaceAll("'", String.raw`'\''`)}'`;
const gitQuote = (value: string) => JSON.stringify(value);

export function workspaceSetup(settings: WorkspaceSettings): GuestSetup {
  const files: Array<GuestSetup["files"][number]> = [];
  const commands: Array<GuestSetup["commands"][number]> = [];
  const setup = settings.setup;
  if (!setup) {
    return { files, commands };
  }
  if (setup.publicCa) {
    files.push({ path: GUEST_CA_PATH, content: setup.publicCa, mode: 0o644 });
    commands.push({
      step: "Install public CA",
      command: "update-ca-certificates",
    });
  }
  if (setup.env) {
    files.push({
      path: "/etc/profile.d/crumble-workspace.sh",
      content:
        Object.entries(setup.env)
          .map(([name, value]) => `export ${name}=${shellQuote(value)}`)
          .join("\n") + "\n",
      mode: 0o644,
    });
  }
  if (setup.git) {
    const git = setup.git;
    const config = [
      "[user]",
      `\tname = ${gitQuote(git.name)}`,
      `\temail = ${gitQuote(git.email)}`,
    ];
    if (git.credentialHelper) {
      const helper = `${GUEST_HELPERS}/station-credential-helper`;
      files.push({ path: helper, content: git.credentialHelper, mode: 0o755 });
      config.push("[credential]", "\thelper =", `\thelper = ${helper}`);
    }
    if (git.signingHelper) {
      const helper = `${GUEST_HELPERS}/station-signing-helper`;
      files.push({ path: helper, content: git.signingHelper, mode: 0o755 });
      config.push(
        "[gpg]",
        "\tformat = ssh",
        '[gpg "ssh"]',
        `\tprogram = ${helper}`,
        "[commit]",
        "\tgpgsign = true",
      );
    }
    if (git.signingKey) {
      config.push("[user]", `\tsigningkey = ${gitQuote(git.signingKey)}`);
    }
    files.push({
      path: "/etc/gitconfig",
      content: config.join("\n") + "\n",
      mode: 0o644,
    });
  }
  return { files, commands };
}
