import { Effect, Schema } from "effect";
import { createHash, randomUUID } from "node:crypto";
const CommandResult = Schema.Struct({
  code: Schema.Number,
  data: Schema.optional(Schema.String),
});
import type { Workspaces, DesktopStream } from "../workspaces/workspace";
import type { GuestRpc, SessionGuest, GuestLaunch } from "./index";
import { guestRpcStream } from "./wire";

export const FENCE_SCRIPT = String.raw`
import os,sys,time,fcntl,uuid
root,control=sys.argv[1:]
if not os.path.isfile('/sys/fs/cgroup/cgroup.controllers'): raise RuntimeError('cgroup v2 required')
os.makedirs(control,mode=0o700,exist_ok=True)
with open(control+'/lock','a') as lock:
 fcntl.flock(lock,fcntl.LOCK_EX)
 os.makedirs(root,exist_ok=True)
 if not os.path.isfile(root+'/cgroup.kill'): raise RuntimeError('delegated cgroup.kill required')
 generation=uuid.uuid4().hex
 with open(control+'/generation','w') as state:
  state.write(generation); state.flush(); os.fsync(state.fileno())
 open(root+'/cgroup.kill','w').write('1')
 until=time.monotonic()+15
 while True:
  populated=dict(line.split() for line in open(root+'/cgroup.events'))['populated']
  if populated=='0': break
  if populated!='1' or time.monotonic()>until: raise RuntimeError('writer fencing failed')
  time.sleep(.02)
 print('fenced:'+generation)
`;

export const RUN_SCRIPT = String.raw`
import sys,os,json,subprocess,base64,threading,signal,fcntl
p=json.loads(sys.stdin.buffer.readline())
try:
 with open(p['control']+'/lock','a') as lock:
  fcntl.flock(lock,fcntl.LOCK_EX)
  if open(p['control']+'/generation').read()!=p['generation']: raise RuntimeError('stale writer generation')
  if p.get('cgroup'): open(p['cgroup']+'/cgroup.procs','w').write(str(os.getpid()))
 child=subprocess.Popen(p['argv'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,start_new_session=True,env={'PATH':'/usr/local/bin:/usr/bin:/bin','HOME':'/root','LANG':'C.UTF-8'})
 def kill():
  try: os.killpg(child.pid,signal.SIGKILL)
  except ProcessLookupError: pass
 timer=threading.Timer(p['timeout'],kill); timer.start()
 def feed():
  try: child.stdin.write(base64.b64decode(p['input'])); child.stdin.close()
  except (BrokenPipeError,OSError): pass
 threading.Thread(target=feed,daemon=True).start()
 out=child.stdout.read(p['limit']+1)
 if len(out)>p['limit']: kill(); raise RuntimeError('guest output exceeds limit')
 code=child.wait(); timer.cancel()
 print(json.dumps({'code':code,'data':base64.b64encode(out).decode()}))
except BaseException:
 try: kill(); child.wait(); timer.cancel()
 except: pass
 print(json.dumps({'code':-1}))
`;

export const RPC_SCRIPT = String.raw`
import os,sys,json,fcntl
p=json.loads(sys.argv[1])
with open(p['control']+'/lock','a') as lock:
 fcntl.flock(lock,fcntl.LOCK_EX)
 if open(p['control']+'/generation').read()!=p['generation']: raise RuntimeError('stale writer generation')
 if p.get('cgroup'): open(p['cgroup']+'/cgroup.procs','w').write(str(os.getpid()))
if p.get('mapping'):
 repo=p['mapping']['repo']; backing=p['mapping']['backing']
 if os.path.lexists(repo):
  if not os.path.islink(repo) or os.readlink(repo)!=backing: raise RuntimeError('guest checkout path conflicts with persistent mapping')
 else:
  os.makedirs(os.path.dirname(repo),exist_ok=True)
  os.symlink(backing,repo)
os.chdir(p['cwd'])
os.dup2(os.open(os.devnull,os.O_WRONLY),2)
os.execvpe(p['argv'][0],p['argv'],{'PATH':'/usr/local/bin:/usr/bin:/bin','HOME':'/root','LANG':'C.UTF-8',**p['env'],'PWD':p['cwd']})
`;

