import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { createServer } from "node:tls";

const [certificate, key] = process.argv.slice(2);
const proxy = createServer({
  cert: readFileSync(certificate),
  key: readFileSync(key),
  minVersion: "TLSv1.2",
}, (from) => {
  const to = connect(13000, "127.0.0.1");
  from.on("error", () => to.destroy());
  to.on("error", () => from.destroy());
  from.on("close", () => to.destroy());
  to.on("close", () => from.destroy());
  from.pipe(to);
  to.pipe(from);
});
proxy.listen(18443, "127.0.0.1");
