# Desktop native persistence

Desktop jobs run on Linux when `STATION_DESKTOP_RAM_DIR` names an explicitly provisioned, private RAM-only directory. Coding jobs retain their guest transport.

## Configure Linux protection

1. Provision a dedicated mount for one Station instance. Use `ramfs` or Linux `tmpfs` with the `noswap` option.
2. Set its owner to the Station user and its permissions to `0700`. Do not use symlinks in its path.
3. Set `STATION_DESKTOP_RAM_DIR` to that absolute path. Station never creates the mount or falls back to `/tmp`.
4. Disable swap globally, or run Station in a namespace-root cgroup v2 with `memory.swap.max=0`.
5. Set both core-file resource limits to zero before starting Station. The kernel's `core_pattern` must not use a piped collector.
6. Disable host hibernation, VM memory snapshots, crash capture, and external process-memory collection. Do not copy or back up this mount.

Replace `STATION_UID` and `STATION_GID` with Station's numeric user and group IDs. On a kernel supporting `tmpfs noswap`, provision the mount as root:

```sh
mkdir -p /run/station-desktop
mount -t tmpfs -o noswap,size=512M,mode=0700,uid=STATION_UID,gid=STATION_GID tmpfs /run/station-desktop
```

Alternatively, mount `ramfs` and assign its owner. Unlike `tmpfs`, `ramfs` has no filesystem size limit. Apply a process memory limit to contain exhaustion.

Start Station under a supervisor with hard and soft core limits of zero, such as systemd `LimitCORE=0`. A container can use `--ulimit core=0`. To prohibit process swap in Docker, use equal `--memory` and `--memory-swap` limits and a private cgroup namespace. Station verifies the resulting kernel values rather than trusting deployment flags. Plain `tmpfs`, including default Docker temporary mounts, is rejected even when process swap is disabled.

The runtime verifies `/proc/self/mountinfo`, filesystem type from `statfs`, ownership, permissions, swap protection, and core limits before creating scratch. The engine independently verifies its assignment directory before opening native storage. Keep mount topology and kernel protections unchanged while Station runs. A privileged administrator can bypass these protections; this is not protection against the host administrator.

## Persistence boundary

The installed Axon RPC runtime requires `storage_dir`. Desktop assignments give it fresh, isolated RAM scratch, with home, cache, configuration, state, and temporary paths redirected there. Native sessions, blobs, context recall, and temporary files are disposable. No native session identifier is persisted or resumed for desktop work. Completion, questions, cancellation, and failure drain the native process before removing scratch. Startup removes stale assignment directories before pumping jobs. Use one Station instance per configured directory; startup cleanup is not safe for a shared directory.

Desktop tools come from the protected desktop service. That service protects screenshots and machine responses before returning them. An additional tool boundary redacts text before submitting results to Axon and withholds results when redaction fails. Exceptions return generic messages, never machine exception text. A RAM directory alone is not tool-result protection. Arbitrary machine tools and guest tools are unavailable to desktop jobs. Desktop MCP is rejected because its results lack this protection boundary.

Station persists redacted logical job state, context, questions, reports, and usage. It omits desktop native history and session events entirely. Follow-up assignments receive explicit logical context, not native transcripts. Recovery marks interrupted work uncertain and never automatically replays it. Coding behavior is unchanged.

Cleanup errors propagate. Invalid or absent protection fails desktop execution closed; ordinary coding does not require desktop configuration. Invalid explicitly configured protection prevents startup cleanup and therefore startup. There is no unsafe override.

## Run Linux verification

With the repository mounted at `/work` in a disposable Linux container containing Bun and the pinned Axon binary, provision a private mount and run:

```sh
mkdir -m 700 /private
mount -t ramfs -o mode=700 ramfs /private
cd /work
STATION_TEST_DESKTOP_RAM_DIR=/private bun test src/jobs/
```

The mount command requires `CAP_SYS_ADMIN` in the disposable test container, not in the production Station process. Start the container with `--ulimit core=0 --memory=1g --memory-swap=1g`. To exercise `tmpfs`, substitute `mount -t tmpfs -o noswap,mode=700,size=512M tmpfs /private`.

The tests exercise the controller and real Axon RPC with a fake model and protected desktop. They inspect model requests, native scratch, durable storage, question continuation, isolated directories, and cleanup. Ordinary host tests cover protection rejection without requiring a Linux mount.

## Legacy data

Recovery deletes legacy desktop native directories and clears resume identifiers. Deletion is not secure erasure of disk blocks, backups, snapshots, or swap from earlier deployments. Operators must handle those copies separately.

Workspace deletion drains jobs and removes native directories, snapshots, receipts, and history. Failed cleanup prevents successful deletion. Detached sessions are outside this job runtime.