export class WorkspaceSessionGuest implements SessionGuest {
  private streams = new Map<string, DesktopStream>();
  private generations = new Map<string, string>();
  private readonly control: string;
  constructor(
    private readonly workspaces: Pick<
      Workspaces,
      "openStream" | "fenceSessionWriters"
    >,
    private readonly cgroup = "/sys/fs/cgroup/station-session",
    private readonly timeoutMs = 120_000,
    private readonly maxOutput = 720 * 1024 * 1024,
  ) {
    this.control =
      "/run/station-session/" +
      createHash("sha256").update(cgroup).digest("hex");
    if (!cgroup.startsWith("/sys/fs/cgroup/") || cgroup.includes("..")) {
      throw new Error("Expected a delegated guest cgroup path");
    }
  }
  private ownership(workspace: string) {
    const generation = this.generations.get(workspace);
    if (!generation) {
      throw new Error(
        "Fence the guest workspace before executing session work",
      );
    }
    return {
      generation,
      cgroup: this.workspaces.fenceSessionWriters ? undefined : this.cgroup,
      control: this.control,
    };
  }
  private open(workspace: string, script: string, args: Array<string>) {
    return Effect.runPromise(
      this.workspaces.openStream(workspace, "/usr/bin/python3", [
        "-c",
        script,
        ...args,
      ]),
      { signal: AbortSignal.timeout(this.timeoutMs) },
    );
  }
  private async collect(stream: DesktopStream, limit: number): Promise<string> {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(new Error("Guest command timed out; outcome may be unknown")),
        this.timeoutMs + 1000,
      );
    });
    const iterator = stream.output[Symbol.asyncIterator]();
    try {
      while (true) {
        const next = await Promise.race([iterator.next(), deadline]);
        if (next.done) {
          break;
        }
        size += next.value.length;
        if (size > limit) {
          throw new Error("Guest output exceeds limit");
        }
        if (chunks.length >= 65_536) {
          throw new Error("Guest output fragmentation exceeds limit");
        }
        chunks.push(next.value);
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(chunks),
      );
    } finally {
      clearTimeout(timer);
      await stream.close();
    }
  }
  async run(
    workspace: string,
    argv: ReadonlyArray<string>,
    input: string,
  ): Promise<string> {
    if (Buffer.byteLength(input) > this.maxOutput + 4096) {
      throw new Error("Guest input exceeds limit");
    }
    const ownership = this.ownership(workspace);
    const stream = await this.open(workspace, RUN_SCRIPT, []);
    const bytes = Buffer.from(
      JSON.stringify({
        argv,
        input: Buffer.from(input).toString("base64"),
        timeout: this.timeoutMs / 1000,
        limit: this.maxOutput,
        ...ownership,
      }) + "\n",
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(new Error("Guest input timed out; outcome may be unknown")),
        this.timeoutMs,
      );
    });
    try {
      for (let offset = 0; offset < bytes.length; offset += 65_536) {
        await Promise.race([
          stream.write(bytes.subarray(offset, offset + 65_536)),
          deadline,
        ]);
      }
    } catch (error) {
      await stream.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const output = await this.collect(
      stream,
      Math.ceil((this.maxOutput * 4) / 3) + 1024,
    );
    const result = Schema.decodeUnknownSync(CommandResult)(JSON.parse(output));
    if (result.code !== 0 || typeof result.data !== "string") {
      throw new Error("Guest command failed; workspace preserved");
    }
    return Buffer.from(result.data, "base64").toString("utf8");
  }
  async spawnRpc(workspace: string, options: GuestLaunch): Promise<GuestRpc> {
    if (this.streams.has(workspace)) {
      throw new Error("Fence the previous guest writer first");
    }
    const stream = await this.open(workspace, RPC_SCRIPT, [
      JSON.stringify({ ...options, ...this.ownership(workspace) }),
    ]);
    this.streams.set(workspace, stream);
    let resolve!: () => void, reject!: (error: unknown) => void;
    const exited = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const stdout = {
      async *[Symbol.asyncIterator]() {
        try {
          yield* stream.output;
          resolve();
        } catch (error) {
          reject(error);
          throw error;
        } finally {
          await stream.close();
        }
      },
    };
    return guestRpcStream({
      stdout,
      write: (bytes) => stream.write(bytes),
      exited,
    });
  }
  async stopRpc(workspace: string): Promise<void> {
    this.generations.delete(workspace);
    if (this.workspaces.fenceSessionWriters) {
      const generation = randomUUID().replaceAll("-", "");
      await Effect.runPromise(
        this.workspaces.fenceSessionWriters(
          workspace,
          this.control,
          generation,
        ),
      );
      this.generations.set(workspace, generation);
    } else {
      const stream = await this.open(workspace, FENCE_SCRIPT, [
        this.cgroup,
        this.control,
      ]);
      const acknowledgement = (await this.collect(stream, 1024)).trim();
      if (!/^fenced:[a-f0-9]{32}$/.test(acknowledgement)) {
        throw new Error("Guest writer fencing failed");
      }
      this.generations.set(workspace, acknowledgement.slice(7));
    }
    const old = this.streams.get(workspace);
    this.streams.delete(workspace);
    await old?.close();
  }
}
