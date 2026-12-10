import { createHash } from "node:crypto";
import { Schema } from "effect";

const WireArtifact = Schema.Struct({
  size: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(256 * 1024 * 1024),
  ),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  data: Schema.String,
});
export const WireBundle = Schema.Struct({
  version: Schema.Literal(1),
  repo: Schema.String,
  cwd: Schema.String,
  ref: Schema.String,
  commit: Schema.String,
  git: WireArtifact,
  sessions: Schema.optional(WireArtifact),
  resume: Schema.optional(Schema.String),
});
import { posix } from "node:path";

export interface Artifact {
  bytes: Uint8Array;
  size: number;
  sha256: string;
}
export interface SessionBundle {
  version: 1;
  repo: string;
  cwd: string;
  ref: string;
  commit: string;
  git: Artifact;
  sessions?: Artifact | undefined;
  resume?: string | undefined;
}
export function artifact(bytes: Uint8Array): Artifact {
  return {
    bytes,
    size: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}
export function verifyArtifact(
  value: Artifact,
  limit = 256 * 1024 * 1024,
): void {
  if (
    !Number.isSafeInteger(value.size) ||
    value.size < 0 ||
    value.size > limit ||
    value.size !== value.bytes.byteLength ||
    !/^[a-f0-9]{64}$/.test(value.sha256) ||
    artifact(value.bytes).sha256 !== value.sha256
  ) {
    throw new Error("Invalid artifact length or SHA-256");
  }
}
export function sessionDirectory(cwd: string): string {
  return `--${cwd.slice(1).replaceAll("/", "-")}--`;
}
export function verifyBundle(bundle: SessionBundle): void {
  if (bundle.version !== 1) {
    throw new Error("Unsupported session bundle version");
  }
  for (const path of [bundle.repo, bundle.cwd]) {
    if (
      !path.startsWith("/") ||
      path === "/" ||
      posix.normalize(path) !== path ||
      /[\0\r\n]/.test(path)
    ) {
      throw new Error("Expected a canonical absolute guest path");
    }
  }
  if (bundle.cwd !== bundle.repo && !bundle.cwd.startsWith(bundle.repo + "/")) {
    throw new Error("cwd must be inside repo");
  }
  const storage = "/var/lib/station-session";
  if (
    bundle.repo === storage ||
    bundle.repo.startsWith(storage + "/") ||
    storage.startsWith(bundle.repo + "/")
  ) {
    throw new Error("Checkout must not overlap private session storage");
  }
  if (
    !/^refs\/[A-Za-z0-9_./-]+$/.test(bundle.ref) ||
    bundle.ref.includes("..") ||
    !/^[a-f0-9]{40,64}$/.test(bundle.commit)
  ) {
    throw new Error("Invalid Git ref or commit");
  }
  if (bundle.resume && !/^[A-Za-z0-9-]+$/.test(bundle.resume)) {
    throw new Error("Invalid resume ID");
  }
  if (Boolean(bundle.sessions) !== Boolean(bundle.resume)) {
    throw new Error("Session archive and resume ID must be supplied together");
  }
  verifyArtifact(bundle.git);
  if (bundle.sessions) {
    verifyArtifact(bundle.sessions);
  }
}

export const IMPORT_SCRIPT = String.raw`
import sys,json,base64,hashlib,os,tarfile,io,subprocess,pathlib,tempfile
p=json.load(sys.stdin)
def run(*args): return subprocess.check_output(args,stderr=subprocess.STDOUT).decode().strip()
def data(a):
 b=base64.b64decode(a['data'],validate=True)
 if len(b)!=a['size'] or hashlib.sha256(b).hexdigest()!=a['sha256']: raise ValueError('artifact verification failed')
 return b
logical=p['repo']; repo=p.get('backing') or logical; storage=p['storage']; cwd=p['cwd']
# A retry never overwrites an existing checkout, including a partial failed import.
if os.path.lexists(repo) or (repo!=logical and os.path.lexists(logical)): raise ValueError('checkout already exists; preserve it for inspection')
os.makedirs(storage,mode=0o700,exist_ok=True)
if os.path.islink(storage) or os.listdir(storage): raise ValueError('session storage must be empty and private')
with tempfile.TemporaryDirectory() as tmp:
 bundle=os.path.join(tmp,'in.bundle'); open(bundle,'wb').write(data(p['git']))
 run('git','init','-q',repo)
 run('git','-C',repo,'bundle','verify',bundle)
 run('git','-C',repo,'fetch','-q',bundle,p['ref'])
 if run('git','-C',repo,'rev-parse','FETCH_HEAD')!=p['commit']: raise ValueError('bundle ref differs from declared commit')
 run('git','-C',repo,'checkout','-q','-b','station-remote',p['commit'])
 target=os.path.join(repo,os.path.relpath(cwd,logical))
 if os.path.commonpath([os.path.realpath(target),os.path.realpath(repo)])!=os.path.realpath(repo): raise ValueError('cwd escapes persistent checkout')
 os.makedirs(target,exist_ok=True)
 if repo!=logical:
  os.makedirs(os.path.dirname(logical),exist_ok=True)
  os.symlink(repo,logical)
 if 'sessions' in p:
  root=os.path.join(storage,'sessions'); os.makedirs(root,mode=0o700,exist_ok=True)
  folder='--'+cwd.lstrip('/').replace('/','-')+'--'
  with tarfile.open(fileobj=io.BytesIO(data(p['sessions'])),mode='r:') as tar:
   members=tar.getmembers(); total=0; seen=set()
   for m in members:
    name=pathlib.PurePosixPath(m.name)
    if name.is_absolute() or '..' in name.parts or not name.parts or name.parts[0]!=folder: raise ValueError('unsafe session archive path')
    if not (m.isfile() or m.isdir()): raise ValueError('session archive links and special files forbidden')
    total+=m.size
    if total>268435456 or len(members)>10000: raise ValueError('session archive too large')
    target=os.path.join(root,*name.parts)
    if target in seen or os.path.lexists(target): raise ValueError('session archive would overwrite data')
    seen.add(target)
   # Extract only validated regular files/directories; compatible with Python 3.9+.
   for m in members:
    target=os.path.join(root,*pathlib.PurePosixPath(m.name).parts)
    if m.isdir(): os.makedirs(target,mode=0o700,exist_ok=True)
    else:
     os.makedirs(os.path.dirname(target),mode=0o700,exist_ok=True)
     with open(target,'xb') as out: out.write(tar.extractfile(m).read())
  logs=list(pathlib.Path(root,folder).glob('*_'+p['resume']+'.jsonl'))
  if len(logs)!=1: raise ValueError('selected session log missing or ambiguous')
print('{}')
`;

export const EXPORT_SCRIPT = String.raw`
import sys,json,os,subprocess,tempfile,hashlib,base64,tarfile,io
p=json.load(sys.stdin); repo=p['repo']; cwd=p['cwd']
def git(*args,env=None): return subprocess.check_output(['git','-C',repo,*args],env=env,stderr=subprocess.PIPE).decode().strip()
def artifact(b):
 if len(b)>268435456: raise ValueError('export too large')
 return dict(data=base64.b64encode(b).decode(),size=len(b),sha256=hashlib.sha256(b).hexdigest())
# A separate index snapshots dirty and non-ignored untracked work without changing HEAD or the user's index.
with tempfile.TemporaryDirectory() as tmp:
 env=dict(os.environ,GIT_INDEX_FILE=os.path.join(tmp,'index'),GIT_AUTHOR_NAME='Station',GIT_AUTHOR_EMAIL='station@localhost',GIT_COMMITTER_NAME='Station',GIT_COMMITTER_EMAIL='station@localhost')
 git('read-tree','HEAD',env=env); git('add','-A','--','.',env=env)
 tree=git('write-tree',env=env); parent=git('rev-parse','HEAD')
 commit=git('commit-tree',tree,'-p',parent,'-m','Station checkout snapshot',env=env)
 ref='refs/station/export'; git('update-ref',ref,commit)
 try:
  path=os.path.join(tmp,'out.bundle'); git('bundle','create',path,ref)
  result=dict(version=1,repo=repo,cwd=cwd,ref=ref,commit=commit,git=artifact(open(path,'rb').read()))
 finally: git('update-ref','-d',ref,commit)
 folder='--'+cwd.lstrip('/').replace('/','-')+'--'; root=os.path.join(p['storage'],'sessions'); path=os.path.join(root,folder)
 if os.path.isdir(path):
  out=io.BytesIO()
  with tarfile.open(fileobj=out,mode='w:') as tar: tar.add(path,arcname=folder,recursive=True)
  result['sessions']=artifact(out.getvalue()); result['resume']=p['resume']
 print(json.dumps(result))
`;

export function wireArtifact(value: Artifact) {
  return {
    data: Buffer.from(value.bytes).toString("base64"),
    size: value.size,
    sha256: value.sha256,
  };
}
export function decodeArtifact(value: {
  data: string;
  size: number;
  sha256: string;
}): Artifact {
  const result = {
    bytes: Buffer.from(value.data, "base64"),
    size: value.size,
    sha256: value.sha256,
  };
  verifyArtifact(result);
  return result;
}
