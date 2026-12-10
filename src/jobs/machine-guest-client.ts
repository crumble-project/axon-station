import net from "node:net";

const socketPath = process.argv[2];
if (!socketPath) {
  throw new Error("Missing Station guest socket");
}
const socket = net.createConnection({ path: socketPath, allowHalfOpen: true });
socket.on("error", () => {
  process.stderr.write(
    "Station guest disconnected; operation outcome is unknown\n",
  );
  process.exitCode = 1;
  process.stdin.destroy();
});
process.stdin.on("error", () => socket.destroy());
process.stdout.on("error", () => socket.destroy());
socket.on("end", () => {
  process.stdin.destroy();
  socket.end();
});
socket.on("close", () => {
  process.stdin.unpipe(socket);
  process.stdin.destroy();
});
process.stdin.pipe(socket);
socket.pipe(process.stdout);
