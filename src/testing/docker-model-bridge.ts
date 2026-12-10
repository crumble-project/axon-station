import { z } from "zod";

const BRIDGE = String.raw`
import sys,json,threading,queue,base64,http.server
pending={}; lock=threading.Lock(); counter=0
class Handler(http.server.BaseHTTPRequestHandler):
 def log_message(self,*args): pass
 def do_GET(self): self.do_POST()
 def do_POST(self):
  global counter
  size=int(self.headers.get('Content-Length','0'))
  if size>8388608: self.send_error(413); return
  body=self.rfile.read(size); q=queue.Queue()
  with lock:
   counter+=1; key=counter; pending[key]=q
   print(json.dumps(dict(id=key,method=self.command,path=self.path,authorization=self.headers.get('Authorization',''),body=base64.b64encode(body).decode())),flush=True)
  try:
   result=q.get(timeout=30); data=base64.b64decode(result['body'])
   self.send_response(result['status']); self.send_header('Content-Type',result['contentType']); self.send_header('Content-Length',str(len(data))); self.send_header('Soma-Protocol',result['somaProtocol']); self.end_headers(); self.wfile.write(data)
  finally:
   with lock: pending.pop(key,None)
server=http.server.ThreadingHTTPServer(('127.0.0.1',7339),Handler)
threading.Thread(target=server.serve_forever,daemon=True).start()
print('{}',flush=True)
for line in sys.stdin:
 result=json.loads(line)
 with lock:
  q=pending.get(result['id'])
  if q: q.put(result)
`;
const Message = z.object({
  id: z.number(),
  path: z.string(),
  method: z.enum(["GET", "POST"]),
  authorization: z.string(),
  body: z.string(),
});

export async function dockerModelBridge(container: string, origin: string) {
  const child = Bun.spawn(
    ["docker", "exec", "-i", container, "python3", "-u", "-c", BRIDGE],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: { PATH: process.env["PATH"] ?? "" },
    },
  );
  let ready!: () => void;
  let failed!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  const run = (async () => {
    let pending = "";
    for await (const bytes of child.stdout) {
      pending += new TextDecoder().decode(bytes);
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line === "{}") {
          ready();
          continue;
        }
        const message = Message.parse(JSON.parse(line));
        if (
          !/^\/v1\/workspaces\/[A-Za-z0-9_-]+\/session\/model\/[A-Za-z0-9_/?=&%-]+$/.test(
            message.path,
          ) ||
          message.path.includes("..")
        ) {
          throw new Error("Guest requested a non-model bridge path");
        }
        const response = await fetch(new URL(message.path, origin), {
          method: message.method,
          headers: {
            authorization: message.authorization,
            "content-type": "application/json",
          },
          ...(message.method === "POST" && {
            body: Buffer.from(message.body, "base64"),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
        await child.stdin.write(
          JSON.stringify({
            id: message.id,
            status: response.status,
            contentType:
              response.headers.get("content-type") ?? "application/json",
            somaProtocol: response.headers.get("soma-protocol") ?? "",
            body: Buffer.from(await response.arrayBuffer()).toString("base64"),
          }) + "\n",
        );
        await child.stdin.flush();
      }
    }
    failed(new Error("Guest model bridge exited before readiness"));
  })();
  void run.catch((error: unknown) =>
    failed(error instanceof Error ? error : new Error(String(error))),
  );
  await Promise.race([
    started,
    Bun.sleep(5000).then(() => {
      throw new Error("Guest model bridge readiness timeout");
    }),
  ]);
  return { close: () => child.kill() };
}
